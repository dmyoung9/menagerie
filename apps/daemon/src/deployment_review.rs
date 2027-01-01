//! Compute review bindings from node-resolved facts, not client estimates.

use std::{
    collections::{BTreeMap, BTreeSet},
    time::{Duration, Instant},
};

use menagerie_core::engine_evidence::{EngineEvidenceV1, Sha256Digest, VerificationScope};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};

use crate::{
    deployment::Deployment,
    operations::{ApprovedIntent, Authority, Kind},
    service::{Approval, ReviewFailure, ReviewPlan, ReviewRequest, now_ms, stamp},
};

const TTL: Duration = Duration::from_secs(120);

#[derive(Clone, Debug)]
pub struct ArtifactFact {
    pub revision: u64,
    pub bytes: Sha256Digest,
}

#[derive(Clone, Debug)]
pub struct WorkloadFact {
    pub revision: u64,
    /// Identity of the running allocation, not a reusable port or process ID.
    pub allocation: String,
    pub busy: bool,
    pub protected: bool,
}

#[derive(Clone, Debug)]
pub enum MechanismRequirement {
    Advertised(String),
    Verified(String, VerificationScope),
}

/// The lifecycle owner resolves these facts while holding its admission lock.
/// Candidate unloads come from measured safeguards and policy, never estimates
/// or client-provided workload IDs.
pub struct Facts {
    pub installed_build: String,
    pub engine: EngineEvidenceV1,
    pub artifacts: BTreeMap<String, ArtifactFact>,
    pub device: VerificationScope,
    pub affected: BTreeMap<String, WorkloadFact>,
    pub unload: BTreeSet<String>,
    pub requirements: Vec<MechanismRequirement>,
}

#[derive(Clone)]
pub struct ReviewedDeployment {
    plan: ReviewPlan,
    intent: ApprovedIntent,
    request: ReviewRequest,
    deadline: Instant,
    expires_at_ms: u64,
}

impl ReviewedDeployment {
    pub fn issue(
        saved: &Deployment,
        authority: &Authority,
        request: &ReviewRequest,
        facts: &Facts,
        now: Instant,
    ) -> Result<Self, ReviewFailure> {
        let (payload, revisions, effects, binding) = plan(saved, request, facts)?;
        let mut random = [0u8; 32];
        getrandom::fill(&mut random).map_err(|_| ReviewFailure::Invalid)?;
        let approval = Approval {
            plan_token: Sha256Digest(random).to_hex(),
            payload_digest: digest(&payload)?,
            scope_fingerprint: digest(&json!({
                "node_id": facts.engine.node_id, "revisions": revisions, "effects": effects
            }))?,
        };
        let intent = ApprovedIntent {
            node_id: facts.engine.node_id.clone(),
            deployment_id: saved.id.clone(),
            revision: saved.revision,
            principal: authority.principal.clone(),
            generation: authority.grant_generation,
            action: request.action.clone(),
            review: json!({"request":request,"binding":binding}),
        };
        let expires_at_ms = now_ms() + 120_000;
        Ok(Self {
            plan: ReviewPlan {
                approval,
                node_id: facts.engine.node_id.clone(),
                action: request.action.clone(),
                reviewed_revision: saved.revision,
                revisions,
                effects,
                expires_at: stamp(expires_at_ms),
                ttl_ms: 120_000,
                warnings: Vec::new(),
            },
            intent,
            request: request.clone(),
            deadline: now + TTL,
            expires_at_ms,
        })
    }

    pub fn response(&self) -> &ReviewPlan {
        &self.plan
    }

    pub fn request(&self) -> &ReviewRequest {
        &self.request
    }

    pub fn expires_at_ms(&self) -> u64 {
        self.expires_at_ms
    }

    pub fn approve(
        &self,
        saved: &Deployment,
        authority: &Authority,
        kind: Kind,
        approval: &Approval,
        facts: &Facts,
        now: Instant,
    ) -> Result<ApprovedIntent, ReviewFailure> {
        if now >= self.deadline {
            return Err(ReviewFailure::Expired);
        }
        if self.intent.principal != authority.principal
            || self.intent.generation != authority.grant_generation
        {
            return Err(ReviewFailure::Denied);
        }
        if self.plan.approval != *approval
            || !matches!(
                (self.intent.action.as_str(), kind),
                ("apply", Kind::Apply) | ("start", Kind::Start) | ("stop", Kind::Stop)
            )
        {
            return Err(ReviewFailure::Invalid);
        }
        revalidate(&self.intent, saved, facts)?;
        Ok(self.intent.clone())
    }
}

/// Call with a fresh snapshot and the same lifecycle lock that covers the
/// effect. The durable intent contains no approval token or temporary paths.
pub fn revalidate(
    intent: &ApprovedIntent,
    saved: &Deployment,
    facts: &Facts,
) -> Result<(), ReviewFailure> {
    if intent.revision != saved.revision {
        return Err(ReviewFailure::Stale(saved.revision));
    }
    if intent.node_id != facts.engine.node_id || saved.id != intent.deployment_id {
        return Err(ReviewFailure::Changed);
    }
    let request: ReviewRequest = serde_json::from_value(intent.review["request"].clone())
        .map_err(|_| ReviewFailure::Invalid)?;
    if intent.action != request.action {
        return Err(ReviewFailure::Invalid);
    }
    let (_, _, _, binding) = plan(saved, &request, facts).map_err(|_| ReviewFailure::Changed)?;
    if intent.review["binding"] != binding {
        return Err(ReviewFailure::Changed);
    }
    Ok(())
}

fn plan(
    saved: &Deployment,
    request: &ReviewRequest,
    facts: &Facts,
) -> Result<(Value, Value, Value, String), ReviewFailure> {
    let config = match request.action.as_str() {
        "apply" => saved.desired.as_ref().ok_or(ReviewFailure::Invalid)?,
        "start" | "stop" => &saved.configuration,
        _ => return Err(ReviewFailure::Invalid),
    };
    if !matches!(request.mode.as_str(), "apply" | "reload" | "idle" | "now")
        || (request.mode == "now") != request.confirm_interrupt
        || config.engine_build_id != facts.installed_build
        || facts.engine.engine_build_id != facts.engine.manifest.build_id()
        || facts.device.executable_sha256 != facts.engine.manifest.executable_sha256
        || facts.device.companion_sha256 != facts.engine.manifest.companion_sha256
    {
        return Err(ReviewFailure::Invalid);
    }
    let node = &facts.engine.node_id;
    let artifact_ids: BTreeSet<_> = config
        .instances
        .iter()
        .flat_map(|instance| instance.artifact_ids.iter().map(String::as_str))
        .collect();
    if !artifact_ids
        .iter()
        .copied()
        .eq(facts.artifacts.keys().map(String::as_str))
    {
        return Err(ReviewFailure::Invalid);
    }
    let mut mechanisms = BTreeMap::new();
    for requirement in &facts.requirements {
        let (name, scope) = match requirement {
            MechanismRequirement::Advertised(name) if facts.engine.is_advertised(name) => {
                (name, Value::Null)
            }
            MechanismRequirement::Verified(name, scope)
                if scope == &facts.device && facts.engine.is_verified_for(name, scope) =>
            {
                (name, device(scope))
            }
            _ => return Err(ReviewFailure::Invalid),
        };
        if mechanisms.insert(name, scope).is_some() {
            return Err(ReviewFailure::Invalid);
        }
    }
    let consent: BTreeSet<_> = request
        .unload_ids
        .iter()
        .filter(|reference| &reference.node_id == node)
        .map(|reference| &reference.id)
        .collect();
    if consent.len() != request.unload_ids.len()
        || !consent.into_iter().eq(facts.unload.iter())
        || facts.unload.iter().any(|id| {
            facts.affected.get(id).is_none_or(|workload| {
                workload.protected || (workload.busy && !request.confirm_interrupt)
            })
        })
    {
        return Err(ReviewFailure::Invalid);
    }
    let mut revisions = BTreeMap::from([(saved.id.as_str(), saved.revision)]);
    for (id, revision) in facts
        .artifacts
        .iter()
        .map(|(id, fact)| (id, fact.revision))
        .chain(facts.affected.iter().map(|(id, fact)| (id, fact.revision)))
    {
        if revision == 0
            || revisions
                .insert(id, revision)
                .is_some_and(|prior| prior != revision)
        {
            return Err(ReviewFailure::Invalid);
        }
    }
    let affected: BTreeSet<_> = facts
        .affected
        .keys()
        .chain(std::iter::once(&saved.id))
        .collect();
    if revisions.len() > 100 || affected.len() > 100 {
        return Err(ReviewFailure::Invalid);
    }
    let object = |id: &String| json!({"node_id":node,"id":id});
    let revisions: Vec<_> = revisions
        .into_iter()
        .map(|(id, revision)| json!({"node_id":node,"id":id,"revision":revision.to_string()}))
        .collect();
    let payload = json!({
        "node_id":node, "deployment_id":saved.id, "revision":saved.revision.to_string(),
        "review":request, "configuration":config
    });
    let permissions = if request.action == "apply" {
        json!(["deployments:operate", "deployments:write"])
    } else {
        json!(["deployments:operate"])
    };
    let effects = json!({
        "affected":affected.into_iter().map(object).collect::<Vec<_>>(),
        "unload":facts.unload.iter().map(object).collect::<Vec<_>>(),
        "required_permissions":permissions,"downloads":[],"disk_bytes":0,
        "interrupt_requests":request.confirm_interrupt
    });
    let binding = digest(&json!({
        "payload":payload,"revisions":revisions,"effects":effects,
        "enrollment":facts.engine.enrollment_generation.to_string(),
        "engine":facts.engine.engine_build_id,"device":device(&facts.device),"mechanisms":mechanisms,
        "artifacts":facts.artifacts.iter().map(|(id, fact)| (id, fact.bytes.to_hex())).collect::<BTreeMap<_,_>>(),
        "workloads":facts.affected.iter().map(|(id, fact)| (id, json!({
            "allocation":fact.allocation,"busy":fact.busy,"protected":fact.protected
        }))).collect::<BTreeMap<_,_>>()
    }))?;
    Ok((payload, json!(revisions), effects, binding))
}

fn device(scope: &VerificationScope) -> Value {
    json!({
        "device":scope.device_id, "driver":scope.driver_id,
        "runtime":scope.runtime_id, "workload":scope.workload
    })
}

fn digest(value: &Value) -> Result<String, ReviewFailure> {
    let bytes = serde_json_canonicalizer::to_vec(value).map_err(|_| ReviewFailure::Invalid)?;
    Ok(format!(
        "sha256:{}",
        Sha256Digest(Sha256::digest(bytes).into()).to_hex()
    ))
}
