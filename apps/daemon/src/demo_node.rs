//! Disposable Rust node wired to a real local registry and lifecycle owner.
use std::{
    net::SocketAddr,
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc,
    },
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use axum::{
    Json, Router,
    body::to_bytes,
    extract::{Request, State},
    http::{HeaderMap, Method, StatusCode},
    response::{IntoResponse, Response},
};
use menagerie_protocol::node_demo::{
    Approval, Context, PeerOperation, PeerRequest, Proposal, ReviewRequest,
};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream},
    sync::oneshot,
    task::JoinSet,
    time::timeout,
};

use crate::{
    Result,
    demo_store::{Deployment, MAX_COUNTER, OP, Store, UNIT, initial_configuration},
    review::{self, Intent, Rejection, ReviewedEffect},
    synthetic_engine::{self, Engine},
};

const OWNER: &str = "demo-owner";
const GRANT: u64 = 1;
const ROOT: &str = "/_node_demo";
const CAP: Duration = Duration::from_secs(5);
const MAX_BODY: usize = 16_384;
const KEY_WINDOW: u64 = 300_000;
const RECEIPT_AGE: u64 = 86_400_000;

struct Reply {
    status: u16,
    body: Value,
    etag: Option<String>,
    location: Option<String>,
    replay: bool,
}

impl Reply {
    fn new(status: u16, body: Value) -> Self {
        Self {
            status,
            body,
            etag: None,
            location: None,
            replay: false,
        }
    }

    fn error(status: u16, code: &str, current: Option<u64>) -> Self {
        Self::new(
            status,
            json!({
                "correlation_id":"demo",
                "error":{
                    "code":code,"message":code.replace('_', " "),"retryable":status==503,
                    "current_revision":current.map(|x|x.to_string()),"resync":null
                }
            }),
        )
    }

    fn encode(&self) -> Value {
        json!({"status":self.status,"body":self.body,"etag":self.etag,"location":self.location})
    }

    fn replay(value: Value) -> Result<Self> {
        let status = value["status"]
            .as_u64()
            .ok_or("invalid durable response status")?
            .try_into()?;
        Ok(Self {
            status,
            body: value["body"].clone(),
            etag: value["etag"].as_str().map(str::to_owned),
            location: value["location"].as_str().map(str::to_owned),
            replay: true,
        })
    }

    fn http(self) -> Response {
        let status = StatusCode::from_u16(self.status).unwrap_or(StatusCode::INTERNAL_SERVER_ERROR);
        let mut response = (status, Json(self.body)).into_response();
        let headers = response.headers_mut();
        if let Some(etag) = self.etag {
            headers.insert("etag", etag.parse().expect("generated ETag"));
        }
        if let Some(location) = self.location {
            headers.insert("location", location.parse().expect("generated Location"));
            headers.insert("retry-after", "0".parse().expect("zero delay"));
        }
        if self.replay {
            headers.insert("idempotency-replayed", "true".parse().expect("true value"));
        }
        response
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Action {
    Start,
    Stop,
}

impl Action {
    fn name(self) -> &'static str {
        match self {
            Self::Start => "start",
            Self::Stop => "stop",
        }
    }
}

enum Mutation {
    Validate(ReviewRequest),
    Execute(Action, Approval),
    Propose(Proposal),
}

struct Write {
    key: String,
    created: u64,
    revision: u64,
    mutation: Mutation,
}

impl Write {
    fn binding(&self, node: &str) -> Result<String> {
        let (route, method, payload) = match &self.mutation {
            Mutation::Validate(body) => ("validate", "POST", serde_json::to_value(body)?),
            Mutation::Execute(action, body) => (action.name(), "POST", serde_json::to_value(body)?),
            Mutation::Propose(body) => ("proposal", "PATCH", serde_json::to_value(body)?),
        };
        Ok(review::digest(&json!({
            "principal":OWNER,"grant_generation":GRANT,"node_id":node,"route":route,"method":method,
            "revision":self.revision.to_string(),"payload":payload
        }))?)
    }
}

enum Query {
    Deployment,
    Status,
    Operation(String),
    Job(String),
    Write(Write),
    Peer(PeerRequest),
}

enum Message {
    Query(Box<Query>, oneshot::Sender<Reply>),
    Stream(oneshot::Sender<Option<StreamLease>>),
    Shutdown,
}

struct StreamLease {
    upstream: SocketAddr,
    active: Arc<AtomicBool>,
}

impl Drop for StreamLease {
    fn drop(&mut self) {
        self.active.store(false, Ordering::Release);
    }
}

struct Owner {
    node: String,
    store: Store,
    session: Option<Context>,
    plan: Option<(ReviewedEffect, Value, Action)>,
    evidence: FakeEvidenceProvider,
    engine: Option<Engine>,
    engine_fault: bool,
    stream: Arc<AtomicBool>,
}

/// Node-owned stand-in for engine/artifact discovery. Tests can change it
/// without editing the deployment record or advancing its revision.
struct FakeEvidenceProvider {
    engine_fingerprint: String,
    artifacts: Value,
}

impl FakeEvidenceProvider {
    fn fixture() -> Self {
        Self {
            engine_fingerprint: format!("sha256:{}", "11".repeat(32)),
            artifacts: json!(["fake-artifact:sha256:33"]),
        }
    }

    fn resolve(&self, configuration: &Value) -> Value {
        let membership: Vec<_> = configuration["instances"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|instance| instance["instance_id"].as_str())
            .collect();
        json!({
            "engine_fingerprint":&self.engine_fingerprint,
            "artifacts":&self.artifacts,
            "membership":membership,
        })
    }
}

fn now_ms() -> Result<u64> {
    Ok(SystemTime::now()
        .duration_since(UNIX_EPOCH)?
        .as_millis()
        .try_into()?)
}

fn token() -> Result<String> {
    review::random_token().map_err(|_| "OS randomness unavailable".into())
}

fn ref_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 80
        && value
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_.:-".contains(&b))
}

impl Owner {
    fn etag(&self, revision: u64) -> String {
        format!("\"{}/pool/{revision}\"", self.node)
    }

    fn unit(&self, deployment: &Deployment) -> Reply {
        let mut reply = Reply::new(
            200,
            json!({
                "node_id":self.node,"deployment_id":"pool","revision":deployment.revision.to_string(),
                "applied_revision":"1","configuration":deployment.configuration,"desired":deployment.desired,
                "state":if self.engine_fault {"failed"} else if self.engine.is_some() {"ready"} else {"unloaded"},
                "allocation_id":self.engine.as_ref().map(|_|"synthetic-allocation"),
                "self":format!("{UNIT}?node_id={}",self.node)
            }),
        );
        reply.etag = Some(self.etag(deployment.revision));
        reply
    }

    fn stream(&self) -> Option<StreamLease> {
        let upstream = self.engine.as_ref()?.address();
        self.stream
            .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
            .ok()?;
        Some(StreamLease {
            upstream,
            active: Arc::clone(&self.stream),
        })
    }

    fn intent<'a>(&'a self, deployment: &'a Deployment, review: &'a Value) -> Intent<'a> {
        let affected = json!([{"node_id":self.node,"id":"pool"}]);
        let unload = if review["action"] == "stop" {
            affected.clone()
        } else {
            json!([])
        };
        Intent {
            node: &self.node,
            deployment: "pool",
            revision: deployment.revision,
            configuration: &deployment.configuration,
            review,
            execution_evidence: self.evidence.resolve(&deployment.configuration),
            affected,
            unload,
            principal: OWNER,
            generation: GRANT,
        }
    }

    fn action_allowed(&self, action: Action) -> bool {
        !self.engine_fault
            && match action {
                Action::Start => self.engine.is_none(),
                Action::Stop => self.engine.is_some() && !self.stream.load(Ordering::Acquire),
            }
    }

    fn write(&mut self, write: Write) -> Result<Reply> {
        let now = now_ms()?;
        let binding = write.binding(&self.node)?;
        if let Some((previous, response, issued)) = self.store.receipt(&write.key)? {
            if now.saturating_sub(issued) > RECEIPT_AGE {
                return Ok(Reply::error(409, "operation_key_expired", None));
            }
            return if previous == binding {
                Reply::replay(response)
            } else {
                Ok(Reply::error(409, "operation_key_conflict", None))
            };
        }
        if now.abs_diff(write.created) > KEY_WINDOW {
            return Ok(if write.created < now {
                Reply::error(409, "operation_key_expired", None)
            } else {
                Reply::error(400, "invalid_request", None)
            });
        }
        let mut current = self.store.deployment()?;
        let mut operation = None;
        let mut proposal = None;
        let mut next_plan = None;
        let reply = if current.revision != write.revision {
            Reply::error(412, "revision_conflict", Some(current.revision))
        } else {
            match write.mutation {
                Mutation::Validate(request) => {
                    let action = match request.action.as_str() {
                        "start" => Some(Action::Start),
                        "stop" => Some(Action::Stop),
                        _ => None,
                    };
                    if let Some(action) = action.filter(|action| self.action_allowed(*action))
                        && request.mode == "apply"
                        && request.unload_ids.is_empty()
                        && !request.confirm_interrupt
                    {
                        let review = serde_json::to_value(request)?;
                        let expiry = self.store.time(true)?;
                        let plan =
                            ReviewedEffect::issue(&self.intent(&current, &review), Instant::now())?;
                        let reply = Reply::new(200, plan.response(&self.node, &expiry));
                        next_plan = Some((plan, review, action));
                        reply
                    } else {
                        Reply::error(422, "validation_failed", None)
                    }
                }
                Mutation::Execute(action, approval) => {
                    let approval = serde_json::to_value(approval)?;
                    let result = if let Some((plan, review, reviewed_action)) = &self.plan
                        && *reviewed_action == action
                        && self.action_allowed(action)
                    {
                        plan.check(&self.intent(&current, review), &approval, Instant::now())
                    } else {
                        Err(Rejection::Invalid)
                    };
                    match result {
                        Ok(()) => {
                            let id = format!("op-{}", token()?);
                            let job_id = format!("job-{}", &id[3..]);
                            let location = format!("{OP}{id}?node_id={}", self.node);
                            let mut reply = Reply::new(
                                202,
                                json!({
                                    "node_id":self.node,"operation_id":id,"kind":action.name(),"state":"queued",
                                    "job_id":job_id,"created_at":self.store.time(false)?,"self":location,
                                    "job":format!("/api/v1/jobs/{job_id}?node_id={}",self.node)
                                }),
                            );
                            reply.location = Some(location);
                            operation = Some((id, action));
                            reply
                        }
                        Err(Rejection::Invalid) => Reply::error(409, "plan_invalid", None),
                        Err(Rejection::Expired) => Reply::error(409, "plan_expired", None),
                    }
                }
                Mutation::Propose(input) => {
                    let desired = serde_json::to_value(input.desired)?;
                    let mut fixture = initial_configuration();
                    fixture["name"] = desired["name"].clone();
                    if desired != fixture
                        || !desired["name"]
                            .as_str()
                            .is_some_and(|name| (1..=128).contains(&name.chars().count()))
                    {
                        Reply::error(422, "validation_failed", None)
                    } else if !self.action_allowed(Action::Start) || current.revision >= MAX_COUNTER
                    {
                        Reply::error(409, "unavailable", None)
                    } else {
                        proposal = Some((desired.clone(), current.revision));
                        current.revision += 1;
                        current.desired = desired;
                        self.unit(&current)
                    }
                }
            }
        };
        self.store.save(
            &write.key,
            &binding,
            &reply.encode(),
            now,
            operation.as_ref().map(|(id, _)| id.as_str()),
            proposal
                .as_ref()
                .map(|(desired, revision)| (desired, *revision)),
        )?;
        if let Some(plan) = next_plan {
            self.plan = Some(plan);
        }
        if let Some((id, action)) = operation {
            self.plan = None;
            let (success, launched) = match action {
                Action::Start => {
                    self.engine = Engine::start().ok();
                    (self.engine.is_some(), self.engine.is_some())
                }
                Action::Stop => (
                    self.engine
                        .take()
                        .is_some_and(|engine| engine.stop().is_ok()),
                    false,
                ),
            };
            self.engine_fault = !success;
            self.store.finish(&id, success, launched)?;
        }
        Ok(reply)
    }

    fn peer(&mut self, request: PeerRequest) -> Result<Reply> {
        let current = self.store.deployment()?;
        let grant = review::digest(&json!({"node":self.node,"generation":GRANT,"target":"pool"}))?;
        let grant = &grant["sha256:".len()..];
        let target = json!({"node_id":self.node,"kind":"deployment","id":"pool"});
        let error = |correlation: &str, code: &str| {
            Reply::new(
                200,
                json!({"type":"error","correlation_id":correlation,"code":code}),
            )
        };
        Ok(match request {
            PeerRequest::Hello {
                node_id,
                versions,
                required_features,
            } => {
                if node_id != self.node {
                    error("hello", "identity_mismatch")
                } else if versions.len() > 8
                    || !versions.iter().any(|v| v == "1.0")
                    || required_features.len() > 16
                    || required_features.iter().any(|f| f != "core")
                {
                    error("hello", "incompatible")
                } else {
                    let context = Context {
                        version: "1.0".into(),
                        node_id: self.node.clone(),
                        session_id: token()?,
                        boot_generation: self.store.boot,
                        enrollment_generation: GRANT,
                    };
                    let body = json!({"type":"welcome","context":context,
                        "inventory_revision":current.revision,"grant_digest":grant,"features":["core"]});
                    self.session = Some(context);
                    Reply::new(200, body)
                }
            }
            PeerRequest::InventoryGet {
                context,
                correlation_id,
            } => {
                if !ref_id(&correlation_id) {
                    error("invalid", "invalid_message")
                } else if self.session.as_ref() != Some(&context) {
                    error(&correlation_id, "stale_session")
                } else {
                    Reply::new(
                        200,
                        json!({"type":"inventory","node_id":self.node,
                        "enrollment_generation":GRANT,"grant_digest":grant,"revision":current.revision,
                        "rows":[{"ref":target,"revision":current.revision,"deleted":false}]}),
                    )
                }
            }
            PeerRequest::Command {
                context,
                operation_id,
                correlation_id,
                budget_ms,
                operation:
                    PeerOperation::Apply {
                        target,
                        expected_revision,
                        configuration_digest,
                        plan_token,
                    },
            } => {
                if !ref_id(&correlation_id)
                    || !ref_id(&operation_id)
                    || budget_ms > 86_400_000
                    || expected_revision > MAX_COUNTER
                    || !lower_hex(&configuration_digest, 64)
                    || plan_token.as_deref().is_some_and(|value| !ref_id(value))
                {
                    error("invalid", "invalid_message")
                } else if self.session.as_ref() != Some(&context) {
                    error(&correlation_id, "stale_session")
                } else if budget_ms == 0 {
                    error(&correlation_id, "deadline_exceeded")
                } else if target.id != "pool"
                    || target.kind != "deployment"
                    || target.node_id != self.node
                {
                    error(&correlation_id, "forbidden")
                } else if expected_revision != current.revision {
                    error(&correlation_id, "revision_conflict")
                } else {
                    // This adapter proves the stale-edit fence, not remote apply admission.
                    error(&correlation_id, "unsupported")
                }
            }
        })
    }

    fn query(&mut self, query: Query) -> Result<Reply> {
        match query {
            Query::Write(write) => self.write(write),
            Query::Peer(request) => self.peer(request),
            Query::Deployment => Ok(self.unit(&self.store.deployment()?)),
            Query::Status => {
                let (launches, operations) = self.store.counts()?;
                let (engine, stats) = self
                    .engine
                    .as_ref()
                    .map(|engine| {
                        Ok::<_, Box<dyn std::error::Error + Send + Sync>>((
                            json!(engine.address()),
                            engine.stats()?,
                        ))
                    })
                    .transpose()?
                    .unwrap_or((
                        Value::Null,
                        json!({"active":false,"served":0,"last_exit":null}),
                    ));
                Ok(Reply::new(
                    200,
                    json!({"node_id":self.node,"boot":self.store.boot,
                    "launches":launches,"operations":operations,"engine":engine,"upstream":stats,
                    "gateway_active":self.stream.load(Ordering::Acquire)}),
                ))
            }
            Query::Operation(id) => Ok(self
                .store
                .operation(&id)?
                .map(|body| Reply::new(200, body))
                .unwrap_or_else(|| Reply::error(404, "not_found", None))),
            Query::Job(id) => {
                let operation = self.store.operation(&format!("op-{id}"))?;
                Ok(if let Some(op) = operation {
                    let succeeded = op["state"] == "succeeded";
                    Reply::new(
                        200,
                        json!({
                            "node_id":self.node,"job_id":op["job_id"],"operation_id":op["operation_id"],
                            "kind":op["kind"],"state":op["state"],
                        "progress":{"completed_bytes":0,"total_bytes":null},"retained":[],
                        "operation":op["self"],"self":op["job"],
                        "result":if succeeded {json!({"resources":[format!("{UNIT}?node_id={}",self.node)],
                            "cleanup_confirmed":op["kind"]=="stop","remote_revocation_confirmed":null})} else {Value::Null},
                            "error":if op["state"]=="failed" {json!({"code":"unavailable","message":"synthetic engine operation failed",
                                "retryable":false,"current_revision":null,"resync":null})} else {Value::Null}
                        }),
                    )
                } else {
                    Reply::error(404, "not_found", None)
                })
            }
        }
    }

    fn run(mut self, inbox: mpsc::Receiver<Message>) -> Result<()> {
        while let Ok(message) = inbox.recv() {
            match message {
                Message::Shutdown => break,
                Message::Stream(reply) => {
                    let _ = reply.send(self.stream());
                }
                Message::Query(query, reply) => {
                    let response = self
                        .query(*query)
                        .unwrap_or_else(|_| Reply::error(503, "unavailable", None));
                    let _ = reply.send(response);
                }
            }
        }
        if let Some(engine) = self.engine.take() {
            engine.stop()?;
        }
        Ok(())
    }
}

struct Boundary {
    node: String,
    auth: String,
    peer_auth: String,
    address: SocketAddr,
    actor: mpsc::SyncSender<Message>,
}

fn lower_hex(value: &str, length: usize) -> bool {
    value.len() == length
        && value
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn read_key(value: &str) -> Option<u64> {
    let (timestamp, uuid) = value.strip_prefix("m1.")?.split_once('.')?;
    if timestamp.len() != 13
        || !timestamp.bytes().all(|b| b.is_ascii_digit())
        || !uuid.is_ascii()
        || uuid.len() != 36
    {
        return None;
    }
    let bytes = uuid.as_bytes();
    for (i, byte) in bytes.iter().copied().enumerate() {
        let valid = match i {
            8 | 13 | 18 | 23 => byte == b'-',
            14 => byte == b'4',
            19 => b"89ab".contains(&byte),
            _ => byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte),
        };
        if !valid {
            return None;
        }
    }
    timestamp.parse().ok()
}

fn header<'a>(headers: &'a HeaderMap, name: &str) -> Option<&'a str> {
    let mut all = headers.get_all(name).iter();
    let first = all.next()?.to_str().ok()?;
    all.next().is_none().then_some(first)
}

async fn decode(boundary: &Boundary, request: Request) -> std::result::Result<Query, Reply> {
    let (parts, body) = request.into_parts();
    let path = parts.uri.path();
    let peer = path == "/_node_demo/peer";
    let host = boundary.address.to_string();
    let origin = format!("http://{host}");
    let fail = |status, code| Reply::error(status, code, None);
    if header(&parts.headers, "host") != Some(host.as_str())
        || (parts.headers.contains_key("origin")
            && header(&parts.headers, "origin") != Some(origin.as_str()))
    {
        return Err(fail(403, "scope_denied"));
    }
    let authenticated = if peer {
        header(&parts.headers, "authorization").and_then(|h| h.strip_prefix("Bearer "))
            == Some(boundary.peer_auth.as_str())
            && !parts.headers.contains_key("x-menagerie-token")
    } else {
        header(&parts.headers, "x-menagerie-token") == Some(boundary.auth.as_str())
            && !parts.headers.contains_key("authorization")
    };
    if !authenticated {
        return Err(fail(401, "unauthenticated"));
    }
    if parts.uri.to_string().len() > 8192 {
        return Err(fail(414, "invalid_request"));
    }
    let header_size: usize = parts
        .headers
        .iter()
        .map(|(name, value)| name.as_str().len() + value.as_bytes().len() + 4)
        .sum();
    if header_size > 16_384 {
        return Err(fail(431, "invalid_request"));
    }
    if peer || path.starts_with(ROOT) {
        if parts.uri.query().is_some() {
            return Err(fail(400, "invalid_request"));
        }
    } else if parts.uri.query() != Some(format!("node_id={}", boundary.node).as_str()) {
        return Err(fail(404, "not_found"));
    }
    if parts.method == Method::GET {
        return match path {
            UNIT => Ok(Query::Deployment),
            "/_node_demo/status" => Ok(Query::Status),
            p if p
                .strip_prefix("/api/v1/operations/op-")
                .is_some_and(|id| lower_hex(id, 64)) =>
            {
                Ok(Query::Operation(p[OP.len()..].to_owned()))
            }
            p if p
                .strip_prefix("/api/v1/jobs/job-")
                .is_some_and(|id| lower_hex(id, 64)) =>
            {
                Ok(Query::Job(p["/api/v1/jobs/job-".len()..].to_owned()))
            }
            _ => Err(fail(404, "not_found")),
        };
    }
    if parts.headers.contains_key("transfer-encoding")
        || parts.headers.contains_key("content-encoding")
    {
        return Err(fail(400, "invalid_request"));
    }
    let size = header(&parts.headers, "content-length")
        .ok_or_else(|| fail(411, "length_required"))?
        .parse::<usize>()
        .map_err(|_| fail(400, "invalid_request"))?;
    if size > MAX_BODY {
        return Err(fail(413, "body_too_large"));
    }
    if header(&parts.headers, "content-type").and_then(|kind| kind.split(';').next())
        != Some("application/json")
    {
        return Err(fail(415, "unsupported_media_type"));
    }
    let bytes = timeout(CAP, to_bytes(body, MAX_BODY))
        .await
        .map_err(|_| fail(408, "deadline_exceeded"))?
        .map_err(|_| fail(400, "invalid_request"))?;
    if size != bytes.len() {
        return Err(fail(400, "invalid_request"));
    }
    if peer && parts.method == Method::POST {
        return serde_json::from_slice(&bytes)
            .map(Query::Peer)
            .map_err(|_| fail(400, "invalid_request"));
    }
    let key =
        header(&parts.headers, "idempotency-key").ok_or_else(|| fail(400, "invalid_request"))?;
    let created = read_key(key).ok_or_else(|| fail(400, "invalid_request"))?;
    let tag =
        header(&parts.headers, "if-match").ok_or_else(|| fail(428, "precondition_required"))?;
    let revision = tag
        .strip_prefix(format!("\"{}/pool/", boundary.node).as_str())
        .and_then(|value| value.strip_suffix('"'))
        .and_then(|raw| {
            let revision = raw.parse::<u64>().ok()?;
            (revision > 0 && revision <= MAX_COUNTER && revision.to_string() == raw)
                .then_some(revision)
        })
        .ok_or_else(|| fail(400, "invalid_request"))?;
    let invalid = |_| fail(400, "invalid_request");
    let mutation = match (parts.method, path) {
        (Method::POST, "/api/v1/deployments/pool/validate") => {
            Mutation::Validate(serde_json::from_slice(&bytes).map_err(invalid)?)
        }
        (Method::POST, "/api/v1/deployments/pool/start") => Mutation::Execute(
            Action::Start,
            serde_json::from_slice(&bytes).map_err(invalid)?,
        ),
        (Method::POST, "/api/v1/deployments/pool/stop") => Mutation::Execute(
            Action::Stop,
            serde_json::from_slice(&bytes).map_err(invalid)?,
        ),
        (Method::PATCH, UNIT) => {
            Mutation::Propose(serde_json::from_slice(&bytes).map_err(invalid)?)
        }
        _ => return Err(fail(404, "not_found")),
    };
    if let Mutation::Execute(_, approval) = &mutation
        && (!(16..=2048).contains(&approval.plan_token.len())
            || [&approval.payload_digest, &approval.scope_fingerprint]
                .iter()
                .any(|digest| {
                    !digest
                        .strip_prefix("sha256:")
                        .is_some_and(|s| lower_hex(s, 64))
                }))
    {
        return Err(fail(400, "invalid_request"));
    }
    Ok(Query::Write(Write {
        key: key.to_owned(),
        created,
        revision,
        mutation,
    }))
}

async fn management(State(boundary): State<Arc<Boundary>>, request: Request) -> Response {
    let query = match decode(&boundary, request).await {
        Ok(query) => query,
        Err(reply) => return reply.http(),
    };
    let (send, receive) = oneshot::channel();
    if boundary
        .actor
        .try_send(Message::Query(Box::new(query), send))
        .is_ok()
        && let Ok(Ok(reply)) = timeout(CAP, receive).await
    {
        return reply.http();
    }
    Reply::error(503, "unavailable", None).http()
}

async fn stream(socket: TcpStream, address: SocketAddr, state: Arc<Boundary>) -> Result<()> {
    let mut socket = BufReader::new(socket);
    let mut headers = Vec::new();
    let mut expected = false;
    let mut authenticated = false;
    // One bounded non-browser request to the separate synthetic stream port.
    timeout(CAP, async {
        let mut remaining = 4096;
        let bytes = (&mut socket)
            .take(remaining)
            .read_until(b'\n', &mut headers)
            .await?;
        remaining -= bytes as u64;
        if headers != b"GET /stream HTTP/1.1\r\n" {
            return Err("invalid synthetic stream request".into());
        }
        loop {
            headers.clear();
            let bytes = (&mut socket)
                .take(remaining)
                .read_until(b'\n', &mut headers)
                .await?;
            if bytes == 0 {
                return Err("incomplete synthetic stream headers".into());
            }
            remaining -= bytes as u64;
            if headers == b"\r\n" {
                break;
            }
            let line = std::str::from_utf8(&headers)?
                .strip_suffix("\r\n")
                .ok_or("invalid line")?;
            let (name, value) = line.split_once(':').ok_or("invalid header")?;
            let value = value.trim();
            match name.to_ascii_lowercase().as_str() {
                "host" if !expected && value == address.to_string() => expected = true,
                "x-menagerie-token" if !authenticated && value == state.auth => {
                    authenticated = true
                }
                "connection" | "accept" | "accept-encoding" | "user-agent" => {}
                _ => return Err("unsupported synthetic stream header".into()),
            }
        }
        Ok::<(), Box<dyn std::error::Error + Send + Sync>>(())
    })
    .await??;
    if !expected || !authenticated || !socket.buffer().is_empty() {
        return Err("invalid synthetic stream authority".into());
    }
    let (send, receive) = oneshot::channel();
    state
        .actor
        .try_send(Message::Stream(send))
        .map_err(|_| "node unavailable")?;
    let Some(lease) = timeout(CAP, receive).await?? else {
        socket.write_all(b"HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await?;
        return Ok(());
    };
    synthetic_engine::forward_stream(socket.into_inner(), lease.upstream).await
}

async fn stream_server(listener: TcpListener, state: Arc<Boundary>) -> Result<()> {
    let mut tasks = JoinSet::new();
    let address = listener.local_addr()?;
    loop {
        tokio::select! {
            socket=listener.accept(), if tasks.len()<8 => {
                let (socket,_)=socket?;
                tasks.spawn(stream(socket,address,Arc::clone(&state)));
            }
            _=tasks.join_next(), if !tasks.is_empty() => {}
        }
    }
}

pub(crate) async fn run(directory: &Path, node: String, resume: bool) -> Result<()> {
    if !matches!(node.as_str(), "node-a" | "node-b") {
        return Err("demo identities are node-a and node-b".into());
    }
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let stream_listener = TcpListener::bind("127.0.0.1:0").await?;
    let address = listener.local_addr()?;
    let stream_address = stream_listener.local_addr()?;
    let auth = token()?;
    let peer_auth = token()?;
    let store = Store::open(directory, &node, resume)?;
    let (actor, inbox) = mpsc::sync_channel(16);
    let owner = Owner {
        node: node.clone(),
        store,
        session: None,
        plan: None,
        evidence: FakeEvidenceProvider::fixture(),
        engine: None,
        engine_fault: false,
        stream: Arc::new(AtomicBool::new(false)),
    };
    let thread = std::thread::spawn(move || owner.run(inbox));
    // This mode only runs under a disposable test supervisor. Startup output
    // is a private pipe record, never a public diagnostic or a commit artifact.
    println!(
        "{}",
        json!({"address":address,"stream":stream_address,"local":auth,"peer":peer_auth})
    );
    let boundary = Arc::new(Boundary {
        node,
        auth,
        peer_auth,
        address,
        actor,
    });
    let app = Router::new()
        .fallback(management)
        .with_state(Arc::clone(&boundary));
    let server = axum::serve(listener, app).into_future();
    let served = tokio::select! {
        result=server=>result.map_err(Into::into),
        result=stream_server(stream_listener,Arc::clone(&boundary))=>result,
        _=crate::shutdown(true)=>Ok(()),
    };
    // A keep-alive connection may retain state, but cannot keep the owner alive.
    tokio::task::spawn_blocking(move || {
        let _ = boundary.actor.send(Message::Shutdown);
        thread.join().map_err(|_| "node owner panicked")?
    })
    .await??;
    served?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn operation_key_requires_a_timestamp_and_v4_uuid() {
        let valid = "m1.1798000000000.00000000-0000-4000-8000-000000000001";
        assert_eq!(read_key(valid), Some(1_798_000_000_000));
        for bad in [
            valid.replace("-4000-", "-3000-"),
            valid.replace("-8000-", "-7000-"),
            valid.replace("-8000-", "-8é00-"),
            valid.replace("1798000000000", "179800000000"),
        ] {
            assert_eq!(read_key(&bad), None, "{bad}");
        }
    }

    #[test]
    fn approval_decode_rejects_duplicate_and_unknown_fields() {
        for invalid in [
            r#"{"plan_token":"a","plan_token":"b","payload_digest":"c","scope_fingerprint":"d"}"#,
            r#"{"plan_token":"a","payload_digest":"c","scope_fingerprint":"d","unload_ids":[]}"#,
        ] {
            assert!(serde_json::from_str::<Approval>(invalid).is_err());
        }
    }

    #[test]
    fn node_evidence_change_after_validation_prevents_launch_without_revision_change() {
        let directory = std::env::temp_dir().join(format!(
            "menagerie-node-evidence-{}-{}",
            std::process::id(),
            now_ms().unwrap()
        ));
        let store = Store::open(&directory, "node-a", false).unwrap();
        let mut owner = Owner {
            node: "node-a".into(),
            store,
            session: None,
            plan: None,
            evidence: FakeEvidenceProvider::fixture(),
            engine: None,
            engine_fault: false,
            stream: Arc::new(AtomicBool::new(false)),
        };
        let validate = Write {
            key: format!(
                "m1.{}.00000000-0000-4000-8000-000000000001",
                now_ms().unwrap()
            ),
            created: now_ms().unwrap(),
            revision: 1,
            mutation: Mutation::Validate(ReviewRequest {
                action: "start".into(),
                mode: "apply".into(),
                unload_ids: Vec::new(),
                confirm_interrupt: false,
            }),
        };
        let plan = owner.write(validate).unwrap();
        assert_eq!(plan.status, 200);
        let approval = serde_json::from_value::<Approval>(json!({
            "plan_token":plan.body["plan_token"],
            "payload_digest":plan.body["payload_digest"],
            "scope_fingerprint":plan.body["scope_fingerprint"],
        }))
        .unwrap();

        // Same deployment bytes and revision, but the node's current provider
        // now resolves a replacement build before admission.
        owner.evidence.engine_fingerprint = format!("sha256:{}", "22".repeat(32));
        let execute = Write {
            key: format!(
                "m1.{}.00000000-0000-4000-8000-000000000002",
                now_ms().unwrap()
            ),
            created: now_ms().unwrap(),
            revision: 1,
            mutation: Mutation::Execute(Action::Start, approval),
        };
        let rejected = owner.write(execute).unwrap();
        assert_eq!(rejected.status, 409);
        assert_eq!(rejected.body["error"]["code"], "plan_invalid");
        assert_eq!(owner.store.counts().unwrap(), (0, 0));
        assert!(owner.engine.is_none());

        drop(owner);
        std::fs::remove_dir_all(directory).unwrap();
    }
}
