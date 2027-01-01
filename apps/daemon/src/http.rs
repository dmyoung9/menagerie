//! Local, compatibility LAN, and opt-in proxy surfaces share one node service.

use std::{
    collections::{BTreeMap, HashMap},
    net::{IpAddr, SocketAddr},
    path::PathBuf,
    sync::{
        Arc, Mutex,
        atomic::{AtomicU64, Ordering},
    },
    time::{Duration, Instant},
};

use axum::{
    Json, Router,
    body::{Body, Bytes},
    extract::{ConnectInfo, Request, State as AxumState},
    http::{HeaderMap, HeaderValue, Method, StatusCode, header},
    response::{IntoResponse, Response},
};
use futures_util::stream;
use hmac::{Hmac, KeyInit, Mac};
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::sync::{OwnedSemaphorePermit, Semaphore, watch};

use crate::{
    boundary::{self, BAD_FIELDS, Code, INVALID, MAX_BODY, SCOPE},
    deployment::{
        Configuration, Deployment, Rejection as DeploymentRejection, Write as DeploymentWrite,
    },
    operations::{
        Admission, Authority, CommandKey, Job, Key, Kind, OperationRepository, Receipt, State,
        Submission,
    },
    registry::{Ledger, Outcome},
    service::{Approval, ReviewFailure, ReviewRequest, Store, Work, now_ms, stamp},
    settings::{LegacySettings, SafeSettings, Settings},
};

const UNAUTH: Code = (
    401,
    "unauthenticated",
    "Current management credential required",
);
const MISSING: Code = (404, "not_found", "Resource not found");
const UNSUPPORTED: Code = (
    501,
    "unsupported_operation",
    "Feature is not available here",
);
const CONFLICT: Code = (
    409,
    "operation_key_conflict",
    "Management key is already bound to a different command",
);
const EXPIRED: Code = (409, "operation_key_expired", "Management key has expired");
const UNAVAILABLE: Code = (
    503,
    "unavailable",
    "Management service is temporarily unavailable",
);
const INTERNAL: Code = (
    500,
    "internal_error",
    "Could not complete the management request",
);
const EXPIRED_CURSOR: Code = (410, "cursor_expired", "Refresh inventory before resuming");
const RATE_LIMIT: Code = (429, "rate_limited", "Too many active subscriptions");
const LEGACY_MAX_BODY: usize = 16 * 1024 * 1024;
const SNAPSHOTS: usize = 8;
const SNAP_MAX_ROWS: usize = 1000;
const MISSING_ASSETS: &str = "Dashboard assets missing. Build frontend with npm ci && npm run build, or install a Menagerie wheel.";

#[derive(Clone)]
pub struct ProxyClaims {
    pub authority: Authority,
    pub inventory_read: bool,
    pub settings_read: bool,
}

/// Production issuance, revocation and permission plumbing are owned by trust.
/// No remote listener is created unless its caller supplies this verifier.
pub trait ProxyTrust: Send + Sync {
    fn verify(&self, bearer: &str) -> Option<ProxyClaims>;
}

#[derive(Clone)]
pub struct TrustedProxy {
    pub ip: IpAddr,
    pub authority: String,
    pub trust: Arc<dyn ProxyTrust>,
}

#[derive(Clone)]
pub enum Surface {
    Local(SocketAddr),
    LegacyLan(SocketAddr),
    Proxy(TrustedProxy),
}

pub struct Node {
    pub(crate) hardware: crate::hardware::ProbeRunner,
    pub(crate) engines: Arc<crate::engine_manager::EngineManager>,
    store: Store,
    work: Option<Work>,
    state_dir: PathBuf,
    assets: Option<PathBuf>,
    token: String,
    legacy_token: String,
    lan_token: String,
    session: String,
    seq: AtomicU64,
    events: Arc<Semaphore>,
    snapshots: Mutex<HashMap<String, Snapshot>>,
    admission: tokio::sync::Mutex<()>,
    engine_removal: tokio::sync::Mutex<()>,
    engine_cancellation: tokio::sync::Mutex<()>,
    shutdown: watch::Sender<bool>,
}

struct Snapshot {
    authority: Authority,
    jobs: bool,
    filters: BTreeMap<String, String>,
    created: Instant,
    rows: Vec<Job>,
}

impl Node {
    pub fn new(
        store: Store,
        work: Option<Work>,
        state_dir: PathBuf,
        assets: Option<PathBuf>,
        shutdown: watch::Sender<bool>,
    ) -> std::io::Result<Self> {
        let engines = Arc::new(crate::engine_manager::EngineManager::open(
            state_dir.join("engines"),
        )?);
        Ok(Self {
            hardware: crate::hardware::ProbeRunner::new(),
            engines,
            store,
            work,
            state_dir,
            assets,
            shutdown,
            token: random_id().map_err(std::io::Error::other)?,
            legacy_token: random_id().map_err(std::io::Error::other)?,
            lan_token: random_id().map_err(std::io::Error::other)?,
            session: random_id().map_err(std::io::Error::other)?,
            seq: AtomicU64::new(0),
            events: Arc::new(Semaphore::new(16)),
            snapshots: Mutex::default(),
            admission: tokio::sync::Mutex::new(()),
            engine_removal: tokio::sync::Mutex::new(()),
            engine_cancellation: tokio::sync::Mutex::new(()),
        })
    }

    /// Read cached hardware evidence without requesting a probe.
    pub fn hardware_report(&self) -> menagerie_core::cache::ManagementReport {
        self.hardware.report()
    }

    pub(crate) async fn recover_engine_installs(&self) -> crate::service::StorageResult<()> {
        let jobs = self.engines.install_jobs()?;
        self.store
            .call(move |db| db.recover_engine_installs(&jobs, now_ms()))
            .await
    }

    async fn archived_engine_job(
        &self,
        id: &str,
    ) -> Result<Option<crate::engine_manager::InstallJob>, Code> {
        let id = id.to_owned();
        self.store
            .call(move |db| db.archived_engine_install(&id))
            .await
            .map_err(|_| UNAVAILABLE)
    }

    async fn engine_job(
        &self,
        id: &str,
    ) -> Result<Option<crate::engine_manager::InstallJob>, Code> {
        let live = self.engines.job(id).map_err(|_| INTERNAL)?;
        if live.as_ref().is_some_and(|job| job.state.active()) {
            return Ok(live);
        }
        Ok(self.archived_engine_job(id).await?.or(live))
    }

    fn correlation(&self) -> String {
        format!(
            "m-{}-{:x}",
            self.session,
            self.seq.fetch_add(1, Ordering::Relaxed)
        )
    }

    /// Local CLI bootstrap. Separate from the legacy browser CSRF credential.
    pub(crate) fn write_token(&self) -> std::io::Result<()> {
        use std::io::Write as _;
        let temp = self.state_dir.join(format!(".management-{}", self.session));
        let mut open = std::fs::OpenOptions::new();
        open.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut open, 0o600);
        let mut file = open.open(&temp)?;
        let result = (|| {
            writeln!(file, "{}", self.token)?;
            file.sync_all()?;
            drop(file);
            std::fs::rename(&temp, self.state_dir.join("management.token"))
        })();
        if result.is_err() {
            let _ = std::fs::remove_file(temp);
        }
        result
    }
}

fn random_id() -> Result<String, getrandom::Error> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes)?;
    Ok(bytes.iter().map(|n| format!("{n:02x}")).collect())
}

#[derive(Clone)]
struct App {
    node: Arc<Node>,
    surface: Surface,
}

pub fn router(node: Arc<Node>, surface: Surface) -> Router {
    Router::new()
        .fallback(handle)
        .with_state(App { node, surface })
}

fn tagged(key: &[u8], domain: &[u8], value: &[u8]) -> Hmac<Sha256> {
    let mut mac = Hmac::<Sha256>::new_from_slice(key).expect("HMAC permits this key length");
    mac.update(domain);
    mac.update(value);
    mac
}

fn protected_eq(value: &str, token: &str, key: &[u8]) -> bool {
    let expected = tagged(key, b"process-token\0", token.as_bytes())
        .finalize()
        .into_bytes();
    tagged(key, b"process-token\0", value.as_bytes())
        .verify_slice(&expected)
        .is_ok()
}

impl Surface {
    fn v1_claims(
        &self,
        node: &Node,
        peer: SocketAddr,
        headers: &HeaderMap,
    ) -> Result<Claims, Code> {
        let token = boundary::one(headers, "x-menagerie-token")?;
        let bearer = boundary::one(headers, "authorization")?;
        if token.is_some() && bearer.is_some() {
            return Err(UNAUTH);
        }
        match self {
            Self::Local(_)
                if peer.ip().is_loopback()
                    && token
                        .is_some_and(|v| protected_eq(v, &node.token, &node.store.cursor_key)) =>
            {
                Ok(Claims::Owner)
            }
            Self::Proxy(proxy)
                if proxy.ip == peer.ip()
                    && token.is_none()
                    && boundary::one(headers, "x-forwarded-proto")? == Some("https") =>
            {
                let value = bearer
                    .and_then(|h| h.strip_prefix("Bearer "))
                    .ok_or(UNAUTH)?;
                proxy.trust.verify(value).map(Claims::Remote).ok_or(UNAUTH)
            }
            Self::LegacyLan(_) => Err(SCOPE),
            _ => Err(UNAUTH),
        }
    }
    fn boundary(&self, peer: SocketAddr, headers: &HeaderMap) -> Result<(), Code> {
        let host = boundary::one(headers, "host")?.ok_or(SCOPE)?;
        if headers.keys().any(|key| {
            key == "forwarded"
                || (key.as_str().starts_with("x-forwarded-")
                    && !(key == "x-forwarded-proto"
                        && matches!(self, Self::Proxy(proxy) if peer.ip()==proxy.ip)))
        }) {
            return Err(SCOPE);
        }
        let scheme = match self {
            Self::Local(addr) => {
                let ok = host == addr.to_string()
                    || host.eq_ignore_ascii_case(&format!("localhost:{}", addr.port()))
                    || host.eq_ignore_ascii_case(&format!(
                        "openchamber-preview.localhost:{}",
                        addr.port()
                    ));
                if !peer.ip().is_loopback() || !ok {
                    return Err(SCOPE);
                }
                "http"
            }
            Self::LegacyLan(addr) => {
                if host != addr.to_string() {
                    return Err(SCOPE);
                }
                "http"
            }
            Self::Proxy(proxy) => {
                if peer.ip() != proxy.ip || !host.eq_ignore_ascii_case(&proxy.authority) {
                    return Err(SCOPE);
                }
                "https"
            }
        };
        if let Some(origin) = boundary::one(headers, "origin")?
            && !origin.eq_ignore_ascii_case(&format!("{scheme}://{host}"))
        {
            return Err(SCOPE);
        }
        Ok(())
    }
}

#[derive(Clone)]
enum Claims {
    Owner,
    Remote(ProxyClaims),
}

impl Claims {
    fn authority(&self) -> Authority {
        match self {
            Self::Owner => Authority {
                principal: "local-owner".into(),
                grant_generation: 1,
            },
            Self::Remote(claims) => claims.authority.clone(),
        }
    }
    fn owner(&self) -> Result<(), Code> {
        match self {
            Self::Owner => Ok(()),
            Self::Remote(_) => Err(SCOPE),
        }
    }
    fn inventory(&self) -> Result<(), Code> {
        match self {
            Self::Owner => Ok(()),
            Self::Remote(c) if c.inventory_read => Ok(()),
            _ => Err(SCOPE),
        }
    }
    fn settings(&self) -> Result<(), Code> {
        match self {
            Self::Owner => Ok(()),
            Self::Remote(c) if c.settings_read => Ok(()),
            _ => Err(SCOPE),
        }
    }
}

async fn handle(
    AxumState(app): AxumState<App>,
    ConnectInfo(peer): ConnectInfo<SocketAddr>,
    request: Request,
) -> Response {
    let path = request.uri().path();
    let v1 = path
        .strip_prefix("/api/v")
        .and_then(|rest| rest.split('/').next())
        .is_some_and(|version| !version.is_empty() && version.bytes().all(|b| b.is_ascii_digit()));
    let head = request.method() == Method::HEAD;
    let corr = app.node.correlation();
    let mut response = if v1 {
        let result = v1_entry(&app, peer, &corr, request).await;
        result.unwrap_or_else(|code| error(code, &corr, None, None))
    } else if let Err(code) = app.surface.boundary(peer, request.headers()) {
        legacy_error(
            code.0,
            if boundary::one(request.headers(), "origin")
                .ok()
                .flatten()
                .is_some()
            {
                "Same-origin requests required"
            } else {
                "Configured dashboard host required"
            },
        )
    } else {
        legacy(&app, request).await
    };
    if v1 {
        response
            .headers_mut()
            .entry("x-correlation-id")
            .or_insert_with(|| val(&corr));
    }
    response.headers_mut().insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    response
        .headers_mut()
        .insert("referrer-policy", HeaderValue::from_static("no-referrer"));
    if v1 || !response.headers().contains_key(header::CACHE_CONTROL) {
        response
            .headers_mut()
            .insert(header::CACHE_CONTROL, HeaderValue::from_static("no-store"));
    }
    if head {
        *response.body_mut() = Body::empty()
    }
    response
}

fn val(s: &str) -> HeaderValue {
    HeaderValue::from_str(s).expect("bounded server-generated header")
}

fn status(code: u16) -> StatusCode {
    StatusCode::from_u16(code).expect("known status")
}

fn json_response(code: u16, document: Value) -> Response {
    (status(code), Json(document)).into_response()
}

fn error(code: Code, correlation: &str, revision: Option<u64>, resync: Option<String>) -> Response {
    let retry = matches!(code.0, 429 | 503);
    let mut response = json_response(
        code.0,
        json!({
            "error":{"code":code.1,"message":code.2,"retryable":retry,
                "current_revision":revision.map(|r|r.to_string()),"resync":resync},
            "correlation_id":correlation,
        }),
    );
    if retry {
        response
            .headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from_static("1"));
    }
    response
        .headers_mut()
        .insert("x-correlation-id", val(correlation));
    if code.0 == 401 {
        response
            .headers_mut()
            .insert(header::WWW_AUTHENTICATE, HeaderValue::from_static("Bearer"));
    }
    response
}

fn legacy_error(code: u16, message: &'static str) -> Response {
    json_response(code, json!({"error":message}))
}

fn legacy_detail(code: u16, message: &'static str) -> Response {
    json_response(code, json!({"detail":message}))
}

fn legacy_validation() -> Response {
    json_response(
        422,
        json!({"detail":[{"type":"value_error","loc":["body"],"msg":"Invalid settings"}]}),
    )
}

fn legacy_validation_error(details: Vec<Value>) -> Response {
    json_response(422, json!({"detail": details}))
}

fn validate_legacy_settings(bytes: &[u8]) -> Result<LegacySettings, Vec<Value>> {
    let value: Value = serde_json::from_slice(bytes).map_err(|_| {
        vec![json!({"type":"type_error","loc":["body"],"msg":"JSON body is not a valid settings object"})]
    })?;
    let obj = value.as_object().ok_or_else(|| {
        vec![json!({"type":"type_error","loc":["body"],"msg":"Settings must be a JSON object"})]
    })?;
    let mut errors = Vec::new();

    // Validate sample_seconds (type: number, range 1.0–60.0)
    let sample_seconds = match obj.get("sample_seconds") {
        Some(v) => match v.as_f64() {
            Some(val) if val.is_finite() && !(1.0..=60.0).contains(&val) => {
                errors.push(json!({"type":"value_error","loc":["body","sample_seconds"],"msg":"must be between 1 and 60"}));
                2.0 // default; will cause errors to be non-empty
            }
            Some(_) => 2.0, // valid
            None => {
                errors.push(json!({"type":"type_error","loc":["body","sample_seconds"],"msg":"must be a number"}));
                2.0
            }
        },
        None => 2.0, // omitting is valid; defaults apply
    };

    // Validate retention_days (type: integer, range 1–90)
    let retention_days = match obj.get("retention_days") {
        Some(v) => match v.as_i64() {
            Some(n) if (1..=90).contains(&n) => n as u16,
            Some(_n) => {
                errors.push(json!({"type":"value_error","loc":["body","retention_days"],"msg":"must be between 1 and 90"}));
                7
            }
            None => {
                errors.push(json!({"type":"type_error","loc":["body","retention_days"],"msg":"must be an integer"}));
                7
            }
        },
        None => 7,
    };

    // Validate summary_days (type: integer, range 1–365)
    let summary_days = match obj.get("summary_days") {
        Some(v) => match v.as_i64() {
            Some(n) if (1..=365).contains(&n) => n as u16,
            Some(_n) => {
                errors.push(json!({"type":"value_error","loc":["body","summary_days"],"msg":"must be between 1 and 365"}));
                90
            }
            None => {
                errors.push(json!({"type":"type_error","loc":["body","summary_days"],"msg":"must be an integer"}));
                90
            }
        },
        None => 90,
    };

    // Validate history_quota_mib (type: integer, range 16–16384)
    let history_quota_mib = match obj.get("history_quota_mib") {
        Some(v) => match v.as_i64() {
            Some(n) if (16..=16384).contains(&n) => n as u16,
            Some(_n) => {
                errors.push(json!({"type":"value_error","loc":["body","history_quota_mib"],"msg":"must be between 16 and 16384"}));
                512
            }
            None => {
                errors.push(json!({"type":"type_error","loc":["body","history_quota_mib"],"msg":"must be an integer"}));
                512
            }
        },
        None => 512,
    };

    // Validate gpu_headroom_mib (type: integer, minimum 2048)
    let gpu_headroom_mib = match obj.get("gpu_headroom_mib") {
        Some(v) => match v.as_i64() {
            Some(n) if n >= 2048 => n as u64,
            Some(_n) => {
                errors.push(json!({"type":"value_error","loc":["body","gpu_headroom_mib"],"msg":"must be at least 2048"}));
                2048
            }
            None => {
                errors.push(json!({"type":"type_error","loc":["body","gpu_headroom_mib"],"msg":"must be an integer"}));
                2048
            }
        },
        None => 2048,
    };

    // Validate ram_headroom_mib (type: integer, minimum 4096)
    let ram_headroom_mib = match obj.get("ram_headroom_mib") {
        Some(v) => match v.as_i64() {
            Some(n) if n >= 4096 => n as u64,
            Some(_n) => {
                errors.push(json!({"type":"value_error","loc":["body","ram_headroom_mib"],"msg":"must be at least 4096"}));
                4096
            }
            None => {
                errors.push(json!({"type":"type_error","loc":["body","ram_headroom_mib"],"msg":"must be an integer"}));
                4096
            }
        },
        None => 4096,
    };

    // Validate temperature_limit (type: integer, range 60–85)
    let temperature_limit = match obj.get("temperature_limit") {
        Some(v) => match v.as_i64() {
            Some(n) if (60..=85).contains(&n) => n as u8,
            Some(_n) => {
                errors.push(json!({"type":"value_error","loc":["body","temperature_limit"],"msg":"must be between 60 and 85"}));
                85
            }
            None => {
                errors.push(json!({"type":"type_error","loc":["body","temperature_limit"],"msg":"must be an integer"}));
                85
            }
        },
        None => 85,
    };

    // Validate max_queue (type: integer, range 1–256)
    let max_queue = match obj.get("max_queue") {
        Some(v) => match v.as_i64() {
            Some(n) if (1..=256).contains(&n) => n as u16,
            Some(_n) => {
                errors.push(json!({"type":"value_error","loc":["body","max_queue"],"msg":"must be between 1 and 256"}));
                32
            }
            None => {
                errors.push(json!({"type":"type_error","loc":["body","max_queue"],"msg":"must be an integer"}));
                32
            }
        },
        None => 32,
    };

    // Validate expose_on_demand (type: boolean)
    let expose_on_demand = match obj.get("expose_on_demand") {
        Some(v) => match v.as_bool() {
            Some(b) => b,
            None => {
                errors.push(json!({"type":"type_error","loc":["body","expose_on_demand"],"msg":"must be a boolean"}));
                true
            }
        },
        None => true,
    };

    if errors.is_empty() {
        Ok(LegacySettings {
            sample_seconds,
            retention_days,
            summary_days,
            history_quota_mib,
            gpu_headroom_mib,
            ram_headroom_mib,
            temperature_limit,
            max_queue,
            expose_on_demand,
        })
    } else {
        Err(errors)
    }
}

fn method_error(correlation: &str, allow: &'static str) -> Response {
    let mut response = error(
        (405, "method_not_allowed", "Use a supported method"),
        correlation,
        None,
        None,
    );
    response
        .headers_mut()
        .insert(header::ALLOW, HeaderValue::from_static(allow));
    response
}

fn etag(node: &str, resource: &str, revision: u64) -> String {
    format!("\"{node}/{resource}/{revision}\"")
}

fn expected(headers: &HeaderMap, node: &str, resource: &str) -> Result<u64, Code> {
    let value = boundary::one(headers, "if-match")?.ok_or((
        428,
        "precondition_required",
        "A strong If-Match is required",
    ))?;
    let prefix = format!("\"{node}/{resource}/");
    let text = value
        .strip_prefix(&prefix)
        .and_then(|v| v.strip_suffix('"'))
        .ok_or(INVALID)?;
    text.parse::<u64>()
        .ok()
        .filter(|n| *n != 0 && n.to_string() == text)
        .ok_or(INVALID)
}

fn scoped(node: &str, path: &str) -> String {
    format!("/api/v1/{path}?node_id={node}")
}

fn valid_id(id: &str) -> bool {
    (3..=96).contains(&id.len())
        && id.as_bytes()[0].is_ascii_lowercase()
        && id
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'-' | b'_'))
}

fn scope(query: &BTreeMap<String, String>, node: &str, allowed: &[&str]) -> Result<(), Code> {
    if query
        .keys()
        .any(|key| !allowed.contains(&key.as_str()) && key != "node_id")
    {
        return Err(INVALID);
    }
    match query.get("node_id") {
        Some(target) if target == node => Ok(()),
        Some(target) if valid_id(target) => Err(MISSING),
        _ => Err(INVALID),
    }
}

fn settings_document(node: &str, saved: Settings) -> Response {
    let mut response = json_response(
        200,
        json!({
            "node_id":node,"revision":saved.revision.to_string(),
            "values":saved.values.safe(),"self":scoped(node,"settings")
        }),
    );
    response
        .headers_mut()
        .insert(header::ETAG, val(&etag(node, "settings", saved.revision)));
    response
}

fn operation(receipt: &Receipt, state: State) -> Value {
    json!({"node_id":receipt.node_id,"operation_id":receipt.operation_id,
        "job_id":receipt.job_id,"kind":receipt.kind,"state":state,
        "created_at":stamp(receipt.accepted_ms),
        "self":scoped(&receipt.node_id,&format!("operations/{}",receipt.operation_id)),
        "job":scoped(&receipt.node_id,&format!("jobs/{}",receipt.job_id))})
}

fn job_document(job: &Job) -> Value {
    let r = &job.receipt;
    let result = if matches!(job.state, State::Succeeded | State::Cancelled) {
        json!({"resources":[],"cleanup_confirmed":job.state==State::Cancelled,"remote_revocation_confirmed":null})
    } else {
        Value::Null
    };
    let failure = if matches!(job.state, State::Failed | State::Rejected) {
        json!({"code":"lifecycle_conflict","message":"The work owner did not complete the command",
        "retryable":false,"current_revision":null,"resync":null})
    } else {
        Value::Null
    };
    json!({"node_id":r.node_id,"operation_id":r.operation_id,"job_id":r.job_id,"kind":r.kind,"state":job.state,
        "progress":{"completed_bytes":job.completed_bytes,"total_bytes":job.total_bytes},
        "retained":[],"result":result,"error":failure,
        "operation":scoped(&r.node_id,&format!("operations/{}",r.operation_id)),
        "self":scoped(&r.node_id,&format!("jobs/{}",r.job_id))})
}

fn command(
    corr: &str,
    authority: Authority,
    headers: &HeaderMap,
    method: &Method,
    route: &str,
    query: &BTreeMap<String, String>,
    body: &Value,
) -> Result<CommandKey, Code> {
    let key = boundary::one(headers, "idempotency-key")?
        .and_then(Key::parse)
        .ok_or(INVALID)?;
    let material = serde_json_canonicalizer::to_vec(&json!({
        "method":method.as_str(),"route":route,"query":query,
        "if_match":boundary::one(headers,"if-match")?,"payload":body
    }))
    .map_err(|_| INVALID)?;
    Ok(CommandKey {
        authority,
        key,
        binding: Sha256::digest(material).into(),
        now_ms: now_ms(),
        correlation: corr.to_string(),
    })
}

fn replayed(response: &mut Response) {
    response
        .headers_mut()
        .insert("idempotency-replayed", HeaderValue::from_static("true"));
}

fn settlement(value: (Ledger, Option<Outcome>), node: &str, corr: &str) -> Result<Response, Code> {
    match value {
        (Ledger::Fresh, Some(outcome)) => outcome_response(outcome, node, corr),
        (Ledger::Replay(outcome, original), _) => {
            let mut response = outcome_response(outcome, node, &original)
                .unwrap_or_else(|code| error(code, &original, None, None));
            replayed(&mut response);
            Ok(response)
        }
        (Ledger::Conflict, _) => Err(CONFLICT),
        (Ledger::Expired, _) => Err(EXPIRED),
        (Ledger::Future, _) => Err(INVALID),
        _ => Err(INTERNAL),
    }
}

fn accepted(receipt: &Receipt, state: State) -> Response {
    let doc = operation(receipt, state);
    let location = val(doc["self"].as_str().expect("operation Location"));
    let mut response = json_response(202, doc);
    response.headers_mut().insert(header::LOCATION, location);
    response
        .headers_mut()
        .insert(header::RETRY_AFTER, HeaderValue::from_static("1"));
    response
}

fn outcome_response(outcome: Outcome, node: &str, corr: &str) -> Result<Response, Code> {
    match outcome {
        Outcome::Accepted(receipt) => Ok(accepted(&receipt, State::Queued)),
        Outcome::Settings(saved) => Ok(settings_document(node, saved)),
        Outcome::Stale(rev) => Ok(error(
            (
                412,
                "revision_conflict",
                "Refresh and review the current revision",
            ),
            corr,
            Some(rev),
            None,
        )),
        Outcome::Cancellation { job, .. } if job.state.active() => {
            Ok(accepted(&job.receipt, job.state))
        }
        Outcome::Cancellation { job, .. } => {
            Ok(json_response(200, operation(&job.receipt, job.state)))
        }
        Outcome::Missing => Err(MISSING),
        Outcome::Denied => Err(SCOPE),
        Outcome::PlanInvalid => Err((
            409,
            "plan_invalid",
            "The reviewed intent is no longer valid",
        )),
        Outcome::PlanExpired => Err((409, "plan_expired", "The reviewed intent expired")),
        Outcome::DeploymentSaved { snapshot, created } => {
            Ok(deployment_response(node, &snapshot, created))
        }
        Outcome::DeploymentRejected(reason) => Err(match reason {
            DeploymentRejection::Invalid => BAD_FIELDS,
            DeploymentRejection::OwnershipConflict => (
                409,
                "resource_in_use",
                "An instance or alias belongs to another deployment",
            ),
            DeploymentRejection::UnloadRequired => (
                409,
                "lifecycle_conflict",
                "Unload this deployment before changing membership",
            ),
            DeploymentRejection::NoProposal => {
                (409, "lifecycle_conflict", "There is no saved proposal")
            }
            DeploymentRejection::ActiveOperation => (
                409,
                "lifecycle_conflict",
                "A deployment operation is in progress",
            ),
            DeploymentRejection::Missing | DeploymentRejection::Stale(_) => INTERNAL,
        }),
        Outcome::EngineRemovalPending(_) => Err(UNAVAILABLE),
        Outcome::EngineRemoved => Ok(json_response(200, json!({"removed":true}))),
        Outcome::EngineInUse => Err((
            409,
            "resource_in_use",
            "Active, rollback, or referenced builds cannot be removed",
        )),
        Outcome::EngineSelection(body) => Ok(json_response(200, body)),
        Outcome::EngineCancellation(job) => Ok(engine_install_response(node, &job, true)),
        Outcome::EngineChanged => Err((
            409,
            "lifecycle_conflict",
            "Engine bytes changed; verify or install a new build",
        )),
        Outcome::EngineCommitWon => Err((
            409,
            "lifecycle_conflict",
            "Installation is already committing",
        )),
    }
}

async fn v1_entry(
    app: &App,
    peer: SocketAddr,
    corr: &str,
    request: Request,
) -> Result<Response, Code> {
    let uri = request.uri();
    if uri.authority().is_some() || uri.scheme().is_some() {
        return Err(INVALID);
    }
    if uri
        .path_and_query()
        .is_some_and(|s| s.as_str().len() > 8192)
    {
        return Err((414, "invalid_request", "Request URI exceeds the limit"));
    }
    if request
        .headers()
        .iter()
        .map(|(k, v)| k.as_str().len() + v.len() + 4)
        .sum::<usize>()
        > 16 * 1024
    {
        return Err((431, "invalid_request", "Request headers exceed the limit"));
    }
    app.surface.boundary(peer, request.headers())?;
    let claims = app.surface.v1_claims(&app.node, peer, request.headers())?;
    let route = uri.path().to_owned();
    let Some(relative) = route.strip_prefix("/api/v1/") else {
        return Err((
            406,
            "version_unsupported",
            "Select an advertised management version",
        ));
    };
    let query = boundary::query(uri.query())?;
    let method = request.method().clone();
    let headers = request.headers().clone();
    let node = &app.node;
    let node_id = node.store.node.as_ref();
    let read = matches!(method, Method::GET | Method::HEAD);
    let bare: Vec<_> = relative.split('/').collect();
    match bare.as_slice() {
        ["engine-recipes"] => {
            claims.owner()?;
            if !read {
                return Ok(method_error(corr, "GET, HEAD"));
            }
            scope(&query, node_id, &["source"])?;
            let source = query
                .get("source")
                .and_then(|value| menagerie_core::engine_catalog::EngineSourceId::parse(value))
                .ok_or(INVALID)?;
            let recipes = node.engines.local_recipes(source).await.map_err(|error| {
                if error.kind() == std::io::ErrorKind::Unsupported {
                    UNSUPPORTED
                } else {
                    UNAVAILABLE
                }
            })?;
            let items = recipes
                .iter()
                .map(|(id, recipe)| {
                    json!({
                        "id":id,
                        "source":recipe.source.id(),
                        "engine_family":recipe.engine_family,
                        "release":recipe.release,
                        "platform":recipe.platform.target(),
                        "backend":recipe.backend.id(),
                        "archive_format":recipe.archive_format,
                        "requirements":recipe.requirements,
                        "package_sha256":crate::engine_catalog::sha256_text(
                            &crate::engine_catalog::recipe_package_digest(recipe)
                        ),
                        "assets":recipe.assets.iter().map(|asset|json!({
                            "name":asset.name,
                            "size_bytes":asset.size,
                            "sha256":crate::engine_catalog::sha256_text(&asset.sha256)
                        })).collect::<Vec<_>>()
                    })
                })
                .collect::<Vec<_>>();
            return Ok(json_response(200, json!({"items":items})));
        }
        ["engine-installs"] => {
            claims.owner()?;
            scope(&query, node_id, &[])?;
            if method == Method::POST {
                let raw = boundary::v1_body(request).await?;
                let input = serde_json::from_value::<EngineInstallRequest>(raw.clone())
                    .map_err(|_| BAD_FIELDS)?;
                if !input.recipe_id.starts_with("recipe-")
                    || input.recipe_id.len() != 71
                    || !input.recipe_id[7..]
                        .bytes()
                        .all(|byte| byte.is_ascii_hexdigit())
                {
                    return Err(BAD_FIELDS);
                }
                let key = command(
                    corr,
                    claims.authority(),
                    &headers,
                    &method,
                    &route,
                    &query,
                    &raw,
                )?;
                return tokio::spawn(admit_engine(node.clone(), input.recipe_id, key))
                    .await
                    .map_err(|_| INTERNAL)?;
            }
            if !read {
                return Ok(method_error(corr, "GET, HEAD, POST"));
            }
            return Ok(json_response(
                200,
                json!({"items":node.engines.install_jobs().map_err(|_| INTERNAL)?
                    .iter().map(engine_install_job_document).collect::<Vec<_>>()}),
            ));
        }
        ["engine-installs", id] => {
            claims.owner()?;
            if !valid_engine_install_id(id) {
                return Err(INVALID);
            }
            if read {
                scope(&query, node_id, &[])?;
                let job = node.engine_job(id).await?.ok_or(MISSING)?;
                return Ok(engine_install_response(node_id, &job, false));
            }
            if method == Method::DELETE {
                scope(&query, node_id, &[])?;
                let body = empty_engine_body(&headers, request).await?;
                let revision = expected(&headers, node_id, id)?;
                let key = command(
                    corr,
                    claims.authority(),
                    &headers,
                    &method,
                    &route,
                    &query,
                    &body,
                )?;
                return tokio::spawn(cancel_engine(
                    node.clone(),
                    (*id).to_owned(),
                    revision,
                    key,
                    None,
                ))
                .await
                .map_err(|_| INTERNAL)?;
            }
            return Ok(method_error(corr, "GET, HEAD, DELETE"));
        }
        ["engines", build_id, "activate"] if method == Method::POST => {
            claims.owner()?;
            scope(&query, node_id, &[])?;
            let body = empty_engine_body(&headers, request).await?;
            if !valid_id(build_id) {
                return Err(INVALID);
            }
            let key = command(
                corr,
                claims.authority(),
                &headers,
                &method,
                &route,
                &query,
                &body,
            )?;
            return tokio::spawn(select_engine(node.clone(), (*build_id).into(), false, key))
                .await
                .map_err(|_| INTERNAL)?;
        }
        ["engines", build_id, "remove"] if method == Method::POST => {
            claims.owner()?;
            scope(&query, node_id, &[])?;
            if !valid_id(build_id) {
                return Err(INVALID);
            }
            if boundary::one(&headers, "content-length")?.is_some_and(|n| n != "0") {
                return Err(INVALID);
            }
            let body = boundary::v1_body(request).await?;
            let revision = expected(&headers, node_id, build_id)?;
            let key = command(
                corr,
                claims.authority(),
                &headers,
                &method,
                &route,
                &query,
                &body,
            )?;
            return tokio::spawn(remove_engine(
                node.clone(),
                (*build_id).into(),
                revision,
                key,
            ))
            .await
            .map_err(|_| INTERNAL)?;
        }
        ["engine-rollback", family] if method == Method::POST => {
            claims.owner()?;
            scope(&query, node_id, &[])?;
            let body = empty_engine_body(&headers, request).await?;
            if !matches!(*family, "llama.cpp" | "vllm" | "sglang" | "custom") {
                return Err(INVALID);
            }
            let key = command(
                corr,
                claims.authority(),
                &headers,
                &method,
                &route,
                &query,
                &body,
            )?;
            return tokio::spawn(select_engine(node.clone(), (*family).into(), true, key))
                .await
                .map_err(|_| INTERNAL)?;
        }
        ["engines"] => {
            claims.inventory()?;
            if !read {
                return Ok(method_error(corr, "GET, HEAD"));
            }
            scope(
                &query,
                node_id,
                &["provider", "installed", "limit", "cursor"],
            )?;
            if query.get("provider").is_some_and(|value| {
                value.is_empty()
                    || value.len() > 128
                    || !value.bytes().all(|byte| {
                        byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'-' | b'_')
                    })
            }) || query
                .get("installed")
                .is_some_and(|value| !matches!(value.as_str(), "true" | "false"))
                || query.get("cursor").is_some_and(|value| !valid_id(value))
            {
                return Err(INVALID);
            }
            let limit = query
                .get("limit")
                .map_or(Ok(50), |value| value.parse::<usize>())
                .map_err(|_| INVALID)?;
            if !(1..=100).contains(&limit) {
                return Err(INVALID);
            }
            let cursor = query.get("cursor").map(String::as_str);
            let provider = query.get("provider").map(String::as_str);
            let include_installed = query
                .get("installed")
                .is_none_or(|value| value.as_str() != "false");
            let rows = node.engines.installed().map_err(|_| INTERNAL)?;
            let mut rows = rows
                .into_iter()
                .filter(|_| include_installed)
                .filter(|build| provider.is_none_or(|value| build.source == value))
                .filter(|build| cursor.is_none_or(|value| build.build_id.as_str() > value))
                .collect::<Vec<_>>();
            rows.sort_by(|left, right| left.build_id.cmp(&right.build_id));
            let has_more = rows.len() > limit;
            rows.truncate(limit);
            let next_cursor = has_more
                .then(|| rows.last().map(|build| build.build_id.clone()))
                .flatten();
            let items = node
                .engines
                .scan_inventory(node_id, 1, rows)
                .await
                .map_err(engine_scan_error)?
                .iter()
                .map(|(build, intact, evidence)| {
                    engine_document(node_id, build, *intact, evidence.as_ref())
                })
                .collect::<Vec<_>>();
            return Ok(json_response(
                200,
                json!({"items":items,"next_cursor":next_cursor}),
            ));
        }
        ["engines", build_id] => {
            claims.inventory()?;
            if !read {
                return Ok(method_error(corr, "GET, HEAD"));
            }
            scope(&query, node_id, &[])?;
            if !valid_id(build_id) {
                return Err(INVALID);
            }
            let Some(build) = node.engines.get(build_id).map_err(|_| INTERNAL)? else {
                return Err(MISSING);
            };
            let rows = node
                .engines
                .scan_inventory(node_id, 1, vec![build])
                .await
                .map_err(engine_scan_error)?;
            let (build, intact, evidence) = rows.first().ok_or(INTERNAL)?;
            let mut response = json_response(
                200,
                engine_document(node_id, build, *intact, evidence.as_ref()),
            );
            response.headers_mut().insert(
                header::ETAG,
                val(&etag(node_id, build_id, build.removal_revision())),
            );
            return Ok(response);
        }
        ["capabilities"] | ["node"] | ["nodes", _] => {
            claims.inventory()?;
            if !read {
                return Ok(method_error(corr, "GET, HEAD"));
            }
            if !query.is_empty() {
                return Err(INVALID);
            }
            return match bare.as_slice() {
                ["capabilities"] => {
                    let features = if matches!(claims, Claims::Owner) {
                        json!(["node", "settings", "operations", "jobs", "events"])
                    } else if matches!(claims, Claims::Remote(ref claims) if claims.settings_read) {
                        json!(["node", "settings"])
                    } else {
                        json!(["node"])
                    };
                    Ok(json_response(
                        200,
                        json!({"management_versions":["1.0.0"],"features":features,
                        "server_time":stamp(now_ms()),"max_body_bytes":MAX_BODY,"self":"/api/v1/capabilities"}),
                    ))
                }
                ["node"] => Ok(local_node(node_id)),
                ["nodes", id] if *id == node_id => Ok(local_node(node_id)),
                _ => Err(MISSING),
            };
        }
        ["settings"] => {
            scope(&query, node_id, &[])?;
            if read {
                claims.settings()?;
                return Ok(settings_document(
                    node_id,
                    node.store
                        .call(|db| db.settings())
                        .await
                        .map_err(|_| UNAVAILABLE)?,
                ));
            }
            if method != Method::PATCH {
                return Ok(method_error(corr, "GET, HEAD, PATCH"));
            }
            claims.owner()?;
            let raw = boundary::v1_body(request).await?;
            let values =
                serde_json::from_value::<SafeSettings>(raw.clone()).map_err(|_| BAD_FIELDS)?;
            if !values.valid() {
                return Err(BAD_FIELDS);
            }
            let revision = expected(&headers, node_id, "settings")?;
            let cmd = command(
                corr,
                claims.authority(),
                &headers,
                &method,
                &route,
                &query,
                &raw,
            )?;
            let result = node
                .store
                .call(move |db| db.replace_safe(&cmd, revision, values))
                .await
                .map_err(|_| INTERNAL)?;
            return settlement(result, node_id, corr);
        }
        ["deployments"] => {
            claims.owner()?;
            if !read {
                if method != Method::POST {
                    return Ok(method_error(corr, "GET, HEAD, POST"));
                }
                scope(&query, node_id, &[])?;
                let raw = boundary::v1_body(request).await?;
                let configuration =
                    serde_json::from_value::<Configuration>(raw.clone()).map_err(|_| BAD_FIELDS)?;
                let key = command(
                    corr,
                    claims.authority(),
                    &headers,
                    &method,
                    &route,
                    &query,
                    &raw,
                )?;
                return deployment_write(node, key, DeploymentEdit::Create(configuration)).await;
            }
            scope(
                &query,
                node_id,
                &["state", "artifact_id", "limit", "cursor"],
            )?;
            return deployment_list(node, &query).await;
        }
        ["deployments", id, "proposal", "restore"] => {
            claims.owner()?;
            if method != Method::POST {
                return Ok(method_error(corr, "POST"));
            }
            if !valid_id(id) {
                return Err(INVALID);
            }
            scope(&query, node_id, &[])?;
            let revision = expected(&headers, node_id, id)?;
            let raw = boundary::v1_body(request).await?;
            #[derive(Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Restore {
                revision: String,
            }
            let historical = serde_json::from_value::<Restore>(raw.clone())
                .map_err(|_| BAD_FIELDS)?
                .revision;
            let source = historical
                .parse::<u64>()
                .ok()
                .filter(|value| *value > 0 && value.to_string() == historical)
                .ok_or(BAD_FIELDS)?;
            let key = command(
                corr,
                claims.authority(),
                &headers,
                &method,
                &route,
                &query,
                &raw,
            )?;
            return deployment_write(
                node,
                key,
                DeploymentEdit::Restore {
                    id: (*id).to_owned(),
                    revision,
                    source,
                },
            )
            .await;
        }
        ["deployments", id] | ["deployments", id, "proposal"] => {
            claims.owner()?;
            if !valid_id(id) {
                return Err(INVALID);
            }
            scope(&query, node_id, &[])?;
            let proposal = bare.len() == 3;
            if read && !proposal {
                let id = (*id).to_owned();
                let snapshot = node
                    .store
                    .call(move |db| db.deployment(&id))
                    .await
                    .map_err(|_| UNAVAILABLE)?
                    .ok_or(MISSING)?;
                return Ok(deployment_response(node_id, &snapshot, false));
            }
            if proposal && method != Method::DELETE {
                return Ok(method_error(corr, "DELETE"));
            }
            if !proposal && method != Method::PATCH {
                return Err(UNSUPPORTED);
            }
            let revision = expected(&headers, node_id, id)?;
            if proposal && boundary::one(&headers, "content-length")? != Some("0") {
                return Err(INVALID);
            }
            let raw = boundary::v1_body(request).await?;
            let key = command(
                corr,
                claims.authority(),
                &headers,
                &method,
                &route,
                &query,
                &raw,
            )?;
            let desired = if proposal {
                None
            } else {
                #[derive(Deserialize)]
                #[serde(deny_unknown_fields)]
                struct Proposal {
                    desired: Configuration,
                }
                Some(
                    serde_json::from_value::<Proposal>(raw)
                        .map_err(|_| BAD_FIELDS)?
                        .desired,
                )
            };
            return deployment_write(
                node,
                key,
                DeploymentEdit::Existing {
                    id: (*id).to_owned(),
                    revision,
                    desired,
                },
            )
            .await;
        }
        ["operations", id, "cancel"] => {
            claims.owner()?;
            if method != Method::POST {
                return Ok(method_error(corr, "POST"));
            }
            if !valid_id(id) {
                return Err(INVALID);
            }
            scope(&query, node_id, &[])?;
            // A nonempty body (including JSON null) is not bodyless.
            if boundary::one(&headers, "content-length")?.is_some_and(|n| n != "0") {
                return Err(INVALID);
            }
            let body = boundary::v1_body(request).await?;
            let cmd = command(
                corr,
                claims.authority(),
                &headers,
                &method,
                &route,
                &query,
                &body,
            )?;
            let id = (*id).to_owned();
            let op_id = id.clone();
            if let Some(job) = node
                .store
                .call(move |db| db.operation(&op_id))
                .await
                .map_err(|_| UNAVAILABLE)?
                .filter(|job| job.receipt.kind == Kind::EngineInstall)
            {
                let job_id = job.receipt.job_id.clone();
                let revision = expected(&headers, node_id, &job_id)?;
                return tokio::spawn(cancel_engine(
                    node.clone(),
                    job_id,
                    revision,
                    cmd,
                    Some(job),
                ))
                .await
                .map_err(|_| INTERNAL)?;
            }
            let result = node
                .store
                .call(move |db| db.cancel(&cmd, &id))
                .await
                .map_err(|_| INTERNAL)?;
            return settlement(result, node_id, corr);
        }
        ["operations" | "jobs", id] => {
            claims.owner()?;
            if !read {
                return Ok(method_error(corr, "GET, HEAD"));
            }
            if !valid_id(id) {
                return Err(INVALID);
            }
            scope(&query, node_id, &[])?;
            let jobs = bare[0] == "jobs";
            let id = (*id).to_owned();
            let mut job = node
                .store
                .call(move |db| if jobs { db.job(&id) } else { db.operation(&id) })
                .await
                .map_err(|_| UNAVAILABLE)?
                .ok_or(MISSING)?;
            if job.receipt.kind == Kind::EngineInstall {
                let _gate = node.admission.lock().await;
                if let Some(engine_job) = node.engine_job(&job.receipt.job_id).await? {
                    job.state = engine_job.state.management_state();
                    if jobs {
                        let mut body = job_document(&job);
                        if let Some(build) = engine_job.build_id {
                            body["result"]["resources"] =
                                json!([scoped(node_id, &format!("engines/{build}"))]);
                        }
                        let mut response = json_response(200, body);
                        response.headers_mut().insert(
                            header::ETAG,
                            val(&etag(node_id, &engine_job.id, engine_job.state.revision())),
                        );
                        return Ok(response);
                    }
                } else if job.state.active() {
                    job.state = State::Failed;
                }
            } else if matches!(job.state, State::Running | State::Stopping) {
                let owner = &node.work.as_ref().ok_or(UNAVAILABLE)?.owner;
                if matches!(
                    tokio::time::timeout(Duration::from_millis(200), owner.observe(&job)).await,
                    Err(_) | Ok(crate::service::OwnerState::Unknown)
                ) {
                    return Err(UNAVAILABLE);
                }
            }
            return Ok(json_response(
                200,
                if jobs {
                    job_document(&job)
                } else {
                    operation(&job.receipt, job.state)
                },
            ));
        }
        ["operations" | "jobs"] => {
            claims.owner()?;
            if !read {
                return Ok(method_error(corr, "GET, HEAD"));
            }
            let jobs = bare[0] == "jobs";
            scope(
                &query,
                node_id,
                &[
                    "state",
                    "limit",
                    "cursor",
                    if jobs { "kind" } else { "idempotency_key" },
                ],
            )?;
            return list(node, claims.authority(), jobs, query, corr).await;
        }
        ["events"] => {
            claims.owner()?;
            if method != Method::GET {
                return Ok(method_error(corr, "GET"));
            }
            scope(&query, node_id, &["cursor", "deployment_id"])?;
            if query.get("deployment_id").is_some_and(|id| !valid_id(id)) {
                return Err(INVALID);
            }
            return events(node.clone(), query, &headers, corr).await;
        }
        ["deployments", id, "validate"] => {
            claims.owner()?;
            if method != Method::POST {
                return Ok(method_error(corr, "POST"));
            }
            if !valid_id(id) {
                return Err(INVALID);
            }
            scope(&query, node_id, &[])?;
            let work = node.work.as_ref().ok_or(UNSUPPORTED)?;
            if !work.owner.permits_start(&claims.authority(), id) {
                return Err(SCOPE);
            }
            let body = boundary::v1_body(request).await?;
            let input =
                serde_json::from_value::<ReviewRequest>(body.clone()).map_err(|_| BAD_FIELDS)?;
            if !matches!(input.action.as_str(), "start" | "apply" | "stop")
                || !matches!(input.mode.as_str(), "apply" | "reload" | "idle" | "now")
                || input.unload_ids.len() > 100
                || (input.mode == "now" && !input.confirm_interrupt)
            {
                return Err(INVALID);
            }
            let revision = expected(&headers, node_id, id)?;
            let _key = command(
                corr,
                claims.authority(),
                &headers,
                &method,
                &route,
                &query,
                &body,
            )?;
            if input.action == "apply" {
                let target = (*id).to_owned();
                let snapshot = node
                    .store
                    .call(move |db| db.deployment(&target))
                    .await
                    .map_err(|_| UNAVAILABLE)?
                    .ok_or(MISSING)?;
                if snapshot.revision != revision {
                    return outcome_response(Outcome::Stale(snapshot.revision), node_id, corr);
                }
                if snapshot.desired.is_none() {
                    return Err((409, "lifecycle_conflict", "There is no saved proposal"));
                }
            }
            let authority = claims.authority();
            let plan = if input.action == "apply" {
                work.review_apply(&authority, id, revision, &input).await
            } else {
                work.owner.review(&authority, node_id, id, revision, &input)
            }
            .map_err(|reason| match reason {
                ReviewFailure::Stale(_) => {
                    (412, "revision_conflict", "Deployment revision changed")
                }
                ReviewFailure::Denied => SCOPE,
                ReviewFailure::Expired => (409, "plan_expired", "Review evidence expired"),
                ReviewFailure::Invalid | ReviewFailure::Changed => (
                    409,
                    "plan_invalid",
                    "Review could not be issued for the current deployment",
                ),
            })?;
            let wire_revision = revision.to_string();
            if plan.action != input.action
                || plan.node_id != node_id
                || plan.reviewed_revision != revision
                || !plan.revisions.as_array().is_some_and(|revisions| {
                    revisions.iter().any(|item| {
                        item["node_id"] == node_id
                            && item["id"] == *id
                            && item["revision"] == wire_revision.as_str()
                    })
                })
                || plan.ttl_ms == 0
                || plan.ttl_ms > 120_000
            {
                return Err(INVALID);
            }
            return Ok(json_response(
                200,
                serde_json::to_value(plan).map_err(|_| INTERNAL)?,
            ));
        }
        ["deployments", id, "start"] => {
            claims.owner()?;
            if method != Method::POST {
                return Ok(method_error(corr, "POST"));
            }
            if !valid_id(id) {
                return Err(INVALID);
            }
            scope(&query, node_id, &[])?;
            let work = node.work.clone().ok_or(UNSUPPORTED)?;
            if !work.owner.permits_start(&claims.authority(), id) {
                return Err(SCOPE);
            }
            let raw = boundary::v1_body(request).await?;
            let input = serde_json::from_value::<Approval>(raw.clone()).map_err(|_| BAD_FIELDS)?;
            if !(16..=2048).contains(&input.plan_token.len())
                || [&input.payload_digest, &input.scope_fingerprint]
                    .into_iter()
                    .any(|v| {
                        !v.strip_prefix("sha256:").is_some_and(|hex| {
                            hex.len() == 64
                                && hex
                                    .bytes()
                                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                        })
                    })
            {
                return Err(BAD_FIELDS);
            }
            let revision = expected(&headers, node_id, id)?;
            let key = command(
                corr,
                claims.authority(),
                &headers,
                &method,
                &route,
                &query,
                &raw,
            )?;
            let dispatch = tokio::spawn(admit(
                node.clone(),
                work,
                id.to_string(),
                revision,
                input,
                key,
                Kind::Start,
            ));
            return dispatch.await.map_err(|_| INTERNAL)?;
        }
        ["deployments", id, "apply"] => {
            claims.owner()?;
            if method != Method::POST {
                return Ok(method_error(corr, "POST"));
            }
            if !valid_id(id) {
                return Err(INVALID);
            }
            scope(&query, node_id, &[])?;
            let work = node.work.clone().ok_or(UNSUPPORTED)?;
            if !work.owner.permits_start(&claims.authority(), id) {
                return Err(SCOPE);
            }
            let raw = boundary::v1_body(request).await?;
            let input = serde_json::from_value::<Approval>(raw.clone()).map_err(|_| BAD_FIELDS)?;
            if !(16..=2048).contains(&input.plan_token.len())
                || [&input.payload_digest, &input.scope_fingerprint]
                    .into_iter()
                    .any(|v| {
                        !v.strip_prefix("sha256:").is_some_and(|hex| {
                            hex.len() == 64
                                && hex
                                    .bytes()
                                    .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
                        })
                    })
            {
                return Err(BAD_FIELDS);
            }
            let revision = expected(&headers, node_id, id)?;
            let key = command(
                corr,
                claims.authority(),
                &headers,
                &method,
                &route,
                &query,
                &raw,
            )?;
            let dispatch = tokio::spawn(admit(
                node.clone(),
                work,
                id.to_string(),
                revision,
                input,
                key,
                Kind::Apply,
            ));
            return dispatch.await.map_err(|_| INTERNAL)?;
        }
        _ => {}
    }
    Err(UNSUPPORTED)
}

async fn empty_engine_body(headers: &HeaderMap, request: Request) -> Result<Value, Code> {
    if boundary::one(headers, "content-length")?.is_some_and(|n| n != "0") {
        return Err(INVALID);
    }
    boundary::v1_body(request).await
}

async fn admit_engine(node: Arc<Node>, recipe: String, key: CommandKey) -> Result<Response, Code> {
    let _gate = node.admission.lock().await;
    let lookup = key.clone();
    let decision = node
        .store
        .call(move |db| db.ledger(&lookup))
        .await
        .map_err(|_| UNAVAILABLE)?;
    if !matches!(decision, Ledger::Fresh) {
        return settlement((decision, None), &node.store.node, &key.correlation);
    }
    let cmd = key.clone();
    if !node.engines.has_recipe(&recipe) {
        let outcome = node
            .store
            .call(move |db| db.bind(&cmd, Outcome::Missing))
            .await
            .map_err(|_| UNAVAILABLE)?;
        return settlement(outcome, &node.store.node, &key.correlation);
    }
    // The manager is a bounded execution cache. A terminal result must live
    // with its operation before the owner can evict it.
    let eviction = if let Some(job) = node.engines.eviction_candidate().map_err(|_| INTERNAL)? {
        let id = job.id.clone();
        node.store
            .call(move |db| db.archive_engine_install(&job, now_ms()))
            .await
            .map_err(|_| UNAVAILABLE)?;
        Some(id)
    } else {
        None
    };
    let target = recipe.clone();
    let outcome = node
        .store
        .call(move |db| db.admit_engine_install(&cmd, &target))
        .await
        .map_err(|_| UNAVAILABLE)?;
    if let (Ledger::Fresh, Some(Outcome::Accepted(receipt))) = &outcome {
        let engine = node.engines.clone();
        let id = receipt.job_id.clone();
        let job_id = id.clone();
        let registry = node.store.clone();
        let failure = crate::engine_manager::InstallJob::failed_before_dispatch(
            id.clone(),
            recipe.clone(),
            receipt.accepted_ms,
        );
        if tokio::task::spawn_blocking(move || {
            engine.dispatch_install(&recipe, &job_id, registry, eviction.as_deref())
        })
        .await
        .is_ok_and(|result| result.is_ok())
        {
            let _ = node
                .store
                .call(move |db| db.observe_engine_install(&id, State::Running, now_ms()))
                .await;
        } else {
            let _ = node
                .store
                .call(move |db| db.archive_engine_install(&failure, now_ms()))
                .await;
        }
    }
    settlement(outcome, &node.store.node, &key.correlation)
}

async fn cancel_engine(
    node: Arc<Node>,
    id: String,
    revision: u64,
    key: CommandKey,
    operation_job: Option<Job>,
) -> Result<Response, Code> {
    // Cancellation only contends with another cancellation, never a build
    // verification or disk cleanup for an unrelated selection command.
    let _gate = node.engine_cancellation.lock().await;
    let (marker, replay) = match engine_command(&node, &key).await? {
        Ok(pending) => pending,
        Err(response) => return Ok(response),
    };
    let engine = node.engines.clone();
    let command = marker.clone();
    let target = id.clone();
    let result = tokio::task::spawn_blocking(move || {
        engine.cancel_install_checked(&target, Some(revision), Some(&command))
    })
    .await
    .map_err(|_| INTERNAL)?
    .map_err(|_| UNAVAILABLE)?;
    let result = if matches!(result, Ok(None)) {
        match node.archived_engine_job(&id).await? {
            Some(job) => job
                .cancellation_view(Some(revision), Some(&marker))
                .map(Some),
            None => result,
        }
    } else {
        result
    };
    let outcome = match result {
        Ok(Some(job)) => {
            let observed = job.state.management_state();
            let job_id = job.id.clone();
            if observed == State::Stopping {
                let _ = node
                    .store
                    .call(move |db| db.observe_engine_install(&job_id, observed, now_ms()))
                    .await;
            }
            match operation_job {
                Some(_) if job.state == crate::engine_manager::InstallJobState::Committing => {
                    Outcome::EngineCommitWon
                }
                Some(mut operation_job) => {
                    operation_job.state = observed;
                    Outcome::Cancellation {
                        job: operation_job,
                        signal: false,
                    }
                }
                None => Outcome::EngineCancellation(job),
            }
        }
        Ok(None) => Outcome::Missing,
        Err(revision) => Outcome::Stale(revision),
    };
    finish_engine_command(&node, key, marker, outcome, replay).await
}

async fn select_engine(
    node: Arc<Node>,
    target: String,
    rollback: bool,
    key: CommandKey,
) -> Result<Response, Code> {
    let _gate = node.engine_removal.lock().await;
    let (marker, replay) = match engine_command(&node, &key).await? {
        Ok(pending) => pending,
        Err(response) => return Ok(response),
    };
    let manager = node.engines.clone();
    let owner = node.store.node.to_string();
    let command = marker.clone();
    let outcome = match node
        .engines
        .inventory_worker(move || {
            let build = manager.select_command(&target, rollback, &command)?;
            let (intact, evidence) = manager.scan_build(&owner, 1, &build)?;
            Ok(engine_document(&owner, &build, intact, evidence.as_ref()))
        })
        .await
    {
        Ok(body) => Outcome::EngineSelection(body),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Outcome::Missing,
        Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => return Err(UNAVAILABLE),
        Err(_) => Outcome::EngineChanged,
    };
    finish_engine_command(&node, key, marker, outcome, replay).await
}

async fn remove_engine(
    node: Arc<Node>,
    build_id: String,
    revision: u64,
    key: CommandKey,
) -> Result<Response, Code> {
    use crate::engine_store::Removal;

    // Serialize recovery with fresh attempts without blocking the registry
    // worker on engine filesystem operations.
    let _gate = node.engine_removal.lock().await;
    let (id, replay) = match engine_command(&node, &key).await? {
        Ok(pending) => pending,
        Err(response) => return Ok(response),
    };
    let (manager, marker) = (node.engines.clone(), id.clone());
    let result = match tokio::task::spawn_blocking(move || {
        manager.remove_checked(&build_id, revision, &marker)
    })
    .await
    .map_err(|_| INTERNAL)?
    .map_err(|_| UNAVAILABLE)?
    {
        Removal::Removed => Outcome::EngineRemoved,
        Removal::Missing => Outcome::Missing,
        Removal::Stale(revision) => Outcome::Stale(revision),
        Removal::InUse => Outcome::EngineInUse,
    };
    finish_engine_command(&node, key, id, result, replay).await
}

async fn engine_command(
    node: &Node,
    key: &CommandKey,
) -> Result<Result<(String, bool), Response>, Code> {
    let command = key.clone();
    match node
        .store
        .call(move |db| db.begin_engine_removal(&command))
        .await
        .map_err(|_| UNAVAILABLE)?
    {
        (Ledger::Fresh, Some(Outcome::EngineRemovalPending(id))) => Ok(Ok((id, false))),
        (Ledger::Replay(Outcome::EngineRemovalPending(id), _), _) => Ok(Ok((id, true))),
        decision => settlement(decision, &node.store.node, &key.correlation).map(Err),
    }
}

async fn finish_engine_command(
    node: &Node,
    key: CommandKey,
    id: String,
    result: Outcome,
    replay: bool,
) -> Result<Response, Code> {
    let (command_id, saved) = (id.clone(), result.clone());
    let correlation = node
        .store
        .call(move |db| db.finish_engine_removal(&key, &command_id, saved))
        .await
        .map_err(|_| UNAVAILABLE)?;
    if matches!(result, Outcome::EngineRemoved | Outcome::EngineSelection(_)) {
        let manager = node.engines.clone();
        // The registry now has the complete result; removing the recovery
        // marker is optional and cannot affect replay.
        let _ = tokio::task::spawn_blocking(move || manager.forget_removal(&id)).await;
    }
    let mut response = outcome_response(result, &node.store.node, &correlation)
        .unwrap_or_else(|code| error(code, &correlation, None, None));
    if replay {
        replayed(&mut response);
    }
    Ok(response)
}

fn engine_scan_error(error: std::io::Error) -> Code {
    if error.kind() == std::io::ErrorKind::WouldBlock {
        UNAVAILABLE
    } else {
        INTERNAL
    }
}

fn engine_document(
    node: &str,
    build: &crate::engine_store::InstalledBuild,
    intact: bool,
    engine_evidence: Option<&menagerie_core::engine_evidence::EngineEvidenceV1>,
) -> Value {
    let engine_evidence = engine_evidence.map(menagerie_protocol::EngineEvidenceResponse::from);
    let evidence = build
        .advertised_mechanisms
        .iter()
        .take(128)
        .map(|feature| {
            json!({
                "feature":feature,
                "status":if intact {"supported"} else {"unknown"},
                "source":if intact {"executable_help"} else {"unavailable"},
                "sampled_at":intact.then_some(&build.verified_at),
                "age_ms":Value::Null
            })
        })
        .collect::<Vec<_>>();
    let version = build
        .version
        .as_deref()
        .unwrap_or(&build.release)
        .chars()
        .take(128)
        .collect::<String>();
    json!({
        "node_id":node,
        "engine_build_id":build.build_id,
        "provider":build.source,
        "version":version,
        "digest":format!("sha256:{}",build.package_sha256),
        "platform":build.platform,
        "runtime_id":Value::Null,
        "integrity":if intact {"verified"} else {"changed"},
        "evidence":evidence,
        "engine_evidence":engine_evidence,
        "self":scoped(node,&format!("engines/{}",build.build_id))
    })
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct EngineInstallRequest {
    recipe_id: String,
}

fn valid_engine_install_id(id: &str) -> bool {
    id.len() == 47
        && id.starts_with("engine-install-")
        && id[15..].bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn engine_install_job_document(job: &crate::engine_manager::InstallJob) -> Value {
    json!({
        "job_id":job.id,
        "recipe_id":job.recipe_id,
        "state":job.state,
        "engine_build_id":job.build_id,
        "error":job.error
    })
}

fn engine_install_response(
    node: &str,
    job: &crate::engine_manager::InstallJob,
    cancelling: bool,
) -> Response {
    use crate::engine_manager::InstallJobState;
    let pending = cancelling && job.state == InstallJobState::Cancelling;
    let mut response = json_response(
        if pending { 202 } else { 200 },
        engine_install_job_document(job),
    );
    response.headers_mut().insert(
        header::ETAG,
        val(&etag(node, &job.id, job.state.revision())),
    );
    if pending {
        response.headers_mut().insert(
            header::LOCATION,
            val(&scoped(node, &format!("engine-installs/{}", job.id))),
        );
        response
            .headers_mut()
            .insert(header::RETRY_AFTER, HeaderValue::from_static("1"));
    }
    response
}

enum DeploymentEdit {
    Create(Configuration),
    Existing {
        id: String,
        revision: u64,
        desired: Option<Configuration>,
    },
    Restore {
        id: String,
        revision: u64,
        source: u64,
    },
}

async fn deployment_write(
    node: &Arc<Node>,
    key: CommandKey,
    edit: DeploymentEdit,
) -> Result<Response, Code> {
    let node = node.clone();
    tokio::spawn(async move {
        let corr = key.correlation.clone();
        let lookup = key.clone();
        let decision = node
            .store
            .call(move |db| db.ledger(&lookup))
            .await
            .map_err(|_| UNAVAILABLE)?;
        if !matches!(decision, Ledger::Fresh) {
            return settlement((decision, None), &node.store.node, &corr);
        }
        let work = node.work.as_ref().ok_or(UNSUPPORTED)?;
        let _reserved = match &edit {
            DeploymentEdit::Existing { id, .. } | DeploymentEdit::Restore { id, .. } => {
                Some(work.reserve(id).ok_or((
                    409,
                    "lifecycle_conflict",
                    "A deployment operation is in progress",
                ))?)
            }
            DeploymentEdit::Create(_) => None,
        };
        let check = async |target, configuration: &Configuration| {
            if !configuration.valid() {
                return Err(BAD_FIELDS);
            }
            tokio::time::timeout(
                Duration::from_secs(5),
                work.owner.check_configuration(target, configuration),
            )
            .await
            .map_err(|_| UNAVAILABLE)?
            .map_err(|reason| match reason {
                ReviewFailure::Denied => UNSUPPORTED,
                _ => (
                    409,
                    "lifecycle_conflict",
                    "Installed content or configuration is not available",
                ),
            })
        };
        let write = match edit {
            DeploymentEdit::Create(configuration) => {
                check(None, &configuration).await?;
                DeploymentWrite::Create(configuration)
            }
            DeploymentEdit::Existing {
                id,
                revision,
                desired: Some(desired),
            } => {
                let unloaded = check(Some(&id), &desired).await?;
                DeploymentWrite::Propose {
                    id,
                    revision,
                    desired,
                    unloaded,
                }
            }
            DeploymentEdit::Existing {
                id,
                revision,
                desired: None,
            } => DeploymentWrite::Discard { id, revision },
            DeploymentEdit::Restore {
                id,
                revision,
                source,
            } => {
                let lookup = id.clone();
                let historical = node
                    .store
                    .call(move |db| db.deployment_revision(&lookup, source))
                    .await
                    .map_err(|_| UNAVAILABLE)?
                    .filter(|record| record.applied_revision == source)
                    .ok_or(MISSING)?;
                let desired = historical.configuration;
                let unloaded = check(Some(&id), &desired).await?;
                DeploymentWrite::Propose {
                    id,
                    revision,
                    desired,
                    unloaded,
                }
            }
        };
        let saved = node
            .store
            .call(move |db| db.write_deployment(&key, write))
            .await
            .map_err(|_| INTERNAL)?;
        settlement(saved, &node.store.node, &corr)
    })
    .await
    .map_err(|_| INTERNAL)?
}

fn deployment_document(node: &str, snapshot: &Deployment, state: &str) -> Value {
    json!({
        "node_id": node, "deployment_id": snapshot.id,
        "self": scoped(node, &format!("deployments/{}", snapshot.id)),
        "revision": snapshot.revision.to_string(), "applied_revision": snapshot.applied_revision.to_string(),
        "configuration": snapshot.configuration, "desired": snapshot.desired,
        "state": state, "allocation_id": null
    })
}

fn deployment_response(node: &str, snapshot: &Deployment, created: bool) -> Response {
    let status = if created { 201 } else { 200 };
    let state = if created { "unloaded" } else { "unknown" };
    let mut response = json_response(status, deployment_document(node, snapshot, state));
    let headers = response.headers_mut();
    headers.insert(
        header::ETAG,
        val(&etag(node, &snapshot.id, snapshot.revision)),
    );
    if created {
        headers.insert(
            header::LOCATION,
            val(&scoped(node, &format!("deployments/{}", snapshot.id))),
        );
    }
    response
}

async fn deployment_list(node: &Node, query: &BTreeMap<String, String>) -> Result<Response, Code> {
    let artifact = query.get("artifact_id");
    let state = query.get("state").map(String::as_str);
    if artifact.is_some_and(|v| !valid_id(v))
        || state.is_some_and(|v| {
            !matches!(
                v,
                "unloaded" | "starting" | "ready" | "stopping" | "failed" | "unknown"
            )
        })
    {
        return Err(INVALID);
    }
    let limit = query
        .get("limit")
        .map(|v| {
            v.parse::<usize>()
                .ok()
                .filter(|n| (1..=100).contains(n))
                .ok_or(INVALID)
        })
        .transpose()?
        .unwrap_or(30);
    let tag = |id: &str| {
        let key = format!(
            "{}/{id}/{limit}/{}/{}",
            node.session,
            artifact.map_or("", String::as_str),
            state.unwrap_or("")
        );
        tagged(&node.store.cursor_key, b"deployment-page\0", key.as_bytes())
            .finalize()
            .into_bytes()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    };
    let after = match query.get("cursor") {
        Some(cursor) => {
            let (id, mac) = cursor.split_once('.').ok_or(INVALID)?;
            if !valid_id(id)
                || mac.len() != 64
                || !protected_eq(mac, &tag(id), &node.store.cursor_key)
            {
                return Err(INVALID);
            }
            id.to_owned()
        }
        None => String::new(),
    };
    // Without a lifecycle observation a saved record is unknown, not unloaded.
    let rows = if state.is_none_or(|v| v == "unknown") {
        let artifact = artifact.cloned();
        node.store
            .call(move |db| db.list_deployments(&after, artifact.as_deref(), limit + 1))
            .await
            .map_err(|_| UNAVAILABLE)?
    } else {
        Vec::new()
    };
    let next = rows
        .get(limit)
        .map(|_| format!("{}.{}", rows[limit - 1].id, tag(&rows[limit - 1].id)));
    let items: Vec<_> = rows
        .iter()
        .take(limit)
        .map(|row| deployment_document(&node.store.node, row, "unknown"))
        .collect();
    Ok(json_response(
        200,
        json!({"items":items,"next_cursor":next}),
    ))
}

fn local_node(node: &str) -> Response {
    json_response(
        200,
        json!({"node_id":node,"name":"Local node","revision":"1","relationship":"local",
        "reachability":"reachable","evidence":[],"self":format!("/api/v1/nodes/{node}")}),
    )
}

async fn admit(
    node: Arc<Node>,
    work: Work,
    target: String,
    revision: u64,
    input: Approval,
    key: CommandKey,
    kind: Kind,
) -> Result<Response, Code> {
    let gate = node.admission.lock().await;
    let lookup = key.clone();
    if !work.owner.permits_start(&key.authority, &target) {
        return Err(SCOPE);
    }
    let decision = node
        .store
        .call(move |db| db.ledger(&lookup))
        .await
        .map_err(|_| UNAVAILABLE)?;
    if !matches!(decision, Ledger::Fresh) {
        return settlement((decision, None), &node.store.node, &key.correlation);
    }
    let approval = if kind == Kind::Apply {
        work.approve_apply(&key.authority, &target, revision, &input)
            .await
    } else {
        work.owner.approve(
            &key.authority,
            &target,
            revision,
            &input,
            "fixture-op",
            "fixture-job",
            kind,
        )
    };
    let (deadline, approved_intent) = match approval {
        Ok(tuple) => tuple,
        Err(reason) => {
            let result = match reason {
                ReviewFailure::Stale(rev) => Outcome::Stale(rev),
                ReviewFailure::Denied => return Err(SCOPE),
                ReviewFailure::Invalid => Outcome::PlanInvalid,
                ReviewFailure::Expired => Outcome::PlanExpired,
                ReviewFailure::Changed => Outcome::PlanInvalid,
            };
            let corr = key.correlation.clone();
            let saved = node
                .store
                .call(move |db| db.bind(&key, result))
                .await
                .map_err(|_| INTERNAL)?;
            return settlement(saved, &node.store.node, &corr);
        }
    };
    let reserved = work.reserve(&target).ok_or(UNAVAILABLE)?;
    let plan_binding = Sha256::digest(input.plan_token.as_bytes()).into();
    let submission = Submission {
        command: key,
        kind,
        target,
        plan_binding,
        deadline_ms: deadline,
    };
    let admitted = node
        .store
        .call(move |db| db.submit(&submission, Some(&approved_intent)))
        .await
        .map_err(|_| INTERNAL)?;
    drop(gate);
    match admitted {
        Admission::Accepted(receipt) => {
            let response = accepted(&receipt, State::Queued);
            let shutdown = node.shutdown.subscribe();
            tokio::spawn(async move { work.dispatch(receipt, reserved, shutdown).await });
            Ok(response)
        }
        Admission::Replayed(receipt) => {
            let mut response = accepted(&receipt, State::Queued);
            replayed(&mut response);
            Ok(response)
        }
        Admission::Conflict => Err(CONFLICT),
        Admission::Expired => Err(EXPIRED),
        Admission::Future => Err(INVALID),
        Admission::PlanInvalid => Err((
            409,
            "plan_invalid",
            "The reviewed intent is no longer valid",
        )),
    }
}

fn parse_filter<T: serde::de::DeserializeOwned>(
    query: &BTreeMap<String, String>,
    key: &str,
) -> Result<Option<T>, Code> {
    query
        .get(key)
        .map(|value| serde_json::from_value(json!(value)).map_err(|_| INVALID))
        .transpose()
}

async fn list(
    node: &Node,
    authority: Authority,
    jobs: bool,
    mut filters: BTreeMap<String, String>,
    corr: &str,
) -> Result<Response, Code> {
    let cursor = filters.remove("cursor");
    let limit = filters
        .get("limit")
        .map(|v| {
            v.parse::<usize>()
                .ok()
                .filter(|n| (1..=100).contains(n))
                .ok_or(INVALID)
        })
        .transpose()?
        .unwrap_or(30);
    let state = parse_filter(&filters, "state")?;
    let kind = parse_filter(&filters, "kind")?;
    if let Some(key) = filters.get("idempotency_key") {
        if cursor.is_some() || Key::parse(key).is_none() {
            return Err(INVALID);
        }
        let key = key.clone();
        let found = node
            .store
            .call(move |db| db.by_key(&key, &authority))
            .await
            .map_err(|_| UNAVAILABLE)?;
        return Ok(json_response(
            200,
            json!({"items":found.iter().filter(|job|state.is_none_or(|filter|job.state==filter))
            .map(|job|operation(&job.receipt,job.state)).collect::<Vec<_>>(),"next_cursor":null}),
        ));
    }
    if let Some(cursor) = cursor {
        let (secret, offset) = cursor.split_once('.').ok_or(INVALID)?;
        let offset = offset
            .parse::<usize>()
            .ok()
            .filter(|n| *n > 0 && n % limit == 0)
            .ok_or(INVALID)?;
        if secret.len() != 64 || !secret.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(INVALID);
        }
        let snapshots = node.snapshots.lock().map_err(|_| INTERNAL)?;
        let Some(entry) = snapshots
            .get(secret)
            .filter(|s| s.created.elapsed() < Duration::from_secs(300))
        else {
            let path = if jobs { "jobs" } else { "operations" };
            return Ok(error(
                EXPIRED_CURSOR,
                corr,
                None,
                Some(scoped(&node.store.node, path)),
            ));
        };
        if entry.authority != authority {
            return Err(SCOPE);
        }
        if entry.jobs != jobs || entry.filters != filters || offset >= entry.rows.len() {
            return Err(INVALID);
        }
        return Ok(page(&entry.rows, jobs, limit, offset, secret));
    }
    // Fetch enough rows to cover multiple pages within a memory-bound cap.
    // A minimum of limit + 1 guarantees the first page is complete; the rest
    // fills subsequent pages without a hard cap on total matching records.
    let fetch_limit = (limit + 1).min(SNAP_MAX_ROWS);
    let rows = node
        .store
        .call(move |db| db.list_work(state, kind, jobs, fetch_limit))
        .await
        .map_err(|_| UNAVAILABLE)?;
    let secret = random_id().map_err(|_| INTERNAL)?;
    let response = page(&rows, jobs, limit, 0, &secret);
    if rows.len() > limit {
        let mut snapshots = node.snapshots.lock().map_err(|_| INTERNAL)?;
        snapshots.retain(|_, s| s.created.elapsed() < Duration::from_secs(300));
        if snapshots.len() >= SNAPSHOTS {
            let victim = snapshots
                .iter()
                .min_by_key(|(_, s)| s.created)
                .map(|(k, _)| k.clone())
                .expect("nonempty cache");
            snapshots.remove(&victim);
        }
        snapshots.insert(
            secret,
            Snapshot {
                authority,
                jobs,
                filters,
                created: Instant::now(),
                rows,
            },
        );
    }
    Ok(response)
}

fn page(rows: &[Job], jobs: bool, limit: usize, offset: usize, key: &str) -> Response {
    let items: Vec<_> = rows
        .iter()
        .skip(offset)
        .take(limit)
        .map(|job| {
            if jobs {
                job_document(job)
            } else {
                operation(&job.receipt, job.state)
            }
        })
        .collect();
    let end = offset + items.len();
    let next_cursor = (end < rows.len()).then(|| format!("{key}.{end}"));
    json_response(200, json!({"items":items,"next_cursor":next_cursor}))
}

struct Subscription {
    node: Arc<Node>,
    mark: u64,
    filter: Option<String>,
    beat: Instant,
    done: bool,
    _slot: OwnedSemaphorePermit,
}

fn event_mac(node: &Node, seq: u64, filter: Option<&str>) -> Hmac<Sha256> {
    // The registry key is node-specific. This stream is local-owner only.
    let value = format!("local-owner/1/{seq}/{}", filter.unwrap_or(""));
    tagged(
        &node.store.cursor_key,
        b"management-event\0",
        value.as_bytes(),
    )
}

fn event_cursor(node: &Node, seq: u64, filter: Option<&str>) -> String {
    let mac = event_mac(node, seq, filter).finalize().into_bytes();
    format!(
        "{seq}.{}",
        mac.iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>()
    )
}

fn parse_cursor(node: &Node, cursor: &str, filter: Option<&str>) -> Result<u64, Code> {
    let (seq, tag) = cursor.split_once('.').ok_or(INVALID)?;
    let seq = seq.parse::<u64>().map_err(|_| INVALID)?;
    if tag.len() != 64 || !tag.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(INVALID);
    }
    let mut binary = [0u8; 32];
    for (index, pair) in tag.as_bytes().chunks_exact(2).enumerate() {
        binary[index] = u8::from_str_radix(std::str::from_utf8(pair).map_err(|_| INVALID)?, 16)
            .map_err(|_| INVALID)?;
    }
    event_mac(node, seq, filter)
        .verify_slice(&binary)
        .map_err(|_| INVALID)?;
    Ok(seq)
}

async fn events(
    node: Arc<Node>,
    query: BTreeMap<String, String>,
    headers: &HeaderMap,
    corr: &str,
) -> Result<Response, Code> {
    let header = boundary::one(headers, "last-event-id")?;
    let param = query.get("cursor").map(String::as_str);
    if header.zip(param).is_some_and(|(a, b)| a != b) {
        return Err(INVALID);
    }
    let filter = query.get("deployment_id").cloned();
    let (low, high) = node
        .store
        .call(|db| db.event_window(now_ms()))
        .await
        .map_err(|_| UNAVAILABLE)?;
    let mark = if let Some(cursor) = header.or(param) {
        let seq = parse_cursor(&node, cursor, filter.as_deref())?;
        if !(low..=high).contains(&seq) {
            return Ok(error(
                EXPIRED_CURSOR,
                corr,
                None,
                Some("/api/v1/node".into()),
            ));
        }
        seq
    } else {
        high
    };
    let permit = node
        .events
        .clone()
        .try_acquire_owned()
        .map_err(|_| RATE_LIMIT)?;
    let state = Subscription {
        node,
        mark,
        filter,
        beat: Instant::now(),
        done: false,
        _slot: permit,
    };
    let source = stream::unfold(state, |mut sub| async {
        if sub.done {
            return None;
        }
        let mut shutdown = sub.node.shutdown.subscribe();
        loop {
            if *shutdown.borrow() {
                return None;
            }
            let mark = sub.mark;
            let rows = sub
                .node
                .store
                .call(move |db| {
                    let (low, high) = db.event_window(now_ms())?;
                    if mark < low || high.saturating_sub(mark) > 256 {
                        return Ok(None);
                    }
                    Ok(Some(db.events(mark)?))
                })
                .await;
            match rows {
                Ok(None) => {
                    let value =
                        event_frame(&sub.node, "resync_required", None, now_ms(), None, None)?;
                    sub.done = true;
                    return Some((Ok::<_, std::convert::Infallible>(value), sub));
                }
                Ok(Some(rows)) => {
                    for row in rows {
                        sub.mark = row.seq;
                        if sub.filter.as_ref().is_some_and(|id| *id != row.target) {
                            continue;
                        }
                        let token = event_cursor(&sub.node, row.seq, sub.filter.as_deref());
                        let value = event_frame(
                            &sub.node,
                            "operation",
                            Some(token),
                            row.at_ms,
                            Some(row.operation),
                            Some(row.state),
                        )?;
                        return Some((Ok(value), sub));
                    }
                }
                Err(_) => return None,
            }
            if sub.beat.elapsed() >= Duration::from_secs(10) {
                sub.beat = Instant::now();
                return Some((Ok(Bytes::from_static(b": heartbeat\n\n")), sub));
            }
            tokio::select! {
                _ = tokio::time::sleep(Duration::from_millis(250)) => {},
                _ = shutdown.changed() => return None,
            }
        }
    });
    Ok((
        [
            (header::CONTENT_TYPE, "text/event-stream"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        Body::from_stream(source),
    )
        .into_response())
}

fn event_frame(
    node: &Node,
    event: &str,
    cursor: Option<String>,
    at: u64,
    operation: Option<String>,
    state: Option<State>,
) -> Option<Bytes> {
    let token = cursor.or_else(|| random_id().ok())?;
    let data = json!({"cursor":token,"node_id":&*node.store.node,"type":event,"at":stamp(at),
        "subject":{"node_id":&*node.store.node,"id":operation.as_deref().unwrap_or(&node.store.node)},
        "correlation_id":node.correlation(),"state":state});
    let frame = format!("id: {token}\nevent: {event}\ndata: {data}\n\n");
    (frame.len() < 4096).then(|| Bytes::from(frame))
}

async fn legacy(app: &App, request: Request) -> Response {
    let path = request.uri().path().to_owned();
    let method = request.method();
    let read = matches!(*method, Method::GET | Method::HEAD);
    let local = matches!(app.surface, Surface::Local(_));
    let node = &app.node;
    if matches!(app.surface, Surface::Proxy(_)) {
        return legacy_error(404, "Not Found");
    }
    if path == "/models" || path == "/v1" || path.starts_with("/v1/") {
        return if local {
            // Consumer features are owned by the gateway work, not management.
            legacy_detail(404, "Not Found")
        } else {
            legacy_error(403, "Inference API is available on loopback only")
        };
    }
    if !boundary::read_method(method) && path.starts_with("/api/") {
        let expected = if local {
            &node.legacy_token
        } else {
            &node.lan_token
        };
        if !boundary::one(request.headers(), "x-menagerie-token")
            .ok()
            .flatten()
            .is_some_and(|v| protected_eq(v, expected, &node.store.cursor_key))
        {
            return legacy_error(403, "Current dashboard token required");
        }
        if request.headers().contains_key(header::TRANSFER_ENCODING) {
            return legacy_error(
                411,
                "Content-Length required; chunked request bodies are not accepted",
            );
        }
        if let Ok(Some(len)) = boundary::one(request.headers(), "content-length") {
            match len.parse::<usize>() {
                Ok(n) if n > LEGACY_MAX_BODY => {
                    return legacy_error(413, "Request body exceeds 16 MiB");
                }
                Ok(_) => {}
                Err(_) => return legacy_error(400, "Invalid content length"),
            }
        }
    }
    match (read, path.as_str()) {
        (true, "/ready") => {
            let ready = node.store.ready().await;
            json_response(if ready { 200 } else { 503 }, json!({"ready":ready}))
        }
        (true, "/health") => json_response(
            200,
            json!({"ok":true,"service":"menagerie","active":[],"inflight":{}}),
        ),
        (true, "/metrics") => {
            "# TYPE menagerie_gateway_waiting gauge\nmenagerie_gateway_waiting 0\n".into_response()
        }
        (true, "/api/status") => match node.store.call(|db| db.settings()).await {
            Ok(settings) => json_response(
                200,
                json!({
                    "latest_request_throughput":null,"current_request_throughput":null,
                    "model_request_throughput":[],"model_request_queue":{},
                    "version":env!("CARGO_PKG_VERSION"),"app_update":"unsupported","app_update_release":null,
                    "instance_id":node.session,"csrf_token":if local {&node.legacy_token} else {&node.lan_token},
                    "host":{"gpus":[],"stale":true},
                    "collector":{"consecutive_errors":0,"last_error":null,"last_error_at":null},
                    "deployments":[],"serving_deployments":[],
                    "queue":0,"settings":settings.values.legacy,"gateway":"/v1","gateway_url":"",
                    "state_path":if local {node.state_dir.to_string_lossy()} else {"".into()}
                }),
            ),
            Err(_) => legacy_error(503, "Menagerie is temporarily unavailable"),
        },
        (false, "/api/settings") if request.method() == Method::POST => {
            let expected = match boundary::query(request.uri().query()) {
                Ok(query) if query.is_empty() => None,
                Ok(query) if query.len() == 1 && query.contains_key("expected") => {
                    let Some(rev) = query["expected"].parse::<u64>().ok() else {
                        return legacy_validation();
                    };
                    Some(rev)
                }
                _ => return legacy_validation(),
            };
            let bytes = match boundary::bounded(request, LEGACY_MAX_BODY).await {
                Ok(bytes) => bytes,
                Err((413, _, _)) => return legacy_error(413, "Request body exceeds 16 MiB"),
                Err(_) => return legacy_validation(),
            };
            let settings = match validate_legacy_settings(&bytes) {
                Ok(s) => s,
                Err(details) => return legacy_validation_error(details),
            };
            match node
                .store
                .call(move |db| db.replace_legacy(expected, settings))
                .await
            {
                Ok(Outcome::Stale(_)) => {
                    legacy_error(409, "settings/host changed; refresh and retry")
                }
                Ok(Outcome::Settings(settings)) => {
                    let mut response = json!(settings.values.legacy);
                    response["id"] = json!("host");
                    response["revision"] = json!(settings.revision);
                    json_response(200, response)
                }
                _ => legacy_error(503, "Menagerie is temporarily unavailable"),
            }
        }
        (false, "/api/daemon/shutdown") if request.method() == Method::POST => {
            if !local {
                return legacy_detail(403, "Daemon shutdown is loopback-only");
            }
            let trigger = node.shutdown.clone();
            tokio::spawn(async move {
                tokio::time::sleep(Duration::from_millis(100)).await;
                trigger.send_replace(true);
            });
            json_response(200, json!({"stopping":true}))
        }
        (true, "/" | "/favicon.svg" | "/logo.png" | "/logo-mono.png") => asset(node, &path).await,
        (true, path) if path.starts_with("/assets/") => asset(node, path).await,
        (true, path) if path == "/docs" || path == "/redoc" => json_response(
            200,
            json!({ "message": "Menagerie API documentation not available on this surface." }),
        ),
        (true, "/docs/oauth2-redirect") => legacy_error(404, "Not Found"),
        (true, "/openapi.json") => {
            legacy_error(404, "OpenAPI schema is not available on this surface")
        }
        (true, path) if path.starts_with("/assets/") => asset(node, path).await,
        _ => legacy_detail(404, "Not Found"),
    }
}

async fn asset(node: &Node, path: &str) -> Response {
    let Some(root) = node.assets.clone() else {
        return if path == "/" {
            legacy_error(503, MISSING_ASSETS)
        } else {
            legacy_detail(404, "Not Found")
        };
    };
    let relative = if path == "/" {
        "index.html"
    } else {
        path.trim_start_matches('/')
    };
    if !relative.split('/').all(|p| {
        !p.is_empty()
            && !matches!(p, "." | "..")
            && p.bytes()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, b'-' | b'_' | b'.'))
    }) {
        return legacy_detail(404, "Not Found");
    }
    let file = root.join(relative);
    let mime = match file.extension().and_then(|s| s.to_str()) {
        Some("html") => "text/html; charset=utf-8",
        Some("js" | "mjs") => "text/javascript; charset=utf-8",
        Some("css") => "text/css; charset=utf-8",
        Some("svg") => "image/svg+xml",
        Some("png") => "image/png",
        Some("woff2") => "font/woff2",
        Some("json") => "application/json",
        _ => "application/octet-stream",
    };
    let data = tokio::task::spawn_blocking(move || {
        use std::io::Read as _;
        let file = file.canonicalize()?;
        if !file.starts_with(root.canonicalize()?) || !file.is_file() {
            return Err(std::io::Error::other("invalid asset"));
        }
        let mut bytes = Vec::new();
        const MAX: usize = 32 * 1024 * 1024;
        std::fs::File::open(file)?
            .take((MAX + 1) as u64)
            .read_to_end(&mut bytes)?;
        if bytes.len() > MAX {
            return Err(std::io::Error::other("asset exceeds limit"));
        }
        Ok(bytes)
    })
    .await;
    match data {
        Ok(Ok(data)) => ([(header::CONTENT_TYPE, mime)], data).into_response(),
        _ if path == "/" => legacy_error(503, MISSING_ASSETS),
        _ => legacy_detail(404, "Not Found"),
    }
}
