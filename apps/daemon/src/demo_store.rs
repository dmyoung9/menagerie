//! SQLite registry and idempotency ledger for the disposable node.
use std::{fs::File, path::Path};

use rusqlite::{Connection, OptionalExtension, params};
use serde_json::{Value, json};

use crate::Result;

pub(crate) const MAX_COUNTER: u64 = 9_007_199_254_740_991;
pub(crate) const UNIT: &str = "/api/v1/deployments/pool";
pub(crate) const OP: &str = "/api/v1/operations/";

pub(crate) struct Deployment {
    pub revision: u64,
    pub configuration: Value,
    pub desired: Value,
}

pub(crate) struct Store {
    // Held for the whole connection lifetime. Refuse concurrent owners, not readers.
    db: Connection,
    _lock: File,
    pub boot: u64,
}

pub(crate) fn initial_configuration() -> Value {
    json!({
        "name":"Synthetic deployment",
        "engine_build_id":"fake-engine",
        "engine_fingerprint":"sha256:1111111111111111111111111111111111111111111111111111111111111111",
        "instances":[{
            "instance_id":"synthetic","variant_id":"fake-variant",
            "artifact_ids":["fake-artifact"],"alias":"synthetic","options":{}
        }],
        "policy":{"enabled":true,"max_loaded":1,"allow_idle_unload":false}
    })
}

impl Store {
    pub(crate) fn open(directory: &Path, node: &str, resume: bool) -> Result<Self> {
        let marker = directory.join("node-demo.owner");
        let database = directory.join("node-demo.sqlite3");
        if resume {
            if !std::fs::symlink_metadata(directory)?.is_dir()
                || !std::fs::symlink_metadata(&marker)?.is_file()
                || !std::fs::symlink_metadata(&database)?.is_file()
                || std::fs::read_to_string(&marker)? != format!("menagerie-node-demo-v1:{node}\n")
            {
                return Err("resume requires this node's own disposable demo state".into());
            }
        } else {
            std::fs::create_dir(directory)?;
            std::fs::write(&marker, format!("menagerie-node-demo-v1:{node}\n"))?;
        }

        let lock = File::options().read(true).write(true).open(marker)?;
        lock.try_lock()?;
        let mut db = if resume {
            Connection::open_with_flags(database, rusqlite::OpenFlags::SQLITE_OPEN_READ_WRITE)?
        } else {
            Connection::open(database)?
        };
        db.busy_timeout(std::time::Duration::from_secs(1))?;
        if !resume {
            db.execute_batch(
                "PRAGMA journal_mode=WAL;
                 CREATE TABLE node(id TEXT PRIMARY KEY, boot INTEGER NOT NULL);
                 CREATE TABLE deployment(
                    id INTEGER PRIMARY KEY CHECK (id = 1), revision INTEGER NOT NULL,
                    configuration TEXT NOT NULL, desired TEXT
                 );
                 CREATE TABLE receipt(
                    key TEXT PRIMARY KEY, binding TEXT NOT NULL, response TEXT NOT NULL,
                    operation TEXT UNIQUE, job_state TEXT,
                    issued_ms INTEGER NOT NULL
                 );
                 CREATE TABLE counters(id INTEGER PRIMARY KEY CHECK (id = 1), launches INTEGER NOT NULL);
                 INSERT INTO counters VALUES (1, 0);",
            )?;
            let tx = db.transaction()?;
            tx.execute("INSERT INTO node VALUES (?1, 0)", [node])?;
            tx.execute(
                "INSERT INTO deployment VALUES (1, 1, ?1, NULL)",
                [initial_configuration().to_string()],
            )?;
            tx.commit()?;
        }
        let tx = db.transaction()?;
        let boot = u64::try_from(tx.query_row(
            "SELECT boot FROM node WHERE id=?1",
            [node],
            |row| row.get::<_, i64>(0),
        )?)?;
        if boot >= MAX_COUNTER {
            return Err("node boot generation exhausted".into());
        }
        tx.execute(
            "UPDATE node SET boot=?1 WHERE id=?2",
            params![i64::try_from(boot + 1)?, node],
        )?;
        // A receipt outlives a process. Never replay an ambiguous side effect at startup.
        tx.execute(
            "UPDATE receipt SET job_state='failed' WHERE job_state IN ('queued','running')",
            [],
        )?;
        tx.commit()?;
        Ok(Self {
            db,
            _lock: lock,
            boot: boot + 1,
        })
    }

    pub(crate) fn deployment(&self) -> Result<Deployment> {
        let (revision, configuration, desired) = self.db.query_row(
            "SELECT revision, configuration, desired FROM deployment WHERE id=1",
            [],
            |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, Option<String>>(2)?,
                ))
            },
        )?;
        Ok(Deployment {
            revision: u64::try_from(revision)?,
            configuration: serde_json::from_str(&configuration)?,
            desired: desired
                .map(|data| serde_json::from_str(&data))
                .transpose()?
                .unwrap_or(Value::Null),
        })
    }

    pub(crate) fn receipt(&self, key: &str) -> Result<Option<(String, Value, u64)>> {
        let stored = self
            .db
            .query_row(
                "SELECT binding,response,issued_ms FROM receipt WHERE key=?1",
                [key],
                |row| Ok((row.get(0)?, row.get::<_, String>(1)?, row.get::<_, i64>(2)?)),
            )
            .optional()?;
        stored
            .map(|(binding, response, issued)| {
                Ok((
                    binding,
                    serde_json::from_str(&response)?,
                    u64::try_from(issued)?,
                ))
            })
            .transpose()
    }

    pub(crate) fn save(
        &mut self,
        key: &str,
        binding: &str,
        reply: &Value,
        now: u64,
        operation: Option<&str>,
        proposal: Option<(&Value, u64)>,
    ) -> Result<()> {
        let transaction = self.db.transaction()?;
        if let Some((desired, expected)) = proposal {
            let count = transaction.execute(
                "UPDATE deployment SET desired=?1,revision=revision+1 WHERE id=1 AND revision=?2",
                params![desired.to_string(), i64::try_from(expected)?],
            )?;
            if count != 1 {
                return Err("deployment changed under lifecycle owner".into());
            }
        }
        transaction.execute(
            "INSERT INTO receipt VALUES (?1,?2,?3,?4,?5,?6)",
            params![
                key,
                binding,
                reply.to_string(),
                operation,
                operation.map(|_| "queued"),
                i64::try_from(now)?
            ],
        )?;
        transaction.commit()?;
        Ok(())
    }

    pub(crate) fn finish(&mut self, operation: &str, success: bool, launched: bool) -> Result<()> {
        let transaction = self.db.transaction()?;
        transaction.execute(
            "UPDATE receipt SET job_state=?1 WHERE operation=?2 AND job_state='queued'",
            params![if success { "succeeded" } else { "failed" }, operation],
        )?;
        if launched {
            transaction.execute("UPDATE counters SET launches=launches+1 WHERE id=1", [])?;
        }
        transaction.commit()?;
        Ok(())
    }

    pub(crate) fn operation(&self, id: &str) -> Result<Option<Value>> {
        let operation = self
            .db
            .query_row(
                "SELECT response, job_state FROM receipt WHERE operation=?1",
                [id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()?;
        operation
            .map(|(response, state)| {
                let response: Value = serde_json::from_str(&response)?;
                let mut body = response["body"].clone();
                body["state"] = json!(state);
                Ok(body)
            })
            .transpose()
    }

    pub(crate) fn counts(&self) -> Result<(u64, u64)> {
        let (launches, operations) = self.db.query_row(
            "SELECT launches,(SELECT count(*) FROM receipt WHERE operation IS NOT NULL)
             FROM counters WHERE id=1",
            [],
            |row| Ok((row.get::<_, i64>(0)?, row.get::<_, i64>(1)?)),
        )?;
        Ok((u64::try_from(launches)?, u64::try_from(operations)?))
    }

    pub(crate) fn time(&self, future: bool) -> Result<String> {
        Ok(self.db.query_row(
            "SELECT strftime('%Y-%m-%dT%H:%M:%fZ','now',?1)",
            [if future { "+120 seconds" } else { "+0 seconds" }],
            |row| row.get(0),
        )?)
    }
}
