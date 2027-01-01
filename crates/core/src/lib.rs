//! Transport-independent bootstrap state. No host or persistence dependencies.

pub mod cache;
pub mod engine_catalog;
pub mod engine_evidence;
pub mod hardware;
pub mod runtime_protocol;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Readiness {
    pub storage_available: bool,
}

impl Readiness {
    pub fn is_ready(self) -> bool {
        self.storage_available
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn readiness_requires_available_storage() {
        assert!(
            Readiness {
                storage_available: true
            }
            .is_ready()
        );
        assert!(
            !Readiness {
                storage_available: false
            }
            .is_ready()
        );
    }
}
