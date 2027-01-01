//! Node-local SQLite adapter. This layout is separate from both the 3.x registry and the demo.

use std::{
    collections::BTreeSet,
    fs::{self, File},
    path::Path,
    time::Duration,
};

use rusqlite::{Connection, OpenFlags, OptionalExtension, Row, Transaction, params};
use serde::{Deserialize, Serialize};

use crate::deployment::{Change, Configuration, Deployment, Rejection};
use crate::engine_manager::InstallJob;
use crate::operations::{
    Admission, ApprovedIntent, Authority, CommandKey, Job, Kind, Observation, OperationRepository,
    Receipt, Recorded, State, Submission,
};
use crate::settings::{LegacySettings, SafeSettings, Settings, Values};

type Result<T> = std::result::Result<T, Box<dyn std::error::Error + Send + Sync>>;

const OWNER: &str = "registry.owner";
const LAYOUT: &str = "menagerie-rust-registry-v2\n";
const DATABASE: &str = "registry-rust.sqlite3";
const APPLICATION_ID: i32 = 0x4d47_5234;
const VERSION: i32 = 2;
const KEY_WINDOW_MS: u64 = 5 * 60 * 1000;
const REPLAY_MS: u64 = 24 * 60 * 60 * 1000;

const SCHEMA: &str = "
    CREATE TABLE node (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), id TEXT NOT NULL,
        cursor_key BLOB NOT NULL CHECK(length(cursor_key)=32)
    ) STRICT;
    CREATE TABLE operations (
        operation TEXT PRIMARY KEY, job TEXT UNIQUE NOT NULL,
        kind TEXT NOT NULL, state TEXT NOT NULL,
        accepted_ms INTEGER NOT NULL, deadline_ms INTEGER,
        completed_bytes INTEGER NOT NULL DEFAULT 0, total_bytes INTEGER, target TEXT NOT NULL,
        approved_intent TEXT DEFAULT NULL
    ) STRICT;
    CREATE TABLE receipts (
        principal TEXT NOT NULL, grant_generation INTEGER NOT NULL, key TEXT NOT NULL,
        binding BLOB NOT NULL CHECK(length(binding)=32),
        accepted_ms INTEGER NOT NULL, outcome TEXT NOT NULL,
        operation TEXT REFERENCES operations(operation),
        PRIMARY KEY(principal, grant_generation, key)
    ) STRICT;
    CREATE TABLE settings (
        revision INTEGER PRIMARY KEY CHECK(revision>0), values_json TEXT NOT NULL
    ) STRICT;
    CREATE TABLE consumed_plans (binding BLOB PRIMARY KEY CHECK(length(binding)=32)) STRICT;
    CREATE TABLE operation_events (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        operation TEXT NOT NULL REFERENCES operations(operation),
        state TEXT NOT NULL, at_ms INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX operation_events_time ON operation_events(at_ms);
";
const JOB_FIELDS: &str = "operation,job,kind,accepted_ms,state,deadline_ms,completed_bytes,total_bytes,target,approved_intent";
// Additive tables in the Rust layout. Older registries have no deployment
// records to migrate; install these tables only after validating their layout.
const DEPLOYMENT_SCHEMA: &str = "
    CREATE TABLE IF NOT EXISTS deployment_heads (
        id TEXT PRIMARY KEY, revision INTEGER NOT NULL CHECK(revision>0)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS deployment_history (
        id TEXT NOT NULL REFERENCES deployment_heads(id),
        revision INTEGER NOT NULL CHECK(revision>0), snapshot TEXT NOT NULL,
        PRIMARY KEY(id, revision)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS deployment_claims (
        kind TEXT NOT NULL CHECK(kind IN ('instance','alias')), value TEXT NOT NULL,
        id TEXT NOT NULL REFERENCES deployment_heads(id), PRIMARY KEY(kind,value)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS deployment_claims_owner ON deployment_claims(id);
";
const MAX_BYTES: u64 = 9_007_199_254_740_991;
pub const EVENT_AGE_MS: u64 = 600_000;

#[allow(clippy::large_enum_variant)]
#[derive(Clone, Debug, Deserialize, Serialize)]
pub enum Outcome {
    Accepted(Receipt),
    Settings(Settings),
    Stale(u64),
    Cancellation { job: Job, signal: bool },
    Missing,
    Denied,
    PlanInvalid,
    PlanExpired,
    DeploymentSaved { snapshot: Deployment, created: bool },
    DeploymentRejected(Rejection),
    EngineRemovalPending(String),
    EngineRemoved,
    EngineInUse,
    EngineSelection(serde_json::Value),
    EngineCancellation(crate::engine_manager::InstallJob),
    EngineChanged,
    EngineCommitWon,
}

#[allow(clippy::large_enum_variant)]
pub enum Ledger {
    Fresh,
    Replay(Outcome, String),
    Conflict,
    Expired,
    Future,
}

#[derive(Debug)]
pub struct OperationEvent {
    pub seq: u64,
    pub operation: String,
    pub state: State,
    pub at_ms: u64,
    pub target: String,
}

pub struct Registry {
    // Struct fields drop in order. Close SQLite before releasing ownership.
    db: Connection,
    _owner: OwnerLock,
    node_id: String,
    cursor_key: [u8; 32],
}

struct OwnerLock(File);

impl OwnerLock {
    fn acquire(file: File) -> Result<Self> {
        file.try_lock()?;
        Ok(Self(file))
    }
}

impl Drop for OwnerLock {
    fn drop(&mut self) {
        // Closing just our descriptor can leave the Unix lock alive in a
        // concurrently forked process until it execs. Release it explicitly.
        let _ = self.0.unlock();
    }
}

impl Registry {
    /// Create new Rust state only; never initialize an existing directory.
    pub fn create(path: &Path) -> Result<Self> {
        #[allow(unused_mut)]
        let mut dir = fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut dir, 0o700);
        dir.create(path)?;
        let mut owner = OwnerLock::acquire(
            File::options()
                .read(true)
                .write(true)
                .create_new(true)
                .open(path.join(OWNER))?,
        )?;
        use std::io::Write as _;
        owner.0.write_all(LAYOUT.as_bytes())?;
        owner.0.sync_all()?;
        let mut db = Connection::open(path.join(DATABASE))?;
        db.pragma_update(None, "synchronous", "FULL")?;
        let node_id = opaque_id("node")?;
        let mut cursor_key = [0u8; 32];
        getrandom::fill(&mut cursor_key).map_err(|_| "registry cursor key unavailable")?;
        let tx = db.transaction()?;
        tx.pragma_update(None, "application_id", APPLICATION_ID)?;
        tx.pragma_update(None, "user_version", VERSION)?;
        tx.execute_batch(SCHEMA)?;
        tx.execute_batch(DEPLOYMENT_SCHEMA)?;
        tx.execute(
            "INSERT INTO node VALUES(1, ?1, ?2)",
            params![node_id, &cursor_key[..]],
        )?;
        tx.execute(
            "INSERT INTO settings VALUES(1,?1)",
            [serde_json::to_string(&Values::default())?],
        )?;
        tx.commit()?;
        configure(&db)?;
        Ok(Self {
            db,
            _owner: owner,
            node_id,
            cursor_key,
        })
    }

    /// Resume only state created by this layout and refuse a concurrent daemon.
    pub fn resume(path: &Path) -> Result<Self> {
        let marker = path.join(OWNER);
        let database = path.join(DATABASE);
        let directory = fs::symlink_metadata(path)?;
        if !directory.is_dir()
            || !fs::symlink_metadata(&marker)?.is_file()
            || !fs::symlink_metadata(&database)?.is_file()
        {
            return Err("not a Rust registry directory".into());
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            if directory.permissions().mode() & 0o077 != 0 {
                return Err("Rust state directory must be owner-private".into());
            }
        }
        for sidecar in ["registry-rust.sqlite3-wal", "registry-rust.sqlite3-shm"] {
            match fs::symlink_metadata(path.join(sidecar)) {
                Ok(metadata) if metadata.is_file() => {}
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
                _ => return Err("invalid Rust registry sidecar".into()),
            }
        }
        let mut owner = OwnerLock::acquire(File::options().read(true).write(true).open(marker)?)?;
        use std::io::Read as _;
        let mut layout = Vec::new();
        (&mut owner.0)
            .take((LAYOUT.len() + 1) as u64)
            .read_to_end(&mut layout)?;
        if layout != LAYOUT.as_bytes() {
            return Err("unsupported Rust registry marker".into());
        }
        // The version is committed to the main file before WAL is enabled.
        // Check the SQLite header before even read-only SQLite can create sidecars.
        let mut main_header = [0u8; 100];
        File::open(&database)?.read_exact(&mut main_header)?;
        if &main_header[..16] != b"SQLite format 3\0"
            || main_header[60..64] != VERSION.to_be_bytes()
            || main_header[68..72] != APPLICATION_ID.to_be_bytes()
        {
            return Err("unsupported Rust registry layout".into());
        }
        let db = Connection::open_with_flags(&database, OpenFlags::SQLITE_OPEN_READ_ONLY)?;
        let application: i32 = db.pragma_query_value(None, "application_id", |row| row.get(0))?;
        let version: i32 = db.pragma_query_value(None, "user_version", |row| row.get(0))?;
        if (application, version) != (APPLICATION_ID, VERSION) {
            return Err("unsupported Rust registry layout".into());
        }
        let node_id = read_identity(&db)?;
        let cursor_key =
            db.query_row("SELECT cursor_key FROM node WHERE singleton=1", [], |row| {
                row.get(0)
            })?;
        db.close().map_err(|(_, error)| error)?;
        let mut db = Connection::open_with_flags(database, OpenFlags::SQLITE_OPEN_READ_WRITE)?;
        configure(&db)?;
        let tx = db.transaction()?;
        tx.execute_batch(DEPLOYMENT_SCHEMA)?;
        tx.commit()?;
        Ok(Self {
            db,
            _owner: owner,
            node_id,
            cursor_key,
        })
    }

    pub fn node_id(&self) -> &str {
        &self.node_id
    }

    pub(crate) fn cursor_key(&self) -> [u8; 32] {
        self.cursor_key
    }

    pub fn ready(&self) -> bool {
        read_identity(&self.db).is_ok_and(|id| id == self.node_id)
    }

    pub fn settings(&self) -> Result<Settings> {
        settings(&self.db)
    }

    pub fn deployment(&self, id: &str) -> Result<Option<Deployment>> {
        deployment_head(&self.db, id)
    }

    pub fn list_deployments(
        &self,
        after: &str,
        artifact: Option<&str>,
        limit: usize,
    ) -> Result<Vec<Deployment>> {
        let mut query = self.db.prepare_cached(
            "SELECT s.snapshot FROM deployment_heads h JOIN deployment_history s
               ON h.id=s.id AND h.revision=s.revision
             WHERE h.id>?1 AND (?2 IS NULL OR EXISTS (
               SELECT 1 FROM json_each(s.snapshot,'$.configuration.instances') member,
                             json_each(member.value,'$.artifact_ids') artifact
               WHERE artifact.value=?2
             )) ORDER BY h.id LIMIT ?3",
        )?;
        let rows = query.query_map(params![after, artifact, i64::try_from(limit)?], |row| {
            row.get::<_, String>(0)
        })?;
        rows.map(|row| Ok(serde_json::from_str(&row?)?)).collect()
    }

    pub fn write_deployment(
        &mut self,
        key: &CommandKey,
        write: crate::deployment::Write,
    ) -> Result<(Ledger, Option<Outcome>)> {
        use crate::deployment::Write;
        self.mutate(key, |tx| {
            let created = matches!(write, Write::Create(_));
            let result = match write {
                Write::Create(config) => create_deployment(tx, config)?,
                Write::Propose {
                    id,
                    revision,
                    desired,
                    unloaded,
                } => edit_deployment(tx, &id, revision, |record| {
                    propose(record, desired, unloaded)
                })?,
                Write::Discard { id, revision } => edit_deployment(tx, &id, revision, discard)?,
            };
            Ok((
                match result {
                    Ok(snapshot) => Outcome::DeploymentSaved { snapshot, created },
                    Err(Rejection::Stale(revision)) => Outcome::Stale(revision),
                    Err(Rejection::Missing) => Outcome::Missing,
                    Err(reason) => Outcome::DeploymentRejected(reason),
                },
                None,
            ))
        })
    }

    pub fn deployment_revision(&self, id: &str, revision: u64) -> Result<Option<Deployment>> {
        let snapshot: Option<String> = self
            .db
            .query_row(
                "SELECT snapshot FROM deployment_history WHERE id=?1 AND revision=?2",
                params![id, i64::try_from(revision)?],
                |row| row.get(0),
            )
            .optional()?;
        Ok(snapshot.as_deref().map(serde_json::from_str).transpose()?)
    }

    /// Only the deployment service may call this after it validates installed content.
    pub fn create_deployment(&mut self, configuration: Configuration) -> Result<Change> {
        let tx = self.db.transaction()?;
        let result = create_deployment(&tx, configuration)?;
        tx.commit()?;
        Ok(result)
    }

    /// Stage a complete proposal without changing the applied snapshot. The
    /// caller confirms the unit is unloaded while holding the lifecycle lock.
    pub fn propose_deployment(
        &mut self,
        id: &str,
        expected: u64,
        desired: Configuration,
        unloaded: bool,
    ) -> Result<Change> {
        let tx = self.db.transaction()?;
        let result = change_deployment(&tx, id, expected, |record| {
            propose(record, desired, unloaded)
        })?;
        tx.commit()?;
        Ok(result)
    }

    pub fn discard_deployment(&mut self, id: &str, expected: u64) -> Result<Change> {
        let tx = self.db.transaction()?;
        let result = change_deployment(&tx, id, expected, discard)?;
        tx.commit()?;
        Ok(result)
    }

    pub fn replace_legacy(
        &mut self,
        expected: Option<u64>,
        legacy: LegacySettings,
    ) -> Result<Outcome> {
        let tx = self.db.transaction()?;
        let mut current = settings(&tx)?;
        if expected.is_some_and(|r| current.revision != r) {
            return Ok(Outcome::Stale(current.revision));
        }
        current.values.legacy = legacy;
        save_settings(&tx, &mut current)?;
        tx.commit()?;
        Ok(Outcome::Settings(current))
    }

    pub fn replace_safe(
        &mut self,
        key: &CommandKey,
        expected: u64,
        values: SafeSettings,
    ) -> Result<(Ledger, Option<Outcome>)> {
        self.mutate(key, |tx| {
            let mut current = settings(tx)?;
            if current.revision != expected {
                return Ok((Outcome::Stale(current.revision), None));
            }
            current.values.replace_safe(values);
            save_settings(tx, &mut current)?;
            Ok((Outcome::Settings(current), None))
        })
    }

    pub fn cancel(&mut self, key: &CommandKey, id: &str) -> Result<(Ledger, Option<Outcome>)> {
        let node = self.node_id.clone();
        self.mutate(key, |tx| {
            let Some(mut job) = lookup(tx, &node, "operation", id)? else {
                return Ok((Outcome::Missing, None));
            };
            if job.receipt.kind == Kind::EngineInstall {
                return Ok((Outcome::EngineCommitWon, None));
            }
            let signal = matches!(job.state, State::Queued | State::Running);
            if signal {
                job.state = State::Stopping;
                tx.execute(
                    "UPDATE operations SET state='stopping' WHERE operation=?1",
                    [id],
                )?;
                event(tx, id, State::Stopping, key.now_ms)?;
            }
            Ok((Outcome::Cancellation { job, signal }, Some(id.to_owned())))
        })
    }

    pub fn bind(&mut self, key: &CommandKey, result: Outcome) -> Result<(Ledger, Option<Outcome>)> {
        self.mutate(key, |_| Ok((result, None)))
    }

    pub fn ledger(&self, key: &CommandKey) -> Result<Ledger> {
        ledger(&self.db, key)
    }

    pub(crate) fn admit_engine_install(
        &mut self,
        key: &CommandKey,
        recipe: &str,
    ) -> Result<(Ledger, Option<Outcome>)> {
        let node_id = self.node_id.clone();
        self.mutate(key, |tx| {
            let receipt = Receipt {
                node_id,
                operation_id: opaque_id("op")?,
                job_id: opaque_id("engine-install")?,
                kind: Kind::EngineInstall,
                accepted_ms: key.now_ms,
            };
            tx.execute(
                "INSERT INTO operations(operation,job,kind,state,accepted_ms,target)
                 VALUES (?1,?2,?3,'queued',?4,?5)",
                params![
                    receipt.operation_id,
                    receipt.job_id,
                    receipt.kind.label(),
                    i64::try_from(receipt.accepted_ms)?,
                    recipe,
                ],
            )?;
            event(tx, &receipt.operation_id, State::Queued, key.now_ms)?;
            let id = receipt.operation_id.clone();
            Ok((Outcome::Accepted(receipt), Some(id)))
        })
    }

    pub(crate) fn observe_engine_install(
        &mut self,
        id: &str,
        state: State,
        now: u64,
    ) -> Result<()> {
        let tx = self.db.transaction()?;
        let applied = tx.execute(
            "UPDATE operations SET state=?1 WHERE job=?2 AND kind='engine_install'
             AND state IN ('queued','running','stopping') AND state!=?1
             AND (state!='stopping' OR ?1 NOT IN ('queued','running'))",
            params![state.label(), id],
        )?;
        if applied != 0 {
            let operation = tx.query_row(
                "SELECT operation FROM operations WHERE job=?1",
                [id],
                |row| row.get::<_, String>(0),
            )?;
            event(&tx, &operation, state, now)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn archive_engine_install(&mut self, job: &InstallJob, now: u64) -> Result<()> {
        let tx = self.db.transaction()?;
        archive_engine_install(&tx, job, now)?;
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn archived_engine_install(&self, id: &str) -> Result<Option<InstallJob>> {
        let json: Option<String> = self
            .db
            .query_row(
                "SELECT result FROM engine_install_results WHERE job=?1",
                [id],
                |row| row.get(0),
            )
            .optional()?;
        Ok(json.as_deref().map(serde_json::from_str).transpose()?)
    }

    pub(crate) fn recover_engine_installs(&mut self, jobs: &[InstallJob], now: u64) -> Result<()> {
        let tx = self.db.transaction()?;
        for job in jobs {
            archive_engine_install(&tx, job, now)?;
        }
        let interrupted = tx
            .prepare(
                "SELECT job,target,accepted_ms FROM operations WHERE kind='engine_install'
             AND state IN ('queued','running','stopping')",
            )?
            .query_map([], |row| {
                Ok(InstallJob::failed_before_dispatch(
                    row.get(0)?,
                    row.get(1)?,
                    read_number(row, 2)?.ok_or(rusqlite::Error::InvalidQuery)?,
                ))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        for job in interrupted {
            archive_engine_install(&tx, &job, now)?;
        }
        tx.commit()?;
        Ok(())
    }

    pub(crate) fn begin_engine_removal(
        &mut self,
        key: &CommandKey,
    ) -> Result<(Ledger, Option<Outcome>)> {
        self.mutate(key, |_| {
            Ok((Outcome::EngineRemovalPending(opaque_id("removal")?), None))
        })
    }

    pub(crate) fn finish_engine_removal(
        &mut self,
        key: &CommandKey,
        id: &str,
        result: Outcome,
    ) -> Result<String> {
        let tx = self.db.transaction()?;
        let Ledger::Replay(Outcome::EngineRemovalPending(pending), original) = ledger(&tx, key)?
        else {
            return Err("engine removal receipt is not pending".into());
        };
        if pending != id {
            return Err("engine removal receipt changed".into());
        }
        tx.execute(
            "UPDATE receipts SET outcome=?1 WHERE principal=?2 AND grant_generation=?3 AND key=?4",
            params![
                serde_json::to_string(&(&result, &original))?,
                key.authority.principal,
                i64::try_from(key.authority.grant_generation)?,
                key.key.as_str()
            ],
        )?;
        tx.commit()?;
        Ok(original)
    }

    fn mutate(
        &mut self,
        key: &CommandKey,
        write: impl FnOnce(&Transaction<'_>) -> Result<(Outcome, Option<String>)>,
    ) -> Result<(Ledger, Option<Outcome>)> {
        let tx = self
            .db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let decision = ledger(&tx, key)?;
        if !matches!(decision, Ledger::Fresh) {
            return Ok((decision, None));
        }
        let (outcome, operation) = write(&tx)?;
        tx.execute(
            "INSERT INTO receipts VALUES (?1,?2,?3,?4,?5,?6,?7)",
            params![
                key.authority.principal,
                i64::try_from(key.authority.grant_generation)?,
                key.key.as_str(),
                &key.binding[..],
                i64::try_from(key.now_ms)?,
                serde_json::to_string(&(&outcome, &key.correlation))?,
                operation
            ],
        )?;
        tx.commit()?;
        Ok((Ledger::Fresh, Some(outcome)))
    }

    pub fn job(&self, id: &str) -> Result<Option<Job>> {
        Ok(lookup(&self.db, &self.node_id, "job", id)?)
    }

    pub fn by_key(&self, key: &str, auth: &Authority) -> Result<Option<Job>> {
        let id: Option<String> = self.db.query_row(
            "SELECT operation FROM receipts WHERE principal=?1 AND grant_generation=?2 AND key=?3
             AND operation IS NOT NULL",
            params![auth.principal, i64::try_from(auth.grant_generation)?, key],
            |row| row.get(0),
        ).optional()?;
        match id {
            Some(id) => self.operation(&id),
            None => Ok(None),
        }
    }

    /// Bound snapshot construction; the HTTP service caches only a bounded number of snapshots.
    pub fn list_work(
        &self,
        state: Option<State>,
        kind: Option<Kind>,
        by_job: bool,
        max: usize,
    ) -> Result<Vec<Job>> {
        let order = if by_job { "job" } else { "operation" };
        Ok(self.db.prepare(&format!(
            "SELECT {JOB_FIELDS} FROM operations WHERE (?1 IS NULL OR state=?1) AND (?2 IS NULL OR kind=?2)
             ORDER BY {order} LIMIT ?3",
        ))?.query_map(
            params![state.map(State::label), kind.map(Kind::label), i64::try_from(max)?],
            |row| decode_job(&self.node_id, row),
        )?.collect::<rusqlite::Result<_>>()?)
    }

    pub fn progress(&mut self, id: &str, completed: u64, total: Option<u64>) -> Result<()> {
        if completed > MAX_BYTES
            || total.is_some_and(|total| total < completed || total > MAX_BYTES)
        {
            return Err("invalid progress observation".into());
        }
        self.db.execute(
            "UPDATE operations SET completed_bytes=?1,total_bytes=?2 WHERE operation=?3
             AND state IN ('running','stopping') AND completed_bytes<=?1",
            params![
                i64::try_from(completed)?,
                total.map(i64::try_from).transpose()?,
                id
            ],
        )?;
        Ok(())
    }

    pub fn event_window(&self, now: u64) -> Result<(u64, u64)> {
        let high: i64 = self.db.query_row(
            "SELECT coalesce((SELECT seq FROM sqlite_sequence WHERE name='operation_events'),0)",
            [],
            |row| row.get(0),
        )?;
        let low: i64 = self.db.query_row(
            "SELECT coalesce(min(seq)-1,?1) FROM operation_events WHERE at_ms>?2",
            params![
                high,
                i64::try_from(now)?.saturating_sub(EVENT_AGE_MS as i64)
            ],
            |row| row.get(0),
        )?;
        Ok((u64::try_from(low)?, u64::try_from(high)?))
    }

    pub fn events(&self, after: u64) -> Result<Vec<OperationEvent>> {
        Ok(self
            .db
            .prepare(
                "SELECT e.seq,e.operation,e.state,e.at_ms,o.target FROM operation_events e
             JOIN operations o ON o.operation=e.operation WHERE e.seq>?1 ORDER BY e.seq LIMIT 32",
            )?
            .query_map([i64::try_from(after)?], |row| {
                Ok(OperationEvent {
                    seq: read_number(row, 0)?.ok_or(rusqlite::Error::InvalidQuery)?,
                    operation: row.get(1)?,
                    state: State::decode(row, 2)?,
                    at_ms: read_number(row, 3)?.ok_or(rusqlite::Error::InvalidQuery)?,
                    target: row.get(4)?,
                })
            })?
            .collect::<rusqlite::Result<_>>()?)
    }
}

fn create_deployment(tx: &Transaction<'_>, configuration: Configuration) -> Result<Change> {
    if !configuration.valid() {
        return Ok(Err(Rejection::Invalid));
    }
    let snapshot = Deployment {
        id: opaque_id("deployment")?,
        revision: 1,
        applied_revision: 1,
        configuration,
        desired: None,
    };
    if !deployment_claims_available(tx, &snapshot)? {
        return Ok(Err(Rejection::OwnershipConflict));
    }
    save_deployment(tx, &snapshot)?;
    Ok(Ok(snapshot))
}

fn propose(
    snapshot: &mut Deployment,
    desired: Configuration,
    unloaded: bool,
) -> std::result::Result<(), Rejection> {
    if !desired.valid() {
        return Err(Rejection::Invalid);
    }
    if !unloaded && snapshot.configuration.member_ids() != desired.member_ids() {
        return Err(Rejection::UnloadRequired);
    }
    snapshot.desired = Some(desired);
    Ok(())
}

fn discard(snapshot: &mut Deployment) -> std::result::Result<(), Rejection> {
    snapshot
        .desired
        .take()
        .map(|_| ())
        .ok_or(Rejection::NoProposal)
}

fn change_deployment(
    tx: &Transaction<'_>,
    id: &str,
    expected: u64,
    edit: impl FnOnce(&mut Deployment) -> std::result::Result<(), Rejection>,
) -> Result<Change> {
    let Some(mut snapshot) = deployment_head(tx, id)? else {
        return Ok(Err(Rejection::Missing));
    };
    if snapshot.revision != expected {
        return Ok(Err(Rejection::Stale(snapshot.revision)));
    }
    if let Err(outcome) = edit(&mut snapshot) {
        return Ok(Err(outcome));
    }
    if !deployment_claims_available(tx, &snapshot)? {
        return Ok(Err(Rejection::OwnershipConflict));
    }
    snapshot.revision = snapshot
        .revision
        .checked_add(1)
        .ok_or("revision exhausted")?;
    save_deployment(tx, &snapshot)?;
    Ok(Ok(snapshot))
}

fn edit_deployment(
    tx: &Transaction<'_>,
    id: &str,
    revision: u64,
    edit: impl FnOnce(&mut Deployment) -> std::result::Result<(), Rejection>,
) -> Result<Change> {
    if deployment_active(tx, id)? {
        return Ok(Err(Rejection::ActiveOperation));
    }
    change_deployment(tx, id, revision, edit)
}

fn deployment_active(tx: &Transaction<'_>, id: &str) -> Result<bool> {
    Ok(tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM operations
         WHERE target=?1 AND state IN ('queued','running','stopping'))",
        [id],
        |row| row.get(0),
    )?)
}

fn matches_apply(snapshot: &Deployment, intent: &ApprovedIntent, node: &str, target: &str) -> bool {
    intent.node_id == node
        && intent.deployment_id == target
        && intent.action == "apply"
        && snapshot.revision == intent.revision
        && snapshot.desired.is_some()
}

fn deployment_head(db: &Connection, id: &str) -> Result<Option<Deployment>> {
    let snapshot: Option<String> = db
        .query_row(
            "SELECT snapshot FROM deployment_heads h JOIN deployment_history s
               ON h.id=s.id AND h.revision=s.revision WHERE h.id=?1",
            [id],
            |row| row.get(0),
        )
        .optional()?;
    Ok(snapshot.as_deref().map(serde_json::from_str).transpose()?)
}

fn deployment_claims(snapshot: &Deployment) -> BTreeSet<(&'static str, &str)> {
    let configurations = std::iter::once(&snapshot.configuration).chain(snapshot.desired.iter());
    configurations
        .flat_map(|configuration| {
            configuration.instances.iter().flat_map(|member| {
                [
                    ("instance", member.instance_id.as_str()),
                    ("alias", member.alias.as_str()),
                ]
            })
        })
        .collect()
}

fn deployment_claims_available(tx: &Transaction<'_>, snapshot: &Deployment) -> Result<bool> {
    let mut conflict = tx.prepare_cached(
        "SELECT EXISTS(SELECT 1 FROM deployment_claims WHERE kind=?1 AND value=?2 AND id<>?3)",
    )?;
    for (kind, value) in deployment_claims(snapshot) {
        if conflict.query_row(params![kind, value, snapshot.id], |row| {
            row.get::<_, bool>(0)
        })? {
            return Ok(false);
        }
    }
    Ok(true)
}

fn save_deployment(tx: &Transaction<'_>, snapshot: &Deployment) -> Result<()> {
    let revision = i64::try_from(snapshot.revision)?;
    tx.execute(
        "INSERT INTO deployment_heads VALUES(?1,?2)
         ON CONFLICT(id) DO UPDATE SET revision=excluded.revision",
        params![snapshot.id, revision],
    )?;
    tx.execute(
        "INSERT INTO deployment_history VALUES(?1,?2,?3)",
        params![snapshot.id, revision, serde_json::to_string(snapshot)?],
    )?;
    tx.execute("DELETE FROM deployment_claims WHERE id=?1", [&snapshot.id])?;
    let mut insert = tx.prepare_cached("INSERT INTO deployment_claims VALUES(?1,?2,?3)")?;
    for (kind, value) in deployment_claims(snapshot) {
        insert.execute(params![kind, value, snapshot.id])?;
    }
    Ok(())
}

fn archive_engine_install(tx: &Transaction<'_>, job: &InstallJob, now: u64) -> Result<()> {
    if job.state.active() {
        return Err("cannot archive an active engine installation".into());
    }
    // Store the result even if an older daemon already recorded just the state.
    // Jobs originating outside v1 have no management operation to retain.
    tx.execute(
        "INSERT OR IGNORE INTO engine_install_results(job,result)
         SELECT job,?2 FROM operations WHERE job=?1 AND kind='engine_install'",
        params![job.id, serde_json::to_string(job)?],
    )?;
    let operation: Option<String> = tx
        .query_row(
            "UPDATE operations SET state=?2 WHERE job=?1 AND kind='engine_install'
         AND state IN ('queued','running','stopping') RETURNING operation",
            params![job.id, job.state.management_state().label()],
            |row| row.get(0),
        )
        .optional()?;
    if let Some(operation) = operation {
        event(tx, &operation, job.state.management_state(), now)?;
    }
    Ok(())
}

fn settings(db: &Connection) -> Result<Settings> {
    let (revision, raw): (i64, String) = db.query_row(
        "SELECT revision,values_json FROM settings ORDER BY revision DESC LIMIT 1",
        [],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    Ok(Settings {
        revision: u64::try_from(revision)?,
        values: serde_json::from_str(&raw)?,
    })
}

fn save_settings(tx: &Transaction<'_>, current: &mut Settings) -> Result<()> {
    current.revision = current
        .revision
        .checked_add(1)
        .ok_or("settings revision exhausted")?;
    tx.execute(
        "INSERT INTO settings VALUES(?1,?2)",
        params![
            i64::try_from(current.revision)?,
            serde_json::to_string(&current.values)?
        ],
    )?;
    tx.execute(
        "DELETE FROM settings WHERE revision<=?1",
        [i64::try_from(current.revision)?.saturating_sub(100)],
    )?;
    Ok(())
}

fn ledger(db: &Connection, key: &CommandKey) -> Result<Ledger> {
    let entry: Option<(i64, Vec<u8>, String)> = db.query_row(
        "SELECT accepted_ms,binding,outcome FROM receipts WHERE principal=?1 AND grant_generation=?2 AND key=?3",
        params![key.authority.principal, i64::try_from(key.authority.grant_generation)?, key.key.as_str()],
        |row| Ok((row.get(0)?,row.get(1)?,row.get(2)?)),
    ).optional()?;
    if let Some((accepted, binding, outcome)) = entry {
        return Ok(
            if key.now_ms.saturating_sub(u64::try_from(accepted)?) >= REPLAY_MS {
                Ledger::Expired
            } else if binding != key.binding {
                Ledger::Conflict
            } else {
                let (outcome, correlation) = serde_json::from_str(&outcome)?;
                Ledger::Replay(outcome, correlation)
            },
        );
    }
    Ok(
        if key.now_ms.saturating_sub(key.key.issued_ms) > KEY_WINDOW_MS {
            Ledger::Expired
        } else if key.key.issued_ms.saturating_sub(key.now_ms) > KEY_WINDOW_MS {
            Ledger::Future
        } else {
            Ledger::Fresh
        },
    )
}

fn read_identity(db: &Connection) -> rusqlite::Result<String> {
    db.query_row("SELECT id FROM node WHERE singleton=1", [], |row| {
        row.get(0)
    })
}

fn configure(db: &Connection) -> Result<()> {
    let journal: String = db.query_row("PRAGMA journal_mode=WAL", [], |row| row.get(0))?;
    if journal != "wal" {
        return Err("registry requires SQLite WAL on a supported local volume".into());
    }
    db.pragma_update(None, "synchronous", "FULL")?;
    db.pragma_update(None, "foreign_keys", true)?;
    db.busy_timeout(Duration::from_secs(1))?;
    // Additive to the v2 registry; existing operations and receipts are unchanged.
    db.execute_batch(
        "CREATE TABLE IF NOT EXISTS engine_install_results (
        job TEXT PRIMARY KEY REFERENCES operations(job) ON DELETE CASCADE,
        result TEXT NOT NULL
    ) STRICT;",
    )?;
    Ok(())
}

fn opaque_id(prefix: &str) -> Result<String> {
    use std::fmt::Write as _;
    let mut bytes = [0; 16];
    getrandom::fill(&mut bytes).map_err(|_| "registry ID generation unavailable")?;
    let mut id = format!("{prefix}-");
    for byte in bytes {
        write!(id, "{byte:02x}")?;
    }
    Ok(id)
}

macro_rules! sqlite_labels {
    ($ty:ident { $($case:ident => $label:literal),+ $(,)? }) => {
        impl $ty {
            fn label(self) -> &'static str {
                match self { $(Self::$case => $label),+ }
            }

            fn decode(row: &Row<'_>, i: usize) -> rusqlite::Result<Self> {
                match row.get_ref(i)?.as_str()? {
                    $($label => Ok(Self::$case),)+
                    _ => Err(rusqlite::Error::InvalidQuery),
                }
            }
        }
    };
}

sqlite_labels!(Kind {
    Provision => "provision", EngineInstall => "engine_install", Start => "start", Apply => "apply", Stop => "stop",
    Delete => "delete", Revoke => "revoke", Detach => "detach",
});
sqlite_labels!(State {
    Queued => "queued", Running => "running", Stopping => "stopping",
    Succeeded => "succeeded", Failed => "failed", Cancelled => "cancelled", Rejected => "rejected",
});

fn decode_job(node_id: &str, row: &Row<'_>) -> rusqlite::Result<Job> {
    let approved_intent: Option<String> = row.get::<_, Option<String>>(9)?;
    let approved_intent = approved_intent
        .filter(|s| !s.is_empty())
        .map(|s| serde_json::from_str::<crate::operations::ApprovedIntent>(&s).map(Some));
    match approved_intent {
        Some(Ok(Some(intent))) => Ok(Job {
            receipt: Receipt {
                node_id: node_id.to_owned(),
                operation_id: row.get(0)?,
                job_id: row.get(1)?,
                kind: Kind::decode(row, 2)?,
                accepted_ms: read_number(row, 3)?.ok_or(rusqlite::Error::InvalidQuery)?,
            },
            state: State::decode(row, 4)?,
            deadline_ms: read_number(row, 5)?,
            completed_bytes: read_number(row, 6)?.ok_or(rusqlite::Error::InvalidQuery)?,
            total_bytes: read_number(row, 7)?,
            target: row.get(8)?,
            approved_intent: Some(intent),
        }),
        Some(Ok(None)) | None => Ok(Job {
            receipt: Receipt {
                node_id: node_id.to_owned(),
                operation_id: row.get(0)?,
                job_id: row.get(1)?,
                kind: Kind::decode(row, 2)?,
                accepted_ms: read_number(row, 3)?.ok_or(rusqlite::Error::InvalidQuery)?,
            },
            state: State::decode(row, 4)?,
            deadline_ms: read_number(row, 5)?,
            completed_bytes: read_number(row, 6)?.ok_or(rusqlite::Error::InvalidQuery)?,
            total_bytes: read_number(row, 7)?,
            target: row.get(8)?,
            approved_intent: None,
        }),
        Some(Err(e)) => Err(rusqlite::Error::InvalidColumnName(format!(
            "approved intent parse: {e}"
        ))),
    }
}

fn read_number(row: &Row<'_>, index: usize) -> rusqlite::Result<Option<u64>> {
    row.get::<_, Option<i64>>(index)?
        .map(|value| {
            u64::try_from(value).map_err(|_| rusqlite::Error::IntegralValueOutOfRange(index, value))
        })
        .transpose()
}

fn event(tx: &Transaction<'_>, operation: &str, state: State, now_ms: u64) -> Result<()> {
    tx.execute(
        "INSERT INTO operation_events(operation,state,at_ms) VALUES (?1,?2,?3)",
        params![operation, state.label(), i64::try_from(now_ms)?],
    )?;
    if let Some(expired) = now_ms.checked_sub(EVENT_AGE_MS) {
        tx.execute(
            "DELETE FROM operation_events WHERE at_ms<=?1",
            [i64::try_from(expired)?],
        )?;
    }
    tx.execute(
        "DELETE FROM operation_events WHERE seq<=last_insert_rowid()-10000",
        [],
    )?;
    Ok(())
}

impl OperationRepository for Registry {
    type Error = Box<dyn std::error::Error + Send + Sync>;

    fn submit(
        &mut self,
        input: &Submission,
        approved_intent: Option<&ApprovedIntent>,
    ) -> Result<Admission> {
        let node_id = self.node_id.clone();
        let command = &input.command;
        let (ledger, outcome) = self.mutate(command, |tx| {
            if input.kind == Kind::Apply
                && (!approved_intent
                    .zip(deployment_head(tx, &input.target)?.as_ref())
                    .is_some_and(|(intent, snapshot)| {
                        matches_apply(snapshot, intent, &node_id, &input.target)
                            && intent.principal == command.authority.principal
                            && intent.generation == command.authority.grant_generation
                    })
                    || deployment_active(tx, &input.target)?)
            {
                return Ok((Outcome::PlanInvalid, None));
            }
            let consumed = tx.execute(
                "INSERT INTO consumed_plans VALUES(?1) ON CONFLICT DO NOTHING",
                [&input.plan_binding[..]],
            )?;
            if consumed == 0 {
                return Ok((Outcome::PlanInvalid, None));
            }
            let receipt = Receipt {
                node_id,
                operation_id: opaque_id("op")?,
                job_id: opaque_id("job")?,
                kind: input.kind,
                accepted_ms: command.now_ms,
            };
            let intent_json = approved_intent
                .map(|i| serde_json::to_string(i).map(Some))
                .transpose()
                .map_err(|e| format!("approved intent serialization: {e}"))?;
            tx.execute(
                "INSERT INTO operations(operation,job,kind,state,accepted_ms,deadline_ms,target,approved_intent)
                 VALUES (?1,?2,?3,'queued',?4,?5,?6,?7)",
                params![
                    receipt.operation_id,
                    receipt.job_id,
                    receipt.kind.label(),
                    i64::try_from(receipt.accepted_ms)?,
                    input.deadline_ms.map(i64::try_from).transpose()?,
                    input.target.clone(),
                    intent_json,
                ],
            )?;
            event(tx, &receipt.operation_id, State::Queued, command.now_ms)?;
            let id = receipt.operation_id.clone();
            Ok((Outcome::Accepted(receipt), Some(id)))
        })?;
        Ok(match (ledger, outcome) {
            (Ledger::Fresh, Some(Outcome::Accepted(receipt))) => Admission::Accepted(receipt),
            (Ledger::Replay(Outcome::Accepted(receipt), _), _) => Admission::Replayed(receipt),
            (Ledger::Fresh, Some(Outcome::PlanInvalid))
            | (Ledger::Replay(Outcome::PlanInvalid, _), _) => Admission::PlanInvalid,
            (Ledger::Expired, _) => Admission::Expired,
            (Ledger::Future, _) => Admission::Future,
            _ => Admission::Conflict,
        })
    }

    fn operation(&self, id: &str) -> Result<Option<Job>> {
        Ok(lookup(&self.db, &self.node_id, "operation", id)?)
    }

    fn recovery_batch(&self, after: &str) -> Result<Vec<Job>> {
        let mut query = self.db.prepare(&format!(
            "SELECT {JOB_FIELDS} FROM operations
             WHERE state IN ('queued','running','stopping') AND operation>?1 ORDER BY operation LIMIT 100",
        ))?;
        Ok(query
            .query_map([after], |row| decode_job(&self.node_id, row))?
            .collect::<rusqlite::Result<_>>()?)
    }

    fn record(&mut self, id: &str, observation: Observation, now_ms: u64) -> Result<Recorded> {
        let tx = self
            .db
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)?;
        let Some(mut job) = lookup(&tx, &self.node_id, "operation", id)? else {
            return Ok(Recorded::NotFound);
        };
        if observation == Observation::Dispatched
            && job.deadline_ms.is_some_and(|end| now_ms >= end)
        {
            return Ok(Recorded::Unchanged(job));
        }
        let Some(mut next) = job.state.observe(observation) else {
            return Ok(Recorded::Unchanged(job));
        };
        if job.receipt.kind == Kind::Apply
            && matches!(
                observation,
                Observation::Dispatched | Observation::Completed
            )
        {
            let snapshot = deployment_head(&tx, &job.target)?;
            let reviewed = job
                .approved_intent
                .as_ref()
                .zip(snapshot)
                .filter(|(intent, record)| {
                    matches_apply(record, intent, &self.node_id, &job.target)
                });
            match (observation, reviewed) {
                (Observation::Completed, Some((_, mut record))) => {
                    record.configuration = record.desired.take().expect("reviewed proposal");
                    record.revision = record.revision.checked_add(1).ok_or("revision exhausted")?;
                    record.applied_revision = record.revision;
                    save_deployment(&tx, &record)?;
                }
                (Observation::Completed, None) => next = State::Failed,
                (Observation::Dispatched, None) => next = State::Rejected,
                _ => {}
            }
        }
        tx.execute(
            "UPDATE operations SET state=?1 WHERE operation=?2",
            params![next.label(), id],
        )?;
        event(&tx, id, next, now_ms)?;
        tx.commit()?;
        job.state = next;
        Ok(Recorded::Applied(job))
    }
}

fn lookup(db: &Connection, node_id: &str, column: &str, id: &str) -> rusqlite::Result<Option<Job>> {
    db.query_row(
        &format!("SELECT {JOB_FIELDS} FROM operations WHERE {column}=?1"),
        [id],
        |row| decode_job(node_id, row),
    )
    .optional()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::operations::{Authority, Key};

    struct TestState(std::path::PathBuf);

    impl TestState {
        fn new() -> Self {
            let path = std::env::temp_dir().join(opaque_id("menagerie-registry-test").unwrap());
            fs::create_dir(&path).unwrap();
            Self(path)
        }

        fn node(&self) -> std::path::PathBuf {
            self.0.join("node")
        }
    }

    impl Drop for TestState {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).unwrap();
        }
    }

    fn command() -> Submission {
        Submission {
            command: CommandKey {
                authority: Authority {
                    principal: "fixture-owner".into(),
                    grant_generation: 1,
                },
                key: Key::parse("m1.0000000700000.00000000-0000-4000-8000-000000000001").unwrap(),
                binding: [2; 32],
                now_ms: 700_000,
                correlation: "fixture-request".into(),
            },
            kind: Kind::Start,
            target: "fixture-deployment".into(),
            plan_binding: [7; 32],
            deadline_ms: Some(705_000),
        }
    }

    fn accept(store: &mut Registry, request: &Submission) -> Receipt {
        let Admission::Accepted(receipt) = store.submit(request, None).unwrap() else {
            panic!("expected new admission");
        };
        receipt
    }

    fn event_states(store: &Registry) -> Vec<String> {
        store
            .db
            .prepare("SELECT state FROM operation_events ORDER BY seq")
            .unwrap()
            .query_map([], |row| row.get(0))
            .unwrap()
            .collect::<rusqlite::Result<Vec<_>>>()
            .unwrap()
    }

    #[test]
    fn single_owner_and_reopen_preserve_receipt_and_unconfirmed_work() {
        let temp = TestState::new();
        let mut store = Registry::create(&temp.node()).unwrap();
        let mut request = command();
        let receipt = accept(&mut store, &request);
        assert!(Registry::resume(&temp.node()).is_err());
        let id = &receipt.operation_id;
        assert!(matches!(
            store
                .record(id, Observation::Dispatched, request.command.now_ms)
                .unwrap(),
            Recorded::Applied(_)
        ));
        assert!(matches!(
            store
                .record(id, Observation::Dispatched, request.command.now_ms)
                .unwrap(),
            Recorded::Unchanged(_)
        ));
        drop(store);
        let mut store = Registry::resume(&temp.node()).unwrap();
        assert!(store.ready());
        assert_eq!(store.node_id(), receipt.node_id);
        request.command.now_ms = 710_000; // Past the deadline: still not a terminal result.
        assert_eq!(
            store.submit(&request, None).unwrap(),
            Admission::Replayed(receipt.clone())
        );
        let pending = store.recovery_batch("").unwrap();
        assert_eq!(
            pending,
            vec![Job {
                receipt: receipt.clone(),
                state: State::Running,
                deadline_ms: Some(705_000),
                completed_bytes: 0,
                total_bytes: None,
                target: "fixture-deployment".into(),
                approved_intent: None,
            }]
        );
        assert_eq!(event_states(&store), ["queued", "running"]);
        request.command.binding = [3; 32];
        assert_eq!(store.submit(&request, None).unwrap(), Admission::Conflict);
        request.command.now_ms = receipt.accepted_ms + REPLAY_MS;
        assert_eq!(store.submit(&request, None).unwrap(), Admission::Expired);
    }

    #[test]
    fn failed_transaction_leaves_no_key_job_or_event() {
        let temp = TestState::new();
        let mut store = Registry::create(&temp.node()).unwrap();
        let request = command();
        store
            .db
            .execute_batch(
                "CREATE TEMP TRIGGER reject_event BEFORE INSERT ON operation_events
             BEGIN SELECT RAISE(ABORT,'fixture error'); END;",
            )
            .unwrap();
        assert!(store.submit(&request, None).is_err());
        assert!(store.recovery_batch("").unwrap().is_empty());
        assert!(event_states(&store).is_empty());
        store.db.execute_batch("DROP TRIGGER reject_event").unwrap();
        let receipt = accept(&mut store, &request);
        assert_eq!(
            store.submit(&request, None).unwrap(),
            Admission::Replayed(receipt)
        );
        assert_eq!(event_states(&store), ["queued"]);
    }

    #[test]
    fn completion_can_win_but_terminal_states_never_change() {
        let temp = TestState::new();
        let mut store = Registry::create(&temp.node()).unwrap();
        let request = command();
        let receipt = accept(&mut store, &request);
        let id = &receipt.operation_id;
        for observation in [
            Observation::Dispatched,
            Observation::StopRequested,
            Observation::Completed,
        ] {
            assert!(matches!(
                store
                    .record(id, observation, request.command.now_ms)
                    .unwrap(),
                Recorded::Applied(_)
            ));
        }
        assert!(matches!(
            store
                .record(id, Observation::CleanupConfirmed, request.command.now_ms)
                .unwrap(),
            Recorded::Unchanged(Job {
                state: State::Succeeded,
                ..
            })
        ));
        assert!(store.recovery_batch("").unwrap().is_empty());
        assert_eq!(
            event_states(&store),
            ["queued", "running", "stopping", "succeeded"]
        );
    }

    #[test]
    fn rejects_unknown_key_outside_the_window_without_binding() {
        let temp = TestState::new();
        let mut store = Registry::create(&temp.node()).unwrap();
        let mut request = command();
        request.command.now_ms -= KEY_WINDOW_MS + 1;
        assert_eq!(store.submit(&request, None).unwrap(), Admission::Future);
        request.command.now_ms = 700_000 + KEY_WINDOW_MS + 1;
        assert_eq!(store.submit(&request, None).unwrap(), Admission::Expired);
        assert!(event_states(&store).is_empty());
        request.command.now_ms = 700_000;
        let _ = accept(&mut store, &request);
    }

    #[test]
    fn incompatible_marker_or_layout_leaves_existing_state_untouched() {
        let temp = TestState::new();
        let path = temp.node();
        #[allow(unused_mut)]
        let mut dir = fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut dir, 0o700);
        dir.create(&path).unwrap();
        fs::write(path.join(OWNER), "foreign\n").unwrap();
        let db_path = path.join(DATABASE);
        let db = Connection::open(&db_path).unwrap();
        db.execute_batch(
            "CREATE TABLE foreign_state (value INTEGER); INSERT INTO foreign_state VALUES (7);",
        )
        .unwrap();
        drop(db);
        let before = fs::read(&db_path).unwrap();
        assert!(Registry::create(&path).is_err());
        assert!(Registry::resume(&path).is_err());
        assert_eq!(fs::read(path.join(OWNER)).unwrap(), b"foreign\n");
        fs::write(path.join(OWNER), LAYOUT).unwrap();
        assert!(Registry::resume(&path).is_err());
        assert_eq!(fs::read(db_path).unwrap(), before);
        assert_eq!(fs::read_dir(path).unwrap().count(), 2);
    }

    /// Regression test: a prior Rust registry with the v1 layout and
    /// `plan_token` column must be rejected by resume before any write
    /// attempt touches the database.
    #[test]
    fn resume_rejects_v1_layout() {
        let temp = TestState::new();
        let path = temp.node();
        #[allow(unused_mut)]
        let mut dir = fs::DirBuilder::new();
        #[cfg(unix)]
        std::os::unix::fs::DirBuilderExt::mode(&mut dir, 0o700);
        dir.create(&path).unwrap();
        // Write the old v1 layout marker
        fs::write(path.join(OWNER), "menagerie-rust-registry-v1\n").unwrap();
        // Create a minimal SQLite file with the old schema (plan_token column)
        let db_path = path.join(DATABASE);
        let db = Connection::open(&db_path).unwrap();
        // 32 zero bytes as hex blob literal (64 hex chars)
        let cursor_blob = format!("x'{}'", "00".repeat(32));
        db.execute_batch(&format!(
            "\
                CREATE TABLE node (singleton INTEGER PRIMARY KEY CHECK(singleton=1), \
                id TEXT NOT NULL, cursor_key BLOB NOT NULL CHECK(length(cursor_key)=32)); \
                CREATE TABLE operations (operation TEXT PRIMARY KEY, job TEXT UNIQUE NOT NULL, \
                kind TEXT NOT NULL, state TEXT NOT NULL, accepted_ms INTEGER NOT NULL, \
                deadline_ms INTEGER, completed_bytes INTEGER NOT NULL DEFAULT 0, \
                total_bytes INTEGER, target TEXT NOT NULL, plan_token TEXT); \
                CREATE TABLE receipts (principal TEXT NOT NULL, grant_generation INTEGER NOT NULL, \
                key TEXT NOT NULL, binding BLOB NOT NULL CHECK(length(binding)=32), \
                accepted_ms INTEGER NOT NULL, outcome TEXT NOT NULL, operation TEXT \
                REFERENCES operations(operation), PRIMARY KEY(principal, grant_generation, key)); \
                CREATE TABLE settings (revision INTEGER PRIMARY KEY CHECK(revision>0), \
                values_json TEXT NOT NULL); \
                CREATE TABLE consumed_plans (binding BLOB PRIMARY KEY \
                CHECK(length(binding)=32)); \
                CREATE TABLE operation_events (seq INTEGER PRIMARY KEY AUTOINCREMENT, \
                operation TEXT NOT NULL REFERENCES operations(operation), state TEXT NOT NULL, \
                at_ms INTEGER NOT NULL); \
                CREATE INDEX operation_events_time ON operation_events(at_ms); \
                INSERT INTO node VALUES(1, 'test-node', {}); \
                INSERT INTO settings VALUES(1, '{{}}');",
            cursor_blob
        ))
        .unwrap();
        drop(db);
        // Ensure pragma values match what resume checks
        {
            let db = Connection::open(&db_path).unwrap();
            db.pragma_update(None, "application_id", APPLICATION_ID)
                .unwrap();
            db.pragma_update(None, "user_version", 1).unwrap(); // Old version
        }
        let db_before = fs::read(&db_path).unwrap();
        let owner_before = fs::read(path.join(OWNER)).unwrap();
        // Resume should reject the v1 layout
        assert!(Registry::resume(&path).is_err());
        // State must remain untouched
        assert_eq!(fs::read(&db_path).unwrap(), db_before);
        assert_eq!(fs::read(path.join(OWNER)).unwrap(), owner_before);
        assert_eq!(fs::read_dir(path).unwrap().count(), 2);
    }

    #[cfg(unix)]
    #[test]
    fn closing_registry_releases_lock_even_with_an_inherited_owner_descriptor() {
        let temp = TestState::new();
        let store = Registry::create(&temp.node()).unwrap();
        // A concurrently forked child can retain the open file description
        // until exec. A duplicate keeps it alive deterministically here.
        let inherited = store._owner.0.try_clone().unwrap();
        assert!(Registry::resume(&temp.node()).is_err());
        drop(store);
        let reopened = Registry::resume(&temp.node()).unwrap();
        drop(inherited);
        assert!(reopened.ready());
        assert!(Registry::resume(&temp.node()).is_err());
    }
}
