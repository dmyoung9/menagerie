//! End-to-end checks on ephemeral sockets using the normal daemon composition.

use std::{
    net::SocketAddr,
    path::{Path, PathBuf},
    sync::{
        Arc,
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use futures_util::future::BoxFuture;
use menagerie_core::engine_evidence::{
    EngineBuildManifest, EngineEvidenceProvider, EngineEvidenceV1, EvidenceFreshness, Finding,
    FindingStatus, MechanismEvidence, Sha256Digest, VerificationScope,
};
use menagerie_daemon::{
    daemon::{self, Listeners, Options},
    deployment::{Configuration, Deployment},
    deployment_review::{ArtifactFact, Facts, MechanismRequirement, WorkloadFact},
    http::{self, Node, ProxyClaims, ProxyTrust, Surface, TrustedProxy},
    operations::{ApprovedIntent, Authority, Job, Kind, Receipt},
    service::{Approval, OwnerState, ReviewFailure, ReviewRequest, Store, WorkOwner, now_ms},
};
use reqwest::{Client, Method, RequestBuilder, Response};
use serde_json::{Value, json};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{oneshot, watch},
    task::JoinHandle,
};

const TARGET: &str = "fixture-deployment";
const PLAN: &str = "fixture-review-token";
const DIGEST: &str = "sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const RUNNING: usize = 1;
const COMPLETED: usize = 2;
const CLEANED: usize = 3;
const ABSENT: usize = 4;
const FAILED: usize = 5;
static KEY_ID: AtomicU64 = AtomicU64::new(1);

#[derive(Default)]
struct Owner {
    starts: AtomicUsize,
    stops: AtomicUsize,
    outcome: AtomicUsize,
    block_dispatch: AtomicBool,
    deny: AtomicBool,
    deadline: AtomicU64,
    evidence: FakeEvidenceProvider,
    deployment_loaded: AtomicBool,
    device_changed: AtomicBool,
    artifact_changed: AtomicBool,
    other_workload: AtomicBool,
    unload_other: AtomicBool,
    other_protected: AtomicBool,
}

#[derive(Default)]
struct FakeEvidenceProvider {
    build: AtomicU64,
    verified_expired: AtomicBool,
}

impl EngineEvidenceProvider for FakeEvidenceProvider {
    type Error = std::convert::Infallible;

    fn snapshot(&self) -> Result<EngineEvidenceV1, Self::Error> {
        let build = self.build.load(Ordering::SeqCst);
        let expired = self.verified_expired.load(Ordering::SeqCst);
        let now = std::time::SystemTime::now();
        let manifest = EngineBuildManifest {
            engine_family: "llama.cpp".into(),
            supplier: "fixture".into(),
            release: "fixture-release".into(),
            target_platform: "linux-x86_64".into(),
            package_sha256: Sha256Digest([0x33; 32]),
            executable_sha256: Sha256Digest([if build == 0 { 0x11 } else { 0x22 }; 32]),
            companion_sha256: vec![Sha256Digest([0x44; 32])],
            advertised_mechanisms: vec!["draft".into()],
        };
        let mut verified = Finding::unknown("execution", "no current result");
        if expired {
            verified.freshness = EvidenceFreshness::Expired;
        }
        Ok(EngineEvidenceV1 {
            node_id: "n1".into(),
            enrollment_generation: 2,
            engine_build_id: manifest.build_id(),
            manifest,
            mechanisms: vec![(
                "draft".into(),
                MechanismEvidence {
                    advertised: Finding {
                        status: FindingStatus::Supported,
                        source: "fixture-help".into(),
                        observed_at: Some(now),
                        freshness: EvidenceFreshness::Current,
                        reason: None,
                    },
                    verified,
                    verification_scope: None,
                },
            )],
            observed_at: now,
        })
    }
}

impl WorkOwner for Owner {
    fn permits_start(&self, authority: &Authority, target: &str) -> bool {
        authority.principal == "local-owner"
            && (target == TARGET || target.starts_with("deployment-"))
            && !self.deny.load(Ordering::SeqCst)
    }

    fn check_configuration<'a>(
        &'a self,
        _: Option<&'a str>,
        configuration: &'a Configuration,
    ) -> BoxFuture<'a, Result<bool, ReviewFailure>> {
        Box::pin(async move {
            if configuration.engine_build_id != "fixture-build"
                || configuration.instances.iter().any(|member| {
                    member
                        .artifact_ids
                        .iter()
                        .any(|id| id != "fixture-artifact")
                })
            {
                return Err(ReviewFailure::Invalid);
            }
            Ok(!self.deployment_loaded.load(Ordering::SeqCst))
        })
    }

    fn deployment_facts<'a>(
        &'a self,
        node: &'a str,
        _: &'a Deployment,
        _: &'a ReviewRequest,
    ) -> BoxFuture<'a, Result<Facts, ReviewFailure>> {
        Box::pin(async move {
            let mut engine = self.evidence.snapshot().unwrap();
            engine.node_id = node.into();
            let device = VerificationScope {
                executable_sha256: engine.manifest.executable_sha256,
                companion_sha256: engine.manifest.companion_sha256.clone(),
                device_id: Some(
                    if self.device_changed.load(Ordering::SeqCst) {
                        "gpu-b"
                    } else {
                        "gpu-a"
                    }
                    .into(),
                ),
                driver_id: None,
                runtime_id: None,
                workload: None,
            };
            let bytes = if self.artifact_changed.load(Ordering::SeqCst) {
                0x66
            } else {
                0x55
            };
            let mut affected = std::collections::BTreeMap::new();
            if self.other_workload.load(Ordering::SeqCst) {
                affected.insert(
                    "other-workload".into(),
                    WorkloadFact {
                        revision: 1,
                        allocation: "allocation-b".into(),
                        busy: false,
                        protected: self.other_protected.load(Ordering::SeqCst),
                    },
                );
            }
            Ok(Facts {
                installed_build: "fixture-build".into(),
                engine,
                artifacts: [(
                    "fixture-artifact".into(),
                    ArtifactFact {
                        revision: 1,
                        bytes: Sha256Digest([bytes; 32]),
                    },
                )]
                .into(),
                device,
                affected,
                unload: if self.unload_other.load(Ordering::SeqCst) {
                    ["other-workload".into()].into()
                } else {
                    Default::default()
                },
                requirements: vec![MechanismRequirement::Advertised("draft".into())],
            })
        })
    }

    fn approve(
        &self,
        authority: &Authority,
        target: &str,
        revision: u64,
        input: &Approval,
        _operation_id: &str,
        _job_id: &str,
        _: Kind,
    ) -> Result<(Option<u64>, ApprovedIntent), ReviewFailure> {
        if revision != 1 {
            return Err(ReviewFailure::Stale(1));
        }
        if input.plan_token != PLAN
            || input.payload_digest != DIGEST
            || input.scope_fingerprint != DIGEST
        {
            return Err(ReviewFailure::Invalid);
        }
        let deadline = self.deadline.load(Ordering::SeqCst);
        Ok((
            (deadline > 0).then_some(deadline),
            ApprovedIntent {
                node_id: "fixture-node".into(),
                deployment_id: target.into(),
                revision,
                action: "start".into(),
                principal: authority.principal.clone(),
                generation: authority.grant_generation,
                review: json!({
                    "scope":input.scope_fingerprint,
                }),
            },
        ))
    }

    fn dispatch_ready<'a>(&'a self, _: &'a Receipt) -> BoxFuture<'a, ()> {
        Box::pin(async {
            while self.block_dispatch.load(Ordering::SeqCst) {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
    }

    fn start<'a>(&'a self, _: &'a Job) -> BoxFuture<'a, ()> {
        Box::pin(async {
            self.starts.fetch_add(1, Ordering::SeqCst);
        })
    }

    fn execute<'a>(&'a self, job: &'a Job) -> BoxFuture<'a, Result<(), ReviewFailure>> {
        Box::pin(async move {
            self.start(job).await;
            Ok(())
        })
    }

    fn observe<'a>(&'a self, _: &'a Job) -> BoxFuture<'a, OwnerState> {
        Box::pin(async {
            match self.outcome.load(Ordering::SeqCst) {
                RUNNING => OwnerState::Running {
                    completed: 7,
                    total: Some(11),
                },
                COMPLETED => OwnerState::Completed,
                CLEANED => OwnerState::CleanedUp,
                ABSENT => OwnerState::NotStarted,
                FAILED => OwnerState::Failed,
                _ => OwnerState::Unknown,
            }
        })
    }

    fn stop<'a>(&'a self, _: &'a Job) -> BoxFuture<'a, ()> {
        Box::pin(async {
            self.stops.fetch_add(1, Ordering::SeqCst);
        })
    }
}

struct Trust(AtomicBool);

impl ProxyTrust for Trust {
    fn verify(&self, bearer: &str) -> Option<ProxyClaims> {
        let settings_read = match bearer {
            "fixture-viewer" if self.0.load(Ordering::SeqCst) => true,
            "fixture-inventory" => false,
            _ => return None,
        };
        Some(ProxyClaims {
            authority: Authority {
                principal: "fixture-peer".into(),
                grant_generation: 4,
            },
            inventory_read: true,
            settings_read,
        })
    }
}

struct Running {
    address: SocketAddr,
    proxy: Option<SocketAddr>,
    stop: watch::Sender<bool>,
    join: JoinHandle<menagerie_daemon::service::StorageResult<()>>,
    client: Client,
    credential: String,
    node: String,
}

impl Running {
    async fn open(
        state: &Path,
        resume: bool,
        assets: Option<PathBuf>,
        owner: Option<Arc<Owner>>,
        trust: Option<Arc<Trust>>,
    ) -> Self {
        let local = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let address = local.local_addr().unwrap();
        let proxy = if let Some(trust) = trust {
            let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
            Some((
                listener,
                TrustedProxy {
                    ip: "127.0.0.1".parse().unwrap(),
                    authority: "fixture.example".into(),
                    trust,
                },
            ))
        } else {
            None
        };
        let proxy_addr = proxy.as_ref().map(|(p, _)| p.local_addr().unwrap());
        let listeners = Listeners {
            local,
            lan: None,
            proxy,
        };
        let options = Options {
            state: state.to_owned(),
            resume,
            assets,
        };
        let provider = owner.map(|owner| owner as Arc<dyn WorkOwner>);
        let (stop, _) = watch::channel(false);
        let shutdown = stop.clone();
        let (tx, rx) = oneshot::channel();
        let join = tokio::spawn(daemon::run(listeners, options, provider, shutdown, || {
            let _ = tx.send(());
        }));
        tokio::time::timeout(Duration::from_secs(5), rx)
            .await
            .unwrap()
            .unwrap();
        let credential = std::fs::read_to_string(state.join("management.token"))
            .unwrap()
            .trim()
            .to_owned();
        let client = Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(5))
            .build()
            .unwrap();
        let mut run = Self {
            address,
            proxy: proxy_addr,
            stop,
            join,
            client,
            credential,
            node: String::new(),
        };
        let (_, doc) = result(
            run.api(Method::GET, "/api/v1/node").send().await.unwrap(),
            200,
        )
        .await;
        run.node = doc["node_id"].as_str().unwrap().to_owned();
        run
    }

    fn request(&self, method: Method, path: &str) -> RequestBuilder {
        self.client
            .request(method, format!("http://{}{path}", self.address))
    }

    fn api(&self, method: Method, path: &str) -> RequestBuilder {
        self.request(method, path)
            .header("x-menagerie-token", &self.credential)
    }

    fn scoped(&self, path: &str) -> String {
        format!("/api/v1/{path}?node_id={}", self.node)
    }

    fn start(&self, key: &str) -> RequestBuilder {
        self.start_with(
            key,
            &json!({"plan_token":PLAN,"payload_digest":DIGEST,"scope_fingerprint":DIGEST}),
        )
    }

    fn start_with(&self, key: &str, approval: &Value) -> RequestBuilder {
        self.api(
            Method::POST,
            &self.scoped(&format!("deployments/{TARGET}/start")),
        )
        .header("idempotency-key", key)
        .header("if-match", format!("\"{}/{TARGET}/1\"", self.node))
        .json(approval)
    }

    fn validate_apply(&self, target: &str, revision: &str) -> RequestBuilder {
        self.api(
            Method::POST,
            &self.scoped(&format!("deployments/{target}/validate")),
        )
        .header("if-match", format!("\"{}/{target}/{revision}\"", self.node))
        .header("idempotency-key", key())
        .json(&json!({
            "action":"apply",
            "mode":"apply",
            "unload_ids":[],
            "confirm_interrupt":false
        }))
    }

    fn apply_with(
        &self,
        target: &str,
        revision: &str,
        key: &str,
        approval: &Value,
    ) -> RequestBuilder {
        self.api(
            Method::POST,
            &self.scoped(&format!("deployments/{target}/apply")),
        )
        .header("idempotency-key", key)
        .header("if-match", format!("\"{}/{target}/{revision}\"", self.node))
        .json(approval)
    }

    async fn close(self) {
        self.stop.send_replace(true);
        tokio::time::timeout(Duration::from_secs(6), self.join)
            .await
            .unwrap()
            .unwrap()
            .unwrap();
    }
}

fn key() -> String {
    key_at(now_ms())
}
fn key_at(ms: u64) -> String {
    format!(
        "m1.{ms:013}.00000000-0000-4000-8000-{:012x}",
        KEY_ID.fetch_add(1, Ordering::Relaxed)
    )
}

async fn result(response: Response, expected: u16) -> (reqwest::header::HeaderMap, Value) {
    let status = response.status().as_u16();
    let headers = response.headers().clone();
    let body: Value = response.json().await.unwrap();
    assert_eq!(
        status,
        expected,
        "unexpected wire response code: {}",
        body.get("error")
            .and_then(|v| v["code"].as_str())
            .unwrap_or("none")
    );
    (headers, body)
}

async fn code(response: Response, status: u16, expected: &str) {
    let (headers, body) = result(response, status).await;
    assert_eq!(body["error"]["code"], expected);
    let corr = headers["x-correlation-id"].to_str().unwrap();
    assert_eq!(body["correlation_id"], corr);
    assert!(body["error"]["message"].as_str().unwrap().len() <= 256);
    fixture_fields(&body, "error");
    assert!(!body.to_string().contains(PLAN));
}

fn fixture_fields(body: &Value, sample: &str) {
    let fixture: Value = serde_json::from_str(include_str!(
        "../../../tests/fixtures/management_api/exchanges.json"
    ))
    .unwrap();
    let template = &fixture["samples"][sample]["value"];
    assert_eq!(
        body.as_object().unwrap().keys().collect::<Vec<_>>(),
        template.as_object().unwrap().keys().collect::<Vec<_>>()
    );
    for (field, value) in template.as_object().unwrap() {
        if let Some(template) = value.as_object()
            && !template.contains_key("$sample")
            && let Some(actual) = body[field].as_object()
        {
            assert_eq!(
                actual.keys().collect::<Vec<_>>(),
                template.keys().collect::<Vec<_>>()
            );
        }
    }
}

async fn until(check: impl Fn() -> bool) {
    tokio::time::timeout(Duration::from_secs(4), async {
        while !check() {
            tokio::time::sleep(Duration::from_millis(10)).await
        }
    })
    .await
    .unwrap();
}

async fn state(run: &Running, path: &str, desired: &str) -> Value {
    tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            let res = run.api(Method::GET, path).send().await.unwrap();
            if res.status().as_u16() == 200 {
                let body: Value = res.json().await.unwrap();
                if body["state"] == desired {
                    break body;
                }
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap()
}

#[tokio::test]
async fn fresh_resume_assets_and_revisioned_settings_use_the_same_state() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("state");
    let first = Running::open(&path, false, None, None, None).await;
    assert_eq!(
        result(
            first.request(Method::GET, "/ready").send().await.unwrap(),
            200
        )
        .await
        .1,
        json!({"ready":true})
    );
    let missing = result(first.request(Method::GET, "/").send().await.unwrap(), 503)
        .await
        .1;
    assert!(
        missing["error"]
            .as_str()
            .unwrap()
            .starts_with("Dashboard assets missing.")
    );
    let caps = result(
        first
            .api(Method::GET, "/api/v1/capabilities")
            .send()
            .await
            .unwrap(),
        200,
    )
    .await
    .1;
    assert_eq!(caps["management_versions"], json!(["1.0.0"]));
    fixture_fields(&caps, "capabilities");
    assert_eq!(caps["max_body_bytes"], 1048576);
    assert!(!caps["features"].to_string().contains("deployments"));
    let time = caps["server_time"].as_str().unwrap();
    assert!(time.contains('T') && time.ends_with('Z'));
    let legacy = result(
        first
            .request(Method::GET, "/api/status")
            .send()
            .await
            .unwrap(),
        200,
    )
    .await
    .1;
    let legacy_token = legacy["csrf_token"].as_str().unwrap();
    assert_ne!(legacy_token, first.credential);
    assert_eq!(legacy["serving_deployments"], json!([]));
    let (headers, setting) = result(
        first
            .api(Method::GET, &first.scoped("settings"))
            .send()
            .await
            .unwrap(),
        200,
    )
    .await;
    assert_eq!(
        setting["values"],
        json!({"theme":"system","history_days":90})
    );
    let before = headers["etag"].clone();
    let saved = result(
        first
            .request(Method::POST, "/api/settings")
            .header("x-menagerie-token", legacy_token)
            .json(&json!({"max_queue":19,"expose_on_demand":false}))
            .send()
            .await
            .unwrap(),
        200,
    )
    .await
    .1;
    assert_eq!(saved["id"], "host");
    assert_eq!(saved["revision"], 2);
    assert_eq!(saved["max_queue"], 19);
    let stale_legacy = result(
        first
            .request(Method::POST, "/api/settings?expected=1")
            .header("x-menagerie-token", legacy_token)
            .json(&json!({"max_queue":99}))
            .send()
            .await
            .unwrap(),
        409,
    )
    .await
    .1;
    assert!(stale_legacy["error"].is_string());
    let resource = first.scoped("settings");
    let patch = |etag: reqwest::header::HeaderValue, request_key: &str, body: Value| {
        first
            .api(Method::PATCH, &resource)
            .header("if-match", etag)
            .header("idempotency-key", request_key)
            .json(&body)
    };
    let stale = patch(before, &key(), json!({"theme":"light","history_days":91}))
        .send()
        .await
        .unwrap();
    code(stale, 412, "revision_conflict").await;
    let (headers, _) = result(first.api(Method::GET, &resource).send().await.unwrap(), 200).await;
    let update_key = key();
    let update = json!({"theme":"dark","history_days":109});
    let (_, saved) = result(
        patch(headers["etag"].clone(), &update_key, update.clone())
            .send()
            .await
            .unwrap(),
        200,
    )
    .await;
    let (replay, repeated) = result(
        patch(headers["etag"].clone(), &update_key, update)
            .send()
            .await
            .unwrap(),
        200,
    )
    .await;
    assert_eq!(replay["idempotency-replayed"], "true");
    assert_eq!(saved, repeated);
    code(
        patch(
            headers["etag"].clone(),
            &update_key,
            json!({"theme":"light","history_days":109}),
        )
        .send()
        .await
        .unwrap(),
        409,
        "operation_key_conflict",
    )
    .await;
    let old_token = first.credential.clone();
    first.close().await;

    let assets = temp.path().join("assets-build");
    std::fs::create_dir_all(assets.join("assets")).unwrap();
    std::fs::write(assets.join("index.html"), "<main>fixture shell</main>").unwrap();
    std::fs::write(assets.join("assets/app.js"), "export {}").unwrap();
    let run = Running::open(&path, true, Some(assets), None, None).await;
    assert_eq!(
        run.request(Method::GET, "/")
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
        "<main>fixture shell</main>"
    );
    assert_eq!(
        run.request(Method::GET, "/assets/app.js")
            .send()
            .await
            .unwrap()
            .text()
            .await
            .unwrap(),
        "export {}"
    );
    assert_ne!(old_token, run.credential);
    code(
        run.request(Method::GET, "/api/v1/node")
            .header("x-menagerie-token", old_token)
            .send()
            .await
            .unwrap(),
        401,
        "unauthenticated",
    )
    .await;
    let saved = result(run.api(Method::GET, &resource).send().await.unwrap(), 200)
        .await
        .1;
    assert_eq!(saved["values"], json!({"theme":"dark","history_days":109}));
    let settings = result(
        run.request(Method::GET, "/api/status")
            .send()
            .await
            .unwrap(),
        200,
    )
    .await
    .1["settings"]
        .clone();
    assert_eq!(settings["max_queue"], 19);
    assert_eq!(settings["expose_on_demand"], false);
    assert_eq!(settings["summary_days"], 109);
    run.close().await;
}

#[tokio::test]
async fn engine_inventory_is_node_scoped_and_does_not_expose_local_paths() {
    let temp = tempfile::tempdir().unwrap();
    let run = Running::open(&temp.path().join("state"), false, None, None, None).await;
    let (_, inventory) = result(
        run.api(Method::GET, &run.scoped("engines"))
            .send()
            .await
            .unwrap(),
        200,
    )
    .await;
    assert_eq!(inventory["items"], json!([]));
    assert_eq!(inventory["next_cursor"], Value::Null);
    let installs = run.scoped("engine-installs");
    let result = run
        .api(Method::POST, &installs)
        .header("Idempotency-Key", key())
        .json(&json!({"recipe_id":format!("recipe-{}", "1".repeat(64)), "argv":["not accepted"]}))
        .send()
        .await
        .unwrap();
    assert!(result.status().is_client_error());
    let result = run
        .api(Method::POST, &installs)
        .header("Idempotency-Key", key())
        .json(&json!({"recipe_id":format!("recipe-{}", "1".repeat(64))}))
        .send()
        .await
        .unwrap();
    assert_eq!(result.status(), 404);
    assert_eq!(
        run.request(Method::GET, &run.scoped("engines"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    run.close().await;
}

#[tokio::test]
async fn framing_and_authentication_refuse_requests_before_dispatch() {
    let temp = tempfile::tempdir().unwrap();
    let fake = Arc::new(Owner::default());
    let run = Running::open(
        &temp.path().join("state"),
        false,
        None,
        Some(fake.clone()),
        None,
    )
    .await;
    let route = run.scoped("settings");
    let location = &run.scoped(&format!("deployments/{TARGET}/start"));
    code(
        run.request(Method::GET, &route).send().await.unwrap(),
        401,
        "unauthenticated",
    )
    .await;
    code(
        run.api(Method::GET, &route)
            .header("origin", "https://fixture.invalid")
            .send()
            .await
            .unwrap(),
        403,
        "scope_denied",
    )
    .await;
    code(
        run.api(Method::GET, &route)
            .header("host", "fixture.invalid")
            .send()
            .await
            .unwrap(),
        403,
        "scope_denied",
    )
    .await;
    code(
        run.api(Method::GET, &route)
            .header("forwarded", "proto=https")
            .send()
            .await
            .unwrap(),
        403,
        "scope_denied",
    )
    .await;
    code(
        run.api(Method::GET, &format!("{route}&node_id={}", run.node))
            .send()
            .await
            .unwrap(),
        400,
        "invalid_request",
    )
    .await;
    let etag = format!("\"{}/{TARGET}/1\"", run.node);
    for (body, expected) in [
        ("{\"plan_token\":\"fixture-review-token\",".to_owned(), 400),
        (
            "{\"plan_token\":\"fixture-review-token\",\"plan_token\":\"fixture-secret\"}"
                .to_owned(),
            400,
        ),
        (format!("{}null{}", "[".repeat(33), "]".repeat(33)), 400),
        ("{\"does_not_exist\":true}".to_owned(), 422),
        (" ".repeat(1_048_577), 413),
    ] {
        let response = run
            .api(Method::POST, location)
            .header("idempotency-key", key())
            .header("if-match", &etag)
            .header("content-type", "application/json")
            .body(body)
            .send()
            .await
            .unwrap();
        code(
            response,
            expected,
            match expected {
                422 => "validation_failed",
                413 => "body_too_large",
                _ => "invalid_request",
            },
        )
        .await;
    }
    let bodyless = raw(&run, location, &etag, "").await;
    assert!(bodyless.starts_with("HTTP/1.1 411 ") && bodyless.contains("\"length_required\""));
    let chunked = raw(
        &run,
        location,
        &etag,
        "Transfer-Encoding: chunked\r\nContent-Type: application/json\r\n",
    )
    .await;
    assert!(chunked.starts_with("HTTP/1.1 400 ") && chunked.contains("\"invalid_request\""));
    code(
        run.start(&key_at(now_ms() - 301_000)).send().await.unwrap(),
        409,
        "operation_key_expired",
    )
    .await;
    assert_eq!(fake.starts.load(Ordering::SeqCst), 0);
    assert_eq!(
        result(
            run.api(Method::GET, &run.scoped("jobs"))
                .send()
                .await
                .unwrap(),
            200
        )
        .await
        .1["items"],
        json!([])
    );
    run.close().await;
}

async fn raw(run: &Running, path: &str, etag: &str, framing: &str) -> String {
    let mut stream = TcpStream::connect(run.address).await.unwrap();
    let ending = if framing.starts_with("Transfer-Encoding") {
        "0\r\n\r\n"
    } else {
        ""
    };
    let message = format!(
        "POST {path} HTTP/1.1\r\nHost: {}\r\nConnection: close\r\nX-Menagerie-Token: {}\r\nIf-Match: {etag}\r\nIdempotency-Key: {}\r\n{framing}\r\n{ending}",
        run.address,
        run.credential,
        key()
    );
    stream.write_all(message.as_bytes()).await.unwrap();
    let mut output = String::new();
    tokio::time::timeout(Duration::from_secs(3), stream.read_to_string(&mut output))
        .await
        .unwrap()
        .unwrap();
    output
}

#[tokio::test]
async fn failed_acceptance_and_recovery_before_dispatch_do_not_start_work() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("state");
    let fake = Arc::new(Owner::default());
    fake.block_dispatch.store(true, Ordering::SeqCst);
    let first = Running::open(&path, false, None, Some(fake.clone()), None).await;
    let connection = rusqlite::Connection::open(path.join("registry-rust.sqlite3")).unwrap();
    connection
        .execute_batch(
            "CREATE TRIGGER fixture_full BEFORE INSERT ON operation_events
                              BEGIN SELECT RAISE(ABORT,'synthetic disk failure'); END;",
        )
        .unwrap();
    let request_key = key();
    code(
        first.start(&request_key).send().await.unwrap(),
        500,
        "internal_error",
    )
    .await;
    assert_eq!(fake.starts.load(Ordering::SeqCst), 0);
    assert_eq!(
        result(
            first
                .api(Method::GET, &first.scoped("operations"))
                .send()
                .await
                .unwrap(),
            200
        )
        .await
        .1["items"],
        json!([])
    );
    connection
        .execute_batch("DROP TRIGGER fixture_full")
        .unwrap();
    drop(connection);
    let (headers, accepted) = result(first.start(&request_key).send().await.unwrap(), 202).await;
    let location = headers["location"].to_str().unwrap().to_owned();
    assert_eq!(accepted["self"], location);
    fixture_fields(&accepted, "operation");
    assert_eq!(accepted["state"], "queued");
    assert_eq!(fake.starts.load(Ordering::SeqCst), 0);
    first.close().await;
    fake.block_dispatch.store(false, Ordering::SeqCst);
    let second = Running::open(&path, true, None, Some(fake.clone()), None).await;
    let (repeat, replay) = result(second.start(&request_key).send().await.unwrap(), 202).await;
    assert_eq!(repeat["idempotency-replayed"], "true");
    assert_eq!(repeat["location"], headers["location"]);
    assert_eq!(accepted, replay);
    assert_eq!(
        result(
            second.api(Method::GET, &location).send().await.unwrap(),
            200
        )
        .await
        .1["state"],
        "queued"
    );
    fake.outcome.store(ABSENT, Ordering::SeqCst);
    state(&second, &location, "rejected").await;
    assert_eq!(fake.starts.load(Ordering::SeqCst), 0);
    second.close().await;
}

#[tokio::test]
async fn concurrent_acknowledgments_and_restart_do_not_repeat_effect() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("state");
    let fake = Arc::new(Owner::default());
    let first = Running::open(&path, false, None, Some(fake.clone()), None).await;
    let request_key = key();
    let (a, b) = tokio::join!(
        first.start(&request_key).send(),
        first.start(&request_key).send()
    );
    let (ha, a) = result(a.unwrap(), 202).await;
    let (hb, b) = result(b.unwrap(), 202).await;
    assert_eq!(ha["location"], hb["location"]);
    assert_ne!(
        ha.get("idempotency-replayed"),
        hb.get("idempotency-replayed")
    );
    assert_eq!(a, b);
    until(|| fake.starts.load(Ordering::SeqCst) == 1).await;
    // The owner recorded the effect, but cannot yet confirm its result.
    first.close().await;
    let second = Running::open(&path, true, None, Some(fake.clone()), None).await;
    fake.deny.store(true, Ordering::SeqCst);
    code(
        second.start(&request_key).send().await.unwrap(),
        403,
        "scope_denied",
    )
    .await;
    fake.deny.store(false, Ordering::SeqCst);
    let (repeat, replay) = result(second.start(&request_key).send().await.unwrap(), 202).await;
    assert_eq!(repeat["location"], ha["location"]);
    assert_eq!(replay, a);
    assert_eq!(repeat["idempotency-replayed"], "true");
    let location = a["self"].as_str().unwrap();
    code(
        second.api(Method::GET, location).send().await.unwrap(),
        503,
        "unavailable",
    )
    .await;
    let lookup = format!(
        "{}&idempotency_key={request_key}",
        second.scoped("operations")
    );
    let original = result(second.api(Method::GET, &lookup).send().await.unwrap(), 200)
        .await
        .1;
    assert_eq!(original["items"][0]["operation_id"], a["operation_id"]);
    assert_eq!(original["items"][0]["state"], "running");
    let changed = second.start(&request_key)
        .json(&json!({"plan_token":"changed-fixture-token","payload_digest":DIGEST,"scope_fingerprint":DIGEST}));
    code(changed.send().await.unwrap(), 409, "operation_key_conflict").await;
    code(
        second.start(&key()).send().await.unwrap(),
        409,
        "plan_invalid",
    )
    .await;
    fake.outcome.store(COMPLETED, Ordering::SeqCst);
    state(&second, location, "succeeded").await;
    assert_eq!(fake.starts.load(Ordering::SeqCst), 1);
    second.close().await;
}

#[tokio::test]
async fn deployment_http_keeps_running_configuration_and_saves_proposals() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("state");
    let owner = Arc::new(Owner::default());
    let run = Running::open(&path, false, None, Some(owner.clone()), None).await;
    let make = |instance: &str, alias: &str| {
        json!({
            "name":"Test pool","engine_build_id":"fixture-build",
            "instances":[{
                "instance_id":instance,"variant_id":"fixture-variant",
                "artifact_ids":["fixture-artifact"],"alias":alias,"options":{"context":0}
            }],
            "policy":{"enabled":true,"max_loaded":1,"allow_idle_unload":false}
        })
    };
    let collection = run.scoped("deployments");
    let create_key = key();
    let create = |k: &str, config: &Value| {
        run.api(Method::POST, &collection)
            .header("idempotency-key", k)
            .json(config)
    };
    let current = make("instance-a", "alias-a");
    let (headers, created) = result(create(&create_key, &current).send().await.unwrap(), 201).await;
    assert_eq!(created["configuration"], current);
    assert_eq!(created["applied_revision"], "1");
    let location = headers["location"].to_str().unwrap();
    assert_eq!(created["self"], location);
    let (replay_headers, replay) =
        result(create(&create_key, &current).send().await.unwrap(), 201).await;
    assert_eq!(replay_headers["idempotency-replayed"], "true");
    assert_eq!(created, replay);
    result(
        create(&key(), &make("instance-b", "alias-b"))
            .send()
            .await
            .unwrap(),
        201,
    )
    .await;
    let list = format!("{collection}&limit=1&artifact_id=fixture-artifact");
    let (_, first) = result(run.api(Method::GET, &list).send().await.unwrap(), 200).await;
    let next = format!("{list}&cursor={}", first["next_cursor"].as_str().unwrap());
    let (_, second) = result(run.api(Method::GET, &next).send().await.unwrap(), 200).await;
    assert_ne!(
        first["items"][0]["deployment_id"],
        second["items"][0]["deployment_id"]
    );
    assert!(second["next_cursor"].is_null());

    owner.deployment_loaded.store(true, Ordering::SeqCst);
    let patch = |etag: &reqwest::header::HeaderValue, desired: &Value| {
        run.api(Method::PATCH, location)
            .header("if-match", etag.clone())
            .header("idempotency-key", key())
            .json(&json!({"desired":desired}))
    };
    let mut changed = current.clone();
    changed["instances"][0]["options"] = json!({});
    let (updated_headers, staged) =
        result(patch(&headers["etag"], &changed).send().await.unwrap(), 200).await;
    assert_eq!(staged["desired"], changed);
    assert_eq!(staged["configuration"], current);
    assert_eq!(staged["applied_revision"], "1");
    code(
        patch(&headers["etag"], &changed).send().await.unwrap(),
        412,
        "revision_conflict",
    )
    .await;
    let mut membership = changed.clone();
    membership["instances"][0]["instance_id"] = json!("instance-c");
    code(
        patch(&updated_headers["etag"], &membership)
            .send()
            .await
            .unwrap(),
        409,
        "lifecycle_conflict",
    )
    .await;
    let id = created["deployment_id"].as_str().unwrap();
    let discard = run.scoped(&format!("deployments/{id}/proposal"));
    let (_, discarded) = result(
        run.api(Method::DELETE, &discard)
            .header("content-length", "0")
            .header("if-match", updated_headers["etag"].clone())
            .header("idempotency-key", key())
            .send()
            .await
            .unwrap(),
        200,
    )
    .await;
    assert!(discarded["desired"].is_null());
    assert_eq!(discarded["configuration"], current);
    assert_eq!(discarded["revision"], "3");
    assert_eq!(owner.starts.load(Ordering::SeqCst), 0);
    assert_eq!(owner.stops.load(Ordering::SeqCst), 0);
    run.close().await;
    let restarted = Running::open(&path, true, None, None, None).await;
    let (_, persisted) = result(
        restarted.api(Method::GET, location).send().await.unwrap(),
        200,
    )
    .await;
    assert_eq!(persisted, discarded);
    restarted.close().await;
}

async fn make_proposal(run: &Running) -> (String, Value, Value) {
    let configuration = json!({
        "name":"Test pool","engine_build_id":"fixture-build",
        "instances":[{
            "instance_id":"instance-a","variant_id":"fixture-variant",
            "artifact_ids":["fixture-artifact"],"alias":"alias-a","options":{"context":0}
        }],
        "policy":{"enabled":true,"max_loaded":1,"allow_idle_unload":false}
    });
    let (headers, created) = result(
        run.api(Method::POST, &run.scoped("deployments"))
            .header("idempotency-key", key())
            .json(&configuration)
            .send()
            .await
            .unwrap(),
        201,
    )
    .await;
    let mut desired = configuration;
    desired["instances"][0]["options"]["context"] = json!(8192);
    desired["instances"][0]["enabled"] = json!(false);
    let (_, proposed) = result(
        run.api(Method::PATCH, created["self"].as_str().unwrap())
            .header("idempotency-key", key())
            .header("if-match", headers["etag"].clone())
            .json(&json!({"desired":desired}))
            .send()
            .await
            .unwrap(),
        200,
    )
    .await;
    (
        created["deployment_id"].as_str().unwrap().into(),
        proposed,
        desired,
    )
}

fn approval(plan: &Value) -> Value {
    json!({
        "plan_token":plan["plan_token"],
        "payload_digest":plan["payload_digest"],
        "scope_fingerprint":plan["scope_fingerprint"]
    })
}

#[tokio::test]
async fn production_apply_revalidates_build_and_ignores_expired_execution_evidence() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("state");
    let fake = Arc::new(Owner::default());
    fake.evidence.verified_expired.store(true, Ordering::SeqCst);
    let run = Running::open(&path, false, None, Some(fake.clone()), None).await;
    let (target, proposed, desired) = make_proposal(&run).await;
    let location = proposed["self"].as_str().unwrap();
    let revision = proposed["revision"].as_str().unwrap();
    let deployment = || run.api(Method::GET, location);
    let preview = || run.validate_apply(&target, revision);
    let apply = |plan: &Value| run.apply_with(&target, revision, &key(), &approval(plan));

    let (_, reviewed) = result(preview().send().await.unwrap(), 200).await;
    assert_eq!(reviewed["action"], "apply");
    assert_eq!(reviewed["node_id"], run.node);
    assert_eq!(
        reviewed["revisions"],
        json!([
            {"node_id":run.node,"id":target,"revision":"2"},
            {"node_id":run.node,"id":"fixture-artifact","revision":"1"}
        ])
    );
    assert_eq!(reviewed["warnings"], json!([]));
    for changed in [
        &fake.device_changed,
        &fake.artifact_changed,
        &fake.other_workload,
    ] {
        changed.store(true, Ordering::SeqCst);
        code(apply(&reviewed).send().await.unwrap(), 409, "plan_invalid").await;
        changed.store(false, Ordering::SeqCst);
    }
    // The provider changes build bytes while the deployment revision is unchanged.
    // Revalidation must reject before admitting work, unloading or starting.
    fake.evidence.build.store(1, Ordering::SeqCst);
    code(apply(&reviewed).send().await.unwrap(), 409, "plan_invalid").await;
    assert_eq!(fake.starts.load(Ordering::SeqCst), 0);
    assert_eq!(fake.stops.load(Ordering::SeqCst), 0);
    assert!(
        result(
            run.api(Method::GET, &run.scoped("operations"))
                .send()
                .await
                .unwrap(),
            200
        )
        .await
        .1["items"]
            .as_array()
            .unwrap()
            .is_empty()
    );

    assert_eq!(
        result(deployment().send().await.unwrap(), 200).await.1,
        proposed
    );
    let (_, fresh) = result(preview().send().await.unwrap(), 200).await;
    // Identical public effects have identical public digests; executable
    // evidence belongs to the private, server-issued binding.
    assert_eq!(fresh["scope_fingerprint"], reviewed["scope_fingerprint"]);
    assert_ne!(fresh["plan_token"], reviewed["plan_token"]);
    fake.block_dispatch.store(true, Ordering::SeqCst);
    let (_, queued) = result(apply(&fresh).send().await.unwrap(), 202).await;
    fake.evidence.build.store(0, Ordering::SeqCst);
    fake.block_dispatch.store(false, Ordering::SeqCst);
    state(&run, queued["self"].as_str().unwrap(), "rejected").await;
    assert_eq!(fake.starts.load(Ordering::SeqCst), 0);
    assert_eq!(fake.stops.load(Ordering::SeqCst), 0);
    assert_eq!(
        result(deployment().send().await.unwrap(), 200).await.1,
        proposed
    );

    let (_, fresh) = result(preview().send().await.unwrap(), 200).await;
    let (_, accepted) = result(apply(&fresh).send().await.unwrap(), 202).await;
    until(|| fake.starts.load(Ordering::SeqCst) == 1).await;
    assert_eq!(accepted["state"], "queued");
    assert_eq!(fake.stops.load(Ordering::SeqCst), 0);
    fake.outcome.store(COMPLETED, Ordering::SeqCst);
    state(&run, accepted["self"].as_str().unwrap(), "succeeded").await;
    let (headers, applied) = result(deployment().send().await.unwrap(), 200).await;
    assert_eq!(applied["configuration"], desired);
    assert!(applied["desired"].is_null());
    assert_eq!(applied["applied_revision"], "3");
    let restore_path = run.scoped(&format!("deployments/{target}/proposal/restore"));
    let restore = |revision: &str| {
        run.api(Method::POST, &restore_path)
            .header("if-match", headers["etag"].clone())
            .header("idempotency-key", key())
            .json(&json!({"revision":revision}))
    };
    code(restore("2").send().await.unwrap(), 404, "not_found").await;
    let (_, restored) = result(restore("1").send().await.unwrap(), 200).await;
    assert_eq!(restored["desired"], proposed["configuration"]);
    assert_eq!(restored["configuration"], desired);
    assert_eq!(restored["applied_revision"], "3");
    assert_eq!(restored["revision"], "4");
    assert_eq!(fake.starts.load(Ordering::SeqCst), 1);
    run.close().await;
}

#[tokio::test]
async fn review_requires_exact_unload_consent_and_refuses_protected_work() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("state");
    let owner = Arc::new(Owner::default());
    let run = Running::open(&path, false, None, Some(owner.clone()), None).await;
    let (id, proposed, _) = make_proposal(&run).await;
    owner.other_workload.store(true, Ordering::SeqCst);
    owner.unload_other.store(true, Ordering::SeqCst);
    let revision = proposed["revision"].as_str().unwrap();
    let preview = |unload: Value| {
        run.api(
            Method::POST,
            &run.scoped(&format!("deployments/{id}/validate")),
        )
        .header("idempotency-key", key())
        .header("if-match", format!("\"{}/{id}/{revision}\"", run.node))
        .json(&json!({
            "action":"apply","mode":"reload","confirm_interrupt":false,"unload_ids":unload
        }))
    };
    code(
        preview(json!([])).send().await.unwrap(),
        409,
        "plan_invalid",
    )
    .await;
    let unload = json!([{"node_id":run.node,"id":"other-workload"}]);
    let (_, plan) = result(preview(unload.clone()).send().await.unwrap(), 200).await;
    assert_eq!(plan["effects"]["unload"], unload);
    owner.other_protected.store(true, Ordering::SeqCst);
    code(
        run.apply_with(&id, revision, &key(), &approval(&plan))
            .send()
            .await
            .unwrap(),
        409,
        "plan_invalid",
    )
    .await;
    assert_eq!(owner.starts.load(Ordering::SeqCst), 0);
    assert_eq!(owner.stops.load(Ordering::SeqCst), 0);
    run.close().await;
}

#[tokio::test]
async fn cancelled_or_failed_apply_keeps_the_saved_proposal_for_recovery() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("state");
    let fake = Arc::new(Owner::default());
    let run = Running::open(&path, false, None, Some(fake.clone()), None).await;
    let (target, proposed, _) = make_proposal(&run).await;
    let revision = proposed["revision"].as_str().unwrap();
    let location = proposed["self"].as_str().unwrap();
    let preview = || run.validate_apply(&target, revision);
    let apply = |plan: &Value| run.apply_with(&target, revision, &key(), &approval(plan));
    let (_, plan) = result(preview().send().await.unwrap(), 200).await;
    fake.block_dispatch.store(true, Ordering::SeqCst);
    let (_, queued) = result(apply(&plan).send().await.unwrap(), 202).await;
    let operation = queued["self"].as_str().unwrap();
    let cancel_path = run.scoped(&format!(
        "operations/{}/cancel",
        queued["operation_id"].as_str().unwrap()
    ));
    result(
        run.api(Method::POST, &cancel_path)
            .header("idempotency-key", key())
            .header("content-length", "0")
            .send()
            .await
            .unwrap(),
        202,
    )
    .await;
    fake.block_dispatch.store(false, Ordering::SeqCst);
    fake.outcome.store(ABSENT, Ordering::SeqCst);
    state(&run, operation, "cancelled").await;
    assert_eq!(fake.starts.load(Ordering::SeqCst), 0);
    assert_eq!(
        result(run.api(Method::GET, location).send().await.unwrap(), 200)
            .await
            .1,
        proposed
    );

    fake.outcome.store(RUNNING, Ordering::SeqCst);
    fake.evidence.build.store(1, Ordering::SeqCst);
    let (_, plan) = result(preview().send().await.unwrap(), 200).await;
    let (_, queued) = result(apply(&plan).send().await.unwrap(), 202).await;
    until(|| fake.starts.load(Ordering::SeqCst) == 1).await;
    fake.outcome.store(FAILED, Ordering::SeqCst);
    let operation = queued["self"].as_str().unwrap().to_owned();
    state(&run, &operation, "failed").await;
    run.close().await;
    let restarted = Running::open(&path, true, None, Some(fake.clone()), None).await;
    state(&restarted, &operation, "failed").await;
    assert_eq!(
        result(
            restarted.api(Method::GET, location).send().await.unwrap(),
            200
        )
        .await
        .1,
        proposed
    );
    assert_eq!(fake.starts.load(Ordering::SeqCst), 1);
    restarted.close().await;
}

#[tokio::test]
async fn bounded_events_do_not_block_cancellation_or_claim_cleanup() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("state");
    let fake = Arc::new(Owner::default());
    fake.outcome.store(RUNNING, Ordering::SeqCst);
    let run = Running::open(&path, false, None, Some(fake.clone()), None).await;
    let events = run.scoped("events");
    let mut sse = run.api(Method::GET, &events).send().await.unwrap();
    assert_eq!(sse.headers()["content-type"], "text/event-stream");
    // Do not read this stream while accepting or cancelling the operation.
    let (_, receipt) = result(run.start(&key()).send().await.unwrap(), 202).await;
    until(|| fake.starts.load(Ordering::SeqCst) == 1).await;
    let job = state(&run, receipt["job"].as_str().unwrap(), "running").await;
    fixture_fields(&job, "job");
    let progress = tokio::time::timeout(Duration::from_secs(4), async {
        loop {
            let job = state(&run, job["self"].as_str().unwrap(), "running").await;
            if job["progress"]["completed_bytes"] == 7 {
                break job["progress"].clone();
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(progress, json!({"completed_bytes":7,"total_bytes":11}));
    let operation = receipt["operation_id"].as_str().unwrap();
    let cancel = run.scoped(&format!("operations/{operation}/cancel"));
    let cancel_key = key();
    let cancel_request = || {
        run.api(Method::POST, &cancel)
            .header("idempotency-key", &cancel_key)
            .header("content-length", "0")
    };
    let (_, stopping) = result(cancel_request().send().await.unwrap(), 202).await;
    assert_eq!(stopping["state"], "stopping");
    until(|| fake.stops.load(Ordering::SeqCst) > 0).await;
    assert_eq!(
        result(
            run.api(Method::GET, receipt["self"].as_str().unwrap())
                .send()
                .await
                .unwrap(),
            200
        )
        .await
        .1["state"],
        "stopping"
    );
    let bytes = sse.chunk().await.unwrap().unwrap();
    let frame = std::str::from_utf8(&bytes).unwrap();
    assert!(frame.contains("event: operation"));
    let sample: Value = serde_json::from_str(
        frame
            .lines()
            .find_map(|s| s.strip_prefix("data: "))
            .unwrap(),
    )
    .unwrap();
    fixture_fields(&sample, "event");
    assert!(!frame.contains(&run.credential) && !frame.contains(PLAN));
    let cursor = frame
        .lines()
        .find_map(|line| line.strip_prefix("id: "))
        .unwrap()
        .to_owned();
    // Fill the durable event window faster than the subscriber can drain. Synthetic
    // rows use an existing fixture operation and never drive the provider.
    let mut db = rusqlite::Connection::open(path.join("registry-rust.sqlite3")).unwrap();
    let tx = db.transaction().unwrap();
    for _ in 0..300 {
        tx.execute(
            "INSERT INTO operation_events(operation,state,at_ms) VALUES (?1,'stopping',?2)",
            rusqlite::params![operation, i64::try_from(now_ms()).unwrap()],
        )
        .unwrap();
    }
    tx.commit().unwrap();
    drop(db);
    let response = run
        .api(Method::GET, &events)
        .header("last-event-id", &cursor)
        .send()
        .await
        .unwrap();
    let overflow = response.text().await.unwrap();
    assert!(overflow.contains("event: resync_required"));
    drop(sse);
    fake.outcome.store(COMPLETED, Ordering::SeqCst);
    state(&run, receipt["self"].as_str().unwrap(), "succeeded").await;
    let (headers, repeat) = result(cancel_request().send().await.unwrap(), 202).await;
    assert_eq!(headers["idempotency-replayed"], "true");
    assert_eq!(repeat, stopping);
    let (_, terminal) = result(
        run.api(Method::POST, &cancel)
            .header("idempotency-key", key())
            .header("content-length", "0")
            .send()
            .await
            .unwrap(),
        200,
    )
    .await;
    assert_eq!(terminal["state"], "succeeded");
    run.close().await;
}

#[tokio::test]
async fn deadline_requests_cleanup_but_only_the_owner_can_confirm_it() {
    let temp = tempfile::tempdir().unwrap();
    let fake = Arc::new(Owner::default());
    fake.outcome.store(RUNNING, Ordering::SeqCst);
    fake.deadline.store(now_ms() + 1_000, Ordering::SeqCst);
    let run = Running::open(
        &temp.path().join("state"),
        false,
        None,
        Some(fake.clone()),
        None,
    )
    .await;
    let (_, receipt) = result(run.start(&key()).send().await.unwrap(), 202).await;
    let job = receipt["job"].as_str().unwrap();
    state(&run, job, "stopping").await;
    until(|| fake.stops.load(Ordering::SeqCst) > 0).await;
    fake.outcome.store(CLEANED, Ordering::SeqCst);
    let cancelled = state(&run, job, "cancelled").await;
    assert_eq!(cancelled["result"]["cleanup_confirmed"], true);
    run.close().await;
}

#[tokio::test]
async fn proxy_and_legacy_lan_cannot_reach_loopback_authority_or_inference() {
    let temp = tempfile::tempdir().unwrap();
    let trust = Arc::new(Trust(AtomicBool::new(true)));
    let run = Running::open(
        &temp.path().join("state"),
        false,
        None,
        None,
        Some(trust.clone()),
    )
    .await;
    let proxy_address = run.proxy.unwrap();
    let proxy = |method: Method, path: &str| {
        run.client
            .request(method, format!("http://{proxy_address}{path}"))
            .header("host", "fixture.example")
            .header("x-forwarded-proto", "https")
    };
    code(
        proxy(Method::GET, &run.scoped("engine-installs"))
            .bearer_auth("fixture-inventory")
            .send()
            .await
            .unwrap(),
        403,
        "scope_denied",
    )
    .await;
    code(
        proxy(Method::GET, "/api/v1/node")
            .header("x-menagerie-token", &run.credential)
            .send()
            .await
            .unwrap(),
        401,
        "unauthenticated",
    )
    .await;
    let resource = run.scoped("settings");
    code(
        proxy(Method::GET, &resource)
            .bearer_auth("fixture-inventory")
            .send()
            .await
            .unwrap(),
        403,
        "scope_denied",
    )
    .await;
    let remote = proxy(Method::GET, &resource)
        .bearer_auth("fixture-viewer")
        .header("origin", "https://fixture.example")
        .send()
        .await
        .unwrap();
    result(remote, 200).await;
    code(
        proxy(Method::PATCH, &resource)
            .bearer_auth("fixture-viewer")
            .send()
            .await
            .unwrap(),
        403,
        "scope_denied",
    )
    .await;
    assert_eq!(
        proxy(Method::POST, "/api/daemon/shutdown")
            .bearer_auth("fixture-viewer")
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    assert_eq!(
        proxy(Method::GET, "/api/status")
            .bearer_auth("fixture-viewer")
            .send()
            .await
            .unwrap()
            .status(),
        404
    );
    trust.0.store(false, Ordering::SeqCst);
    code(
        proxy(Method::GET, &resource)
            .bearer_auth("fixture-viewer")
            .send()
            .await
            .unwrap(),
        401,
        "unauthenticated",
    )
    .await;
    run.close().await;

    // A synthetic socket assignment tests the LAN router without binding a real LAN device.
    let node_dir = temp.path().join("lan-state");
    let (store, worker) = Store::open(&node_dir, false).unwrap();
    let (stop, _) = watch::channel(false);
    let node = Arc::new(Node::new(store, None, node_dir, None, stop.clone()).unwrap());
    let socket = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = socket.local_addr().unwrap();
    let app = http::router(node, Surface::LegacyLan(addr));
    let mut shutdown = stop.subscribe();
    let task = tokio::spawn(async move {
        axum::serve(
            socket,
            app.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .with_graceful_shutdown(async move {
            let _ = shutdown.wait_for(|s| *s).await;
        })
        .await
    });
    let client = Client::builder().no_proxy().build().unwrap();
    for path in ["/v1/models", "/models", "/api/v1/capabilities"] {
        assert_eq!(
            client
                .get(format!("http://{addr}{path}"))
                .send()
                .await
                .unwrap()
                .status(),
            403
        );
    }
    let state = result(
        client
            .get(format!("http://{addr}/api/status"))
            .send()
            .await
            .unwrap(),
        200,
    )
    .await
    .1;
    assert_eq!(state["state_path"], "");
    let res = client
        .post(format!("http://{addr}/api/daemon/shutdown"))
        .header("x-menagerie-token", state["csrf_token"].as_str().unwrap())
        .send()
        .await
        .unwrap();
    assert_eq!(res.status(), 403);
    stop.send_replace(true);
    task.await.unwrap().unwrap();
    worker.join().unwrap();
}

#[cfg(unix)]
#[tokio::test]
async fn disposable_tls_proxy_does_not_confer_local_authority() {
    let temp = tempfile::tempdir().unwrap();
    let trust = Arc::new(Trust(AtomicBool::new(true)));
    let run = Running::open(&temp.path().join("state"), false, None, None, Some(trust)).await;
    let proxy = run.proxy.unwrap();
    let token = run.credential.clone();
    let result = tokio::task::spawn_blocking(move || {
        use std::{
            io::Write as _,
            process::{Command, Stdio},
        };
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/tls_proxy.py");
        let mut child = Command::new("python3")
            .arg(fixture)
            .arg(proxy.port().to_string())
            .stdin(Stdio::piped())
            .spawn()
            .unwrap();
        writeln!(child.stdin.take().unwrap(), "{token}").unwrap();
        child.wait().unwrap()
    })
    .await
    .unwrap();
    run.close().await;
    assert!(result.success(), "ephemeral TLS proxy fixture failed");
}

#[tokio::test]
async fn losing_http_acknowledgment_does_not_create_a_new_job() {
    let temp = tempfile::tempdir().unwrap();
    let fake = Arc::new(Owner::default());
    let run = Running::open(
        &temp.path().join("state"),
        false,
        None,
        Some(fake.clone()),
        None,
    )
    .await;
    let id = key();
    let body =
        json!({"plan_token":PLAN,"payload_digest":DIGEST,"scope_fingerprint":DIGEST}).to_string();
    let route = run.scoped(&format!("deployments/{TARGET}/start"));
    let mut socket = TcpStream::connect(run.address).await.unwrap();
    let message = format!(
        "POST {route} HTTP/1.1\r\nHost: {}\r\nX-Menagerie-Token: {}\r\n\
        If-Match: \"{}/{TARGET}/1\"\r\nIdempotency-Key: {id}\r\nContent-Type: application/json\r\n\
        Content-Length: {}\r\n\r\n{body}",
        run.address,
        run.credential,
        run.node,
        body.len()
    );
    socket.write_all(message.as_bytes()).await.unwrap();
    // Wait for the daemon to persist the receipt and call the owner with the
    // approved intent. A timeout here identifies whether the daemon accepted,
    // rejected, or stalled—and which part of the admit flow didn't complete.
    let deadline = Duration::from_secs(6);
    let start_at = Instant::now();
    while fake.starts.load(Ordering::SeqCst) == 0 {
        if start_at.elapsed() > deadline {
            panic!(
                "acceptance timeout after {:.1}s — owner.start never called; plan_token + deadline_ms missing",
                deadline.as_secs_f64(),
            );
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    drop(socket); // No part of the acknowledgment was read.
    let (headers, receipt) = result(run.start(&id).send().await.unwrap(), 202).await;
    assert_eq!(headers["idempotency-replayed"], "true");
    let lookup = format!("{}&idempotency_key={id}", run.scoped("operations"));
    let found = result(run.api(Method::GET, &lookup).send().await.unwrap(), 200)
        .await
        .1;
    assert_eq!(found["items"][0]["self"], receipt["self"]);
    assert_eq!(headers["location"], receipt["self"].as_str().unwrap());
    assert_eq!(fake.starts.load(Ordering::SeqCst), 1);
    run.close().await;
}
