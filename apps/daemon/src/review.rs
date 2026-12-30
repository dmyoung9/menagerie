//! Reviewed effects for the narrow Rust node path. Digests are public evidence;
//! a node keeps its independently issued, short-lived token in memory.
use std::{
    fmt::Write,
    time::{Duration, Instant},
};

use serde_json::{Value, json};
use sha2::{Digest, Sha256};

pub(crate) const TTL: Duration = Duration::from_secs(120);

fn hex(bytes: &[u8]) -> String {
    let mut encoded = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        write!(encoded, "{byte:02x}").expect("writing to a String");
    }
    encoded
}

pub(crate) fn random_token() -> Result<String, getrandom::Error> {
    let mut bytes = [0; 32];
    getrandom::fill(&mut bytes)?;
    Ok(hex(&bytes))
}

pub(crate) fn digest(value: &Value) -> Result<String, serde_json::Error> {
    let canonical = serde_json_canonicalizer::to_vec(value)?;
    Ok(format!("sha256:{}", hex(&Sha256::digest(canonical))))
}

#[derive(Debug)]
pub(crate) struct ReviewedEffect {
    approval: Value,
    revisions: Value,
    effects: Value,
    principal: String,
    generation: u64,
    action: String,
    revision: u64,
    deadline: Instant,
}

pub(crate) struct Intent<'a> {
    pub node: &'a str,
    pub deployment: &'a str,
    pub revision: u64,
    pub configuration: &'a Value,
    pub review: &'a Value,
    /// Opaque digest of the node-resolved executable and required companions.
    /// It must come from the target node's evidence provider, not a path,
    /// registry label, supplier name, or version string.
    pub engine_fingerprint: &'a str,
    /// Exact artifact identities, membership, and reviewed work/unload scope.
    /// These are kept explicit so a future transport mapping cannot silently
    /// narrow the payload that the approval covers.
    pub artifacts: &'a Value,
    pub membership: &'a Value,
    pub affected: &'a Value,
    pub unload: &'a Value,
    pub principal: &'a str,
    pub generation: u64,
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Rejection {
    Invalid,
    Expired,
}

impl Intent<'_> {
    fn payload(&self) -> Value {
        json!({
            "node_id": self.node,
            "deployment_id": self.deployment,
            "revision": self.revision.to_string(),
            "review": self.review,
            "configuration": self.configuration,
            "engine_fingerprint": self.engine_fingerprint,
            "artifacts": self.artifacts,
            "membership": self.membership,
            "affected": self.affected,
            "unload": self.unload,
        })
    }

    fn revisions(&self) -> Value {
        json!([{"node_id": self.node, "id": self.deployment, "revision": self.revision.to_string()}])
    }

    fn effects(&self) -> Value {
        json!({
            "affected": self.affected,
            "unload": self.unload,
            "required_permissions": ["deployments:operate"],
            "disk_bytes": 0,
            "downloads": [],
            "interrupt_requests": false,
        })
    }

    fn scope(&self) -> Value {
        json!({
            "node_id": self.node,
            "revisions": self.revisions(),
            "engine_fingerprint": self.engine_fingerprint,
            "artifacts": self.artifacts,
            "membership": self.membership,
            "effects": self.effects()
        })
    }
}

impl ReviewedEffect {
    pub(crate) fn issue(intent: &Intent<'_>, now: Instant) -> super::Result<Self> {
        if !valid_fingerprint(intent.engine_fingerprint)
            || !intent.artifacts.is_array()
            || !intent.membership.is_array()
            || !intent.affected.is_array()
            || !intent.unload.is_array()
        {
            return Err("review requires complete execution and scope evidence".into());
        }
        let token = random_token().map_err(|_| "could not issue a plan token")?;
        Ok(Self {
            approval: json!({
                "plan_token": token,
                "payload_digest": digest(&intent.payload())?,
                "scope_fingerprint": digest(&intent.scope())?,
            }),
            revisions: intent.revisions(),
            effects: intent.effects(),
            principal: intent.principal.to_owned(),
            generation: intent.generation,
            action: intent.review["action"]
                .as_str()
                .ok_or("review action is required")?
                .to_owned(),
            revision: intent.revision,
            deadline: now + TTL,
        })
    }

    pub(crate) fn response(&self, node: &str, expires_at: &str) -> Value {
        let mut plan = self.approval.clone();
        plan["node_id"] = json!(node);
        plan["action"] = json!(self.action);
        plan["revisions"] = self.revisions.clone();
        plan["effects"] = self.effects.clone();
        plan["expires_at"] = json!(expires_at);
        plan["ttl_ms"] = json!(120_000);
        plan["warnings"] = json!([]);
        plan
    }

    pub(crate) fn check(
        &self,
        intent: &Intent<'_>,
        presented: &Value,
        now: Instant,
    ) -> Result<(), Rejection> {
        if &self.approval != presented
            || self.principal != intent.principal
            || self.generation != intent.generation
            || self.revision != intent.revision
            || intent.review["action"] != self.action
        {
            return Err(Rejection::Invalid);
        }
        if now >= self.deadline {
            return Err(Rejection::Expired);
        }
        let payload = digest(&intent.payload()).map_err(|_| Rejection::Invalid)?;
        let scope = digest(&intent.scope()).map_err(|_| Rejection::Invalid)?;
        if self.approval["payload_digest"] != payload || self.approval["scope_fingerprint"] != scope
        {
            return Err(Rejection::Invalid);
        }
        Ok(())
    }
}

fn valid_fingerprint(value: &str) -> bool {
    value.strip_prefix("sha256:").is_some_and(|hex| {
        hex.len() == 64
            && hex
                .bytes()
                .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hashes_rfc8785_output_and_not_transport_whitespace() {
        let input: Value =
            serde_json::from_str(r#"{"\ue000": 1e-6, "😀": 1e-7, "a": [3,2,1]}"#).unwrap();
        let canonical = r#"{"a":[3,2,1],"😀":1e-7,"":0.000001}"#;
        assert_eq!(
            digest(&input).unwrap(),
            format!("sha256:{}", hex(&Sha256::digest(canonical.as_bytes())))
        );
        assert_ne!(
            digest(&input).unwrap(),
            digest(&json!({"a":[1,2,3],"😀":1e-7,"\u{e000}":1e-6})).unwrap()
        );
    }

    #[test]
    fn tokens_are_independent_of_digests_and_expire_monotonically() {
        let config = json!({"name":"fake"});
        let review =
            json!({"action":"start","mode":"apply","unload_ids":[],"confirm_interrupt":false});
        let artifacts = json!(["artifact-a:sha256:33"]);
        let membership = json!(["instance-a"]);
        let affected = json!([{"node_id":"test-a","id":"pool"}]);
        let unload = json!([]);
        let engine_fingerprint =
            "sha256:1111111111111111111111111111111111111111111111111111111111111111";
        let mut intent = Intent {
            node: "test-a",
            deployment: "pool",
            revision: 1,
            configuration: &config,
            review: &review,
            engine_fingerprint,
            artifacts: &artifacts,
            membership: &membership,
            affected: &affected,
            unload: &unload,
            principal: "test-owner",
            generation: 1,
        };
        let now = Instant::now();
        let first = ReviewedEffect::issue(&intent, now).unwrap();
        let second = ReviewedEffect::issue(&intent, now).unwrap();
        assert_ne!(first.approval["plan_token"], second.approval["plan_token"]);
        assert_eq!(
            first.approval["payload_digest"],
            second.approval["payload_digest"]
        );
        assert_eq!(first.check(&intent, &first.approval, now), Ok(()));
        assert_eq!(
            first.check(&intent, &first.approval, now + TTL),
            Err(Rejection::Expired)
        );
        intent.revision += 1;
        assert_eq!(
            first.check(&intent, &first.approval, now),
            Err(Rejection::Invalid)
        );
        intent.revision -= 1;
        intent.principal = "other";
        assert_eq!(
            first.check(&intent, &first.approval, now),
            Err(Rejection::Invalid)
        );
    }

    #[test]
    fn same_path_build_replacement_invalidates_review_before_effects() {
        let config = json!({"engine_build_id":"b1","path":"unchanged"});
        let review =
            json!({"action":"start","mode":"apply","unload_ids":["u1"],"confirm_interrupt":false});
        let artifacts = json!(["weights:sha256:33"]);
        let membership = json!(["instance-a"]);
        let affected = json!([{"node_id":"n1","id":"pool"},{"node_id":"n1","id":"u1"}]);
        let unload = json!([{"node_id":"n1","id":"u1"}]);
        let engine_fingerprint = format!("sha256:{}", "11".repeat(32));
        let intent = Intent {
            node: "n1",
            deployment: "pool",
            revision: 7,
            configuration: &config,
            review: &review,
            engine_fingerprint: &engine_fingerprint,
            artifacts: &artifacts,
            membership: &membership,
            affected: &affected,
            unload: &unload,
            principal: "owner",
            generation: 2,
        };
        let now = Instant::now();
        let plan = ReviewedEffect::issue(&intent, now).unwrap();
        assert_eq!(plan.check(&intent, &plan.approval, now), Ok(()));

        let changed = |engine_fingerprint: &str,
                       artifacts: &Value,
                       membership: &Value,
                       affected: &Value,
                       unload: &Value| {
            let current = Intent {
                node: intent.node,
                deployment: intent.deployment,
                revision: intent.revision,
                configuration: intent.configuration,
                review: intent.review,
                engine_fingerprint,
                artifacts,
                membership,
                affected,
                unload,
                principal: intent.principal,
                generation: intent.generation,
            };
            plan.check(&current, &plan.approval, now)
        };

        // The path and registry build ID did not change; the bytes did.
        assert_eq!(
            changed(
                &format!("sha256:{}", "22".repeat(32)),
                &artifacts,
                &membership,
                &affected,
                &unload
            ),
            Err(Rejection::Invalid)
        );
        assert_eq!(
            changed(
                &engine_fingerprint,
                &json!(["weights:sha256:44"]),
                &membership,
                &affected,
                &unload
            ),
            Err(Rejection::Invalid)
        );
        assert_eq!(
            changed(
                &engine_fingerprint,
                &artifacts,
                &json!(["instance-a", "instance-b"]),
                &affected,
                &unload
            ),
            Err(Rejection::Invalid)
        );
        assert_eq!(
            changed(
                &engine_fingerprint,
                &artifacts,
                &membership,
                &json!([{"node_id":"n1","id":"pool"}]),
                &unload
            ),
            Err(Rejection::Invalid)
        );
        assert_eq!(
            changed(
                &engine_fingerprint,
                &artifacts,
                &membership,
                &affected,
                &json!([])
            ),
            Err(Rejection::Invalid)
        );
    }

    #[test]
    fn missing_or_malformed_execution_evidence_cannot_issue_a_review() {
        let config = json!({"name":"fake"});
        let review =
            json!({"action":"start","mode":"apply","unload_ids":[],"confirm_interrupt":false});
        let artifacts = json!([]);
        let membership = json!([]);
        let affected = json!([]);
        let unload = json!([]);
        let mut intent = Intent {
            node: "n1",
            deployment: "pool",
            revision: 1,
            configuration: &config,
            review: &review,
            engine_fingerprint: "",
            artifacts: &artifacts,
            membership: &membership,
            affected: &affected,
            unload: &unload,
            principal: "owner",
            generation: 1,
        };
        assert!(ReviewedEffect::issue(&intent, Instant::now()).is_err());
        intent.engine_fingerprint = "sha256:1111";
        assert!(ReviewedEffect::issue(&intent, Instant::now()).is_err());
        let fingerprint = format!("sha256:{}", "11".repeat(32));
        intent.engine_fingerprint = &fingerprint;
        assert!(ReviewedEffect::issue(&intent, Instant::now()).is_ok());
    }
}
