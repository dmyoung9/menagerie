use menagerie_daemon::{
    deployment::{Change, Configuration, Deployment, Rejection},
    registry::Registry,
};
use serde_json::json;

fn configuration(instance: &str, alias: &str) -> Configuration {
    serde_json::from_value(json!({
        "name": "Fixture deployment",
        "engine_build_id": "fixture-build",
        "instances": [{
            "instance_id": instance,
            "variant_id": "fixture-variant",
            "artifact_ids": ["shared-weights"],
            "alias": alias,
            "options": {"context": 0, "speculative": false}
        }],
        "policy": {"enabled": true, "max_loaded": 1, "allow_idle_unload": false}
    }))
    .unwrap()
}

fn saved(change: Change) -> Deployment {
    change.expect("saved deployment")
}

#[test]
fn shared_weights_do_not_share_ownership_and_proposals_survive_restart() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("state");
    let mut registry = Registry::create(&path).unwrap();
    let original = configuration("instance-a", "alias-a");
    let a = saved(registry.create_deployment(original.clone()).unwrap());
    let b = saved(
        registry
            .create_deployment(configuration("instance-b", "alias-b"))
            .unwrap(),
    );
    assert_ne!(a.id, b.id);
    assert_eq!(
        registry
            .create_deployment(configuration("instance-a", "other"))
            .unwrap(),
        Err(Rejection::OwnershipConflict)
    );
    let mut desired = configuration("instance-a", "pending-alias");
    desired.instances[0].options.remove("context");
    let pending = saved(
        registry
            .propose_deployment(&a.id, 1, desired.clone(), false)
            .unwrap(),
    );
    assert_eq!(pending.revision, 2);
    assert_eq!(pending.applied_revision, 1);
    assert_eq!(pending.configuration, original);
    assert_eq!(pending.desired, Some(desired));
    drop(registry);

    let mut registry = Registry::resume(&path).unwrap();
    assert_eq!(registry.deployment(&a.id).unwrap(), Some(pending.clone()));
    assert_eq!(registry.deployment(&b.id).unwrap(), Some(b));
    for alias in ["alias-a", "pending-alias"] {
        assert_eq!(
            registry
                .create_deployment(configuration("instance-c", alias))
                .unwrap(),
            Err(Rejection::OwnershipConflict)
        );
    }
    assert_eq!(
        registry.discard_deployment(&a.id, 1).unwrap(),
        Err(Rejection::Stale(2))
    );
    let discarded = saved(registry.discard_deployment(&a.id, 2).unwrap());
    assert_eq!(discarded.revision, 3);
    assert_eq!(discarded.configuration, original);
    assert_eq!(discarded.desired, None);
    assert_eq!(
        registry.deployment_revision(&a.id, 2).unwrap(),
        Some(pending)
    );
    saved(
        registry
            .create_deployment(configuration("instance-c", "pending-alias"))
            .unwrap(),
    );
}

#[test]
fn membership_changes_require_unloaded_pool_and_reserve_new_instances() {
    let temp = tempfile::tempdir().unwrap();
    let mut registry = Registry::create(&temp.path().join("state")).unwrap();
    let initial = configuration("instance-a", "alias-a");
    let a = saved(registry.create_deployment(initial.clone()).unwrap());
    let mut pool = initial;
    pool.instances
        .extend(configuration("instance-b", "alias-b").instances);
    assert_eq!(
        registry
            .propose_deployment(&a.id, 1, pool.clone(), false)
            .unwrap(),
        Err(Rejection::UnloadRequired)
    );
    assert_eq!(registry.deployment(&a.id).unwrap(), Some(a.clone()));
    let pending = saved(
        registry
            .propose_deployment(&a.id, 1, pool.clone(), true)
            .unwrap(),
    );
    assert_eq!(pending.desired, Some(pool));
    assert_eq!(
        registry
            .create_deployment(configuration("instance-b", "other"))
            .unwrap(),
        Err(Rejection::OwnershipConflict)
    );
    saved(registry.discard_deployment(&a.id, 2).unwrap());
    saved(
        registry
            .create_deployment(configuration("instance-b", "other"))
            .unwrap(),
    );
}

#[test]
fn existing_rust_state_gains_deployment_tables_without_replacing_identity() {
    let temp = tempfile::tempdir().unwrap();
    let path = temp.path().join("state");
    let registry = Registry::create(&path).unwrap();
    let node = registry.node_id().to_owned();
    drop(registry);
    let db = rusqlite::Connection::open(path.join("registry-rust.sqlite3")).unwrap();
    db.execute_batch(
        "DROP TABLE deployment_claims;
         DROP TABLE deployment_history;
         DROP TABLE deployment_heads;",
    )
    .unwrap();
    drop(db);
    let mut registry = Registry::resume(&path).unwrap();
    assert_eq!(registry.node_id(), node);
    let snapshot = saved(
        registry
            .create_deployment(configuration("instance-a", "alias-a"))
            .unwrap(),
    );
    assert_eq!(registry.deployment(&snapshot.id).unwrap(), Some(snapshot));
}
