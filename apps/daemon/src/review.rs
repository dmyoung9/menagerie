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
        })
    }

    fn revisions(&self) -> Value {
        json!([{"node_id": self.node, "id": self.deployment, "revision": self.revision.to_string()}])
    }

    fn effects(&self) -> Value {
        let affected = json!([{"node_id": self.node, "id": self.deployment}]);
        json!({
            "affected": affected,
            "unload": if self.review["action"] == "stop" { affected } else { json!([]) },
            "required_permissions": ["deployments:operate"],
            "disk_bytes": 0,
            "downloads": [],
            "interrupt_requests": false,
        })
    }

    fn scope(&self) -> Value {
        json!({"node_id": self.node, "revisions": self.revisions(), "effects": self.effects()})
    }
}

impl ReviewedEffect {
    pub(crate) fn issue(intent: &Intent<'_>, now: Instant) -> super::Result<Self> {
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
        let mut intent = Intent {
            node: "test-a",
            deployment: "pool",
            revision: 1,
            configuration: &config,
            review: &review,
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
}
