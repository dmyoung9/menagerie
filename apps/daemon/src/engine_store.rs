//! Durable side-by-side engine build selection and reference-safe cleanup.

use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::Mutex,
};

use menagerie_core::engine_catalog::EngineRecipe;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::engine_install::VerifiedExecutable;

const STATE_FILE: &str = "engine-state.json";
const MAX_STATE_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
pub struct InstalledBuild {
    pub build_id: String,
    #[serde(default)]
    directory: Option<String>,
    pub engine_family: String,
    pub source: String,
    pub release: String,
    pub platform: String,
    pub backend: String,
    pub package_sha256: String,
    pub executable: String,
    pub executable_sha256: String,
    pub companions: BTreeMap<String, String>,
    pub version: Option<String>,
    pub verified_at: String,
    pub advertised_mechanisms: Vec<String>,
    pub references: BTreeSet<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq, Eq)]
struct State {
    builds: BTreeMap<String, InstalledBuild>,
    active: BTreeMap<String, String>,
    rollback: BTreeMap<String, Vec<String>>,
    #[serde(default)]
    completed_installs: BTreeMap<String, String>,
    #[serde(default)]
    completed_removals: BTreeMap<String, String>,
    #[serde(default)]
    completed_selections: BTreeMap<String, InstalledBuild>,
}

impl InstalledBuild {
    pub(crate) fn directory(&self) -> &str {
        self.directory.as_deref().unwrap_or(&self.build_id)
    }

    pub(crate) fn removal_revision(&self) -> u64 {
        let digest = Sha256::digest(self.directory().as_bytes());
        u64::from_be_bytes(digest[..8].try_into().expect("eight bytes")).max(1)
    }
}

#[derive(Debug, Eq, PartialEq)]
pub(crate) enum Removal {
    Removed,
    Missing,
    Stale(u64),
    InUse,
}

pub struct EngineStore {
    root: PathBuf,
    state: Mutex<State>,
}

impl EngineStore {
    pub fn open(root: impl AsRef<Path>) -> io::Result<Self> {
        let root = root.as_ref();
        if !root.exists() {
            fs::create_dir(root)?;
        }
        let metadata = fs::symlink_metadata(root)?;
        if !metadata.is_dir() || metadata.file_type().is_symlink() {
            return Err(io::Error::other("engine root must be a real directory"));
        }
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mut permissions = metadata.permissions();
            permissions.set_mode(permissions.mode() & !0o077);
            fs::set_permissions(root, permissions)?;
        }
        let path = root.join(STATE_FILE);
        let state = match fs::symlink_metadata(&path) {
            Ok(metadata) if metadata.is_file() && !metadata.file_type().is_symlink() => {
                if metadata.len() > MAX_STATE_BYTES {
                    return Err(io::Error::other("engine registry exceeds size limit"));
                }
                let bytes = fs::read(path)?;
                serde_json::from_slice(&bytes)
                    .map_err(|_| io::Error::other("invalid engine registry"))?
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => State::default(),
            _ => return Err(io::Error::other("invalid engine registry file")),
        };
        validate_state(&state)?;
        // Startup has exclusive ownership of the managed root. A tree not
        // named by the durable registry never became an installed build (or
        // was superseded by a repair). Never follow an unregistered link.
        let live: BTreeSet<_> = state
            .builds
            .values()
            .map(InstalledBuild::directory)
            .collect();
        for entry in fs::read_dir(root)? {
            let entry = entry?;
            let name = entry.file_name();
            if let Some(name) = name.to_str()
                && (is_hex_name(name, "engine-", 64)
                    || is_hex_name(name, ".build-", 32)
                    || is_hex_name(name, ".stage-", 32)
                    || is_hex_name(name, ".stage-", 64))
                && !live.contains(name)
                && entry.file_type()?.is_dir()
            {
                // A blocked cleanup must not prevent access to working builds.
                let _ = fs::remove_dir_all(entry.path());
            }
        }
        Ok(Self {
            root: fs::canonicalize(root)?,
            state: Mutex::new(state),
        })
    }

    pub fn list(&self) -> io::Result<Vec<InstalledBuild>> {
        let state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("engine registry lock poisoned"))?;
        Ok(state.builds.values().cloned().collect())
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    pub fn active(&self, engine_family: &str) -> io::Result<Option<InstalledBuild>> {
        let state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("engine registry lock poisoned"))?;
        Ok(state
            .active
            .get(engine_family)
            .and_then(|id| state.builds.get(id))
            .cloned())
    }

    pub fn get(&self, build_id: &str) -> io::Result<Option<InstalledBuild>> {
        let state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("engine registry lock poisoned"))?;
        Ok(state.builds.get(build_id).cloned())
    }

    pub fn reusable(
        &self,
        recipe: &EngineRecipe,
        package: &[u8; 32],
    ) -> io::Result<Option<InstalledBuild>> {
        let digest = hex(package);
        Ok(self.list()?.into_iter().find(|build| {
            build.package_sha256 == digest
                && build.source == recipe.source.id()
                && build.release == recipe.release
                && build.platform == recipe.platform.target()
                && build.backend == recipe.backend.id()
                && self.verify_files(build).is_ok()
        }))
    }

    #[cfg(test)]
    pub fn integrity(&self, build_id: &str) -> io::Result<Option<bool>> {
        Ok(self
            .get(build_id)?
            .map(|build| self.verify_files(&build).is_ok()))
    }

    pub fn completed_install(&self, id: &str) -> io::Result<Option<String>> {
        let state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("engine registry lock poisoned"))?;
        Ok(state.completed_installs.get(id).cloned())
    }

    pub fn forget_completed_installs(&self, id: Option<&str>) -> io::Result<()> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("engine registry lock poisoned"))?;
        let mut next = state.clone();
        if let Some(id) = id {
            next.completed_installs.remove(id);
        } else {
            next.completed_installs.clear();
        }
        if next != *state {
            self.persist(&next)?;
            *state = next;
        }
        Ok(())
    }

    /// Commit a fully verified staging tree and make it active. The old build
    /// remains installed and is kept in the rollback chain.
    pub fn commit_verified(
        &self,
        recipe: &EngineRecipe,
        package_sha256: [u8; 32],
        staging_root: &Path,
        verified: VerifiedExecutable,
        job: Option<&str>,
    ) -> io::Result<InstalledBuild> {
        let canonical_stage = fs::canonicalize(staging_root)?;
        if canonical_stage.parent() != Some(self.root.as_path()) {
            return Err(io::Error::other(
                "engine staging directory is outside engine root",
            ));
        }
        let canonical_executable = fs::canonicalize(&verified.path)?;
        let executable = canonical_executable
            .strip_prefix(&canonical_stage)
            .map_err(|_| io::Error::other("verified executable escaped staging tree"))?;
        let mut companions = BTreeMap::new();
        for (path, digest) in &verified.companions {
            let canonical_companion = fs::canonicalize(path)?;
            let relative = canonical_companion
                .strip_prefix(&canonical_stage)
                .map_err(|_| io::Error::other("verified companion escaped staging tree"))?;
            companions.insert(path_string(relative)?, hex(digest));
        }
        let package_sha256 = hex(&package_sha256);
        let executable_sha256 = hex(&verified.executable_sha256);
        let build_id = build_id(recipe, &package_sha256, &executable_sha256, &companions);
        let mut random = [0; 16];
        getrandom::fill(&mut random).map_err(|_| io::Error::other("random source unavailable"))?;
        let mut build = InstalledBuild {
            build_id: build_id.clone(),
            directory: Some(format!(".build-{}", hex(&random))),
            engine_family: recipe.engine_family.into(),
            source: recipe.source.id().into(),
            release: recipe.release.clone(),
            platform: recipe.platform.target().into(),
            backend: recipe.backend.id().into(),
            package_sha256,
            executable: path_string(executable)?,
            executable_sha256,
            companions,
            version: verified.version,
            verified_at: time::OffsetDateTime::now_utc()
                .format(&time::format_description::well_known::Rfc3339)
                .map_err(|_| io::Error::other("could not format verification timestamp"))?,
            advertised_mechanisms: verified.advertised_mechanisms,
            references: BTreeSet::new(),
        };
        let final_root = self.root.join(build.directory());
        let mut state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("engine registry lock poisoned"))?;
        if fs::symlink_metadata(&final_root).is_ok() {
            return Err(io::Error::new(
                io::ErrorKind::AlreadyExists,
                "this engine build is already installed",
            ));
        }
        if let Some(existing) = state.builds.get(&build_id) {
            build.references.clone_from(&existing.references);
        }
        fs::rename(&canonical_stage, &final_root)?;
        let mut next = state.clone();
        next.builds.insert(build_id, build.clone());
        select_build(&mut next, &build, job);
        if let Err(error) = self.persist(&next) {
            let _ = fs::rename(&final_root, canonical_stage);
            return Err(error);
        }
        *state = next;
        Ok(build)
    }

    pub fn activate(&self, build_id: &str) -> io::Result<InstalledBuild> {
        self.activate_command(build_id, None)
    }

    pub(crate) fn activate_command(
        &self,
        build_id: &str,
        command: Option<&str>,
    ) -> io::Result<InstalledBuild> {
        if let Some(build) = self.completed_selection(command)? {
            return Ok(build);
        }
        let build = self
            .get(build_id)?
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "engine build not found"))?;
        self.verify_files(&build)?;
        self.activate_verified_with_command(&build, None, command)
    }

    pub fn activate_verified(
        &self,
        verified: &InstalledBuild,
        job: Option<&str>,
    ) -> io::Result<InstalledBuild> {
        self.activate_verified_with_command(verified, job, None)
    }

    fn activate_verified_with_command(
        &self,
        verified: &InstalledBuild,
        job: Option<&str>,
        command: Option<&str>,
    ) -> io::Result<InstalledBuild> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("engine registry lock poisoned"))?;
        let build = state
            .builds
            .get(&verified.build_id)
            .filter(|build| build.directory() == verified.directory())
            .cloned()
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "engine build not found"))?;
        let mut next = state.clone();
        select_build(&mut next, &build, job);
        if let Some(command) = command {
            next.completed_selections
                .insert(command.into(), build.clone());
        }
        self.persist(&next)?;
        *state = next;
        Ok(build)
    }

    pub fn rollback(&self, engine_family: &str) -> io::Result<Option<InstalledBuild>> {
        self.rollback_command(engine_family, None)
    }

    pub(crate) fn rollback_command(
        &self,
        engine_family: &str,
        command: Option<&str>,
    ) -> io::Result<Option<InstalledBuild>> {
        if let Some(build) = self.completed_selection(command)? {
            return Ok(Some(build));
        }
        let state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("engine registry lock poisoned"))?;
        let Some(previous_id) = state
            .rollback
            .get(engine_family)
            .and_then(|history| history.last())
            .cloned()
        else {
            return Ok(None);
        };
        let build = state
            .builds
            .get(&previous_id)
            .cloned()
            .ok_or_else(|| io::Error::other("rollback build is missing"))?;
        let snapshot = state.clone();
        drop(state);
        self.verify_files(&build)?;
        let mut state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("engine registry lock poisoned"))?;
        if *state != snapshot {
            return Err(io::Error::other(
                "engine selection changed during rollback verification",
            ));
        }
        state.rollback.get_mut(engine_family).unwrap().pop();
        state.active.insert(engine_family.into(), previous_id);
        if let Some(command) = command {
            state
                .completed_selections
                .insert(command.into(), build.clone());
        }
        if let Err(error) = self.persist(&state) {
            *state = snapshot;
            return Err(error);
        }
        Ok(Some(build))
    }

    fn completed_selection(&self, command: Option<&str>) -> io::Result<Option<InstalledBuild>> {
        let state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("engine registry lock poisoned"))?;
        Ok(command
            .and_then(|id| state.completed_selections.get(id))
            .cloned())
    }

    pub fn add_reference(&self, build_id: &str, reference: &str) -> io::Result<()> {
        validate_reference(reference)?;
        let mut state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("engine registry lock poisoned"))?;
        let previous = state.clone();
        state
            .builds
            .get_mut(build_id)
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "engine build not found"))?
            .references
            .insert(reference.into());
        if let Err(error) = self.persist(&state) {
            *state = previous;
            return Err(error);
        }
        Ok(())
    }

    pub fn remove_reference(&self, build_id: &str, reference: &str) -> io::Result<()> {
        validate_reference(reference)?;
        let mut state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("engine registry lock poisoned"))?;
        let previous = state.clone();
        state
            .builds
            .get_mut(build_id)
            .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "engine build not found"))?
            .references
            .remove(reference);
        if let Err(error) = self.persist(&state) {
            *state = previous;
            return Err(error);
        }
        Ok(())
    }

    pub fn discard_rollback(&self, engine_family: &str, build_id: &str) -> io::Result<bool> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("engine registry lock poisoned"))?;
        let previous = state.clone();
        let Some(history) = state.rollback.get_mut(engine_family) else {
            return Ok(false);
        };
        let len = history.len();
        history.retain(|id| id != build_id);
        if history.len() == len {
            return Ok(false);
        }
        if history.is_empty() {
            state.rollback.remove(engine_family);
        }
        if let Err(error) = self.persist(&state) {
            *state = previous;
            return Err(error);
        }
        Ok(true)
    }

    pub fn remove(&self, build_id: &str) -> io::Result<bool> {
        match self.remove_checked(build_id, None)? {
            Removal::Removed => Ok(true),
            Removal::Missing => Ok(false),
            _ => Err(io::Error::other(
                "engine build is active or referenced and cannot be removed",
            )),
        }
    }

    pub(crate) fn remove_checked(
        &self,
        build_id: &str,
        command: Option<(u64, &str)>,
    ) -> io::Result<Removal> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("engine registry lock poisoned"))?;
        if let Some((_, id)) = command
            && state
                .completed_removals
                .get(id)
                .is_some_and(|target| target == build_id)
        {
            return Ok(Removal::Removed);
        }
        let Some(build) = state.builds.get(build_id).cloned() else {
            return Ok(Removal::Missing);
        };
        if let Some((revision, _)) = command
            && revision != build.removal_revision()
        {
            return Ok(Removal::Stale(build.removal_revision()));
        }
        let active = state.active.values().any(|id| id == build_id);
        let in_rollback = state
            .rollback
            .values()
            .any(|history| history.iter().any(|id| id == build_id));
        if active || in_rollback || !build.references.is_empty() {
            return Ok(Removal::InUse);
        }
        let previous = state.clone();
        state.builds.remove(build_id);
        if let Some((_, id)) = command {
            state.completed_removals.insert(id.into(), build_id.into());
        }
        if let Err(error) = self.persist(&state) {
            *state = previous;
            return Err(error);
        }
        drop(state);
        // Registry removal commits first. A crash or filesystem error here can
        // leave only an unreferenced orphan tree, never a live dangling record.
        let _ = fs::remove_dir_all(self.root.join(build.directory()));
        Ok(Removal::Removed)
    }

    pub(crate) fn forget_removal(&self, id: &str) -> io::Result<()> {
        let mut state = self
            .state
            .lock()
            .map_err(|_| io::Error::other("engine registry lock poisoned"))?;
        if state.completed_removals.contains_key(id) || state.completed_selections.contains_key(id)
        {
            let mut next = state.clone();
            next.completed_removals.remove(id);
            next.completed_selections.remove(id);
            self.persist(&next)?;
            *state = next;
        }
        Ok(())
    }

    fn verify_files(&self, build: &InstalledBuild) -> io::Result<()> {
        let root_path = self.root.join(build.directory());
        let root_meta = fs::symlink_metadata(&root_path)?;
        if !root_meta.is_dir() || root_meta.file_type().is_symlink() {
            return Err(io::Error::other("engine build directory is unsafe"));
        }
        let root = fs::canonicalize(root_path)?;
        if !root.starts_with(&self.root) {
            return Err(io::Error::other("engine build path escaped managed root"));
        }
        validate_relative_path(&build.executable)?;
        let executable = root.join(&build.executable);
        let executable_meta = fs::symlink_metadata(&executable)?;
        if fs::canonicalize(&executable)? != executable
            || !executable_meta.is_file()
            || executable_meta.file_type().is_symlink()
            || hex(&hash_file(&executable)?) != build.executable_sha256
        {
            return Err(io::Error::other("installed engine executable changed"));
        }
        for (relative, expected) in &build.companions {
            validate_relative_path(relative)?;
            let path = root.join(relative);
            if fs::canonicalize(&path)? != path
                || crate::engine_evidence::hash_companion(&path)?.to_hex() != *expected
            {
                return Err(io::Error::other("installed engine companion changed"));
            }
        }
        Ok(())
    }

    fn persist(&self, state: &State) -> io::Result<()> {
        let bytes = serde_json::to_vec(state)
            .map_err(|_| io::Error::other("could not encode engine registry"))?;
        if bytes.len() as u64 > MAX_STATE_BYTES {
            return Err(io::Error::other("engine registry exceeds size limit"));
        }
        let mut random = [0; 8];
        getrandom::fill(&mut random).map_err(|_| io::Error::other("random source unavailable"))?;
        let temp = self
            .root
            .join(format!(".engine-state-{}.tmp", hex(&random)));
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temp)?;
        let result = (|| {
            file.write_all(&bytes)?;
            file.sync_all()?;
            drop(file);
            fs::rename(&temp, self.root.join(STATE_FILE))?;
            // Rename is the publication point. Never undo the tree after
            // this point, even if the directory flush is unavailable.
            let _ = sync_directory(&self.root);
            Ok(())
        })();
        if result.is_err() {
            let _ = fs::remove_file(temp);
        }
        result
    }
}

fn select_build(state: &mut State, build: &InstalledBuild, job: Option<&str>) {
    if let Some(old) = state
        .active
        .insert(build.engine_family.clone(), build.build_id.clone())
        && old != build.build_id
    {
        state
            .rollback
            .entry(build.engine_family.clone())
            .or_default()
            .push(old);
    }
    if let Some(job) = job {
        state
            .completed_installs
            .insert(job.into(), build.build_id.clone());
    }
}

fn is_hex_name(value: &str, prefix: &str, digits: usize) -> bool {
    value.strip_prefix(prefix).is_some_and(|suffix| {
        suffix.len() == digits && suffix.bytes().all(|byte| byte.is_ascii_hexdigit())
    })
}

fn validate_state(state: &State) -> io::Result<()> {
    let mut directories = BTreeSet::new();
    for (id, build) in &state.builds {
        if id != &build.build_id
            || !id.starts_with("engine-")
            || id.len() != 71
            || !id[7..].bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            return Err(io::Error::other("invalid engine build identifier"));
        }
        if build
            .directory
            .as_deref()
            .is_some_and(|dir| !is_hex_name(dir, ".build-", 32))
        {
            return Err(io::Error::other("invalid engine storage directory"));
        }
        if !directories.insert(build.directory()) {
            return Err(io::Error::other("engine builds share a storage directory"));
        }
        validate_relative_path(&build.executable)?;
        for path in build.companions.keys() {
            validate_relative_path(path)?;
        }
    }
    for (family, id) in &state.active {
        if state
            .builds
            .get(id)
            .map(|build| build.engine_family.as_str())
            != Some(family)
        {
            return Err(io::Error::other("invalid active engine selection"));
        }
    }
    for (family, history) in &state.rollback {
        if history.iter().any(|id| {
            state
                .builds
                .get(id)
                .map(|build| build.engine_family.as_str())
                != Some(family)
        }) {
            return Err(io::Error::other("invalid engine rollback chain"));
        }
    }
    Ok(())
}

fn validate_reference(reference: &str) -> io::Result<()> {
    if reference.is_empty()
        || reference.len() > 256
        || !reference
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b'_' | b'.' | b':'))
    {
        return Err(io::Error::other("invalid engine reference"));
    }
    Ok(())
}

fn validate_relative_path(path: &str) -> io::Result<()> {
    let path = Path::new(path);
    if path.as_os_str().is_empty()
        || path.is_absolute()
        || path
            .components()
            .any(|component| !matches!(component, std::path::Component::Normal(_)))
    {
        return Err(io::Error::other("invalid engine-relative path"));
    }
    Ok(())
}

fn build_id(
    recipe: &EngineRecipe,
    package_sha256: &str,
    executable_sha256: &str,
    companions: &BTreeMap<String, String>,
) -> String {
    let mut hasher = Sha256::new();
    for part in [
        recipe.engine_family.as_bytes(),
        recipe.source.id().as_bytes(),
        recipe.release.as_bytes(),
        recipe.platform.target().as_bytes(),
        recipe.backend.id().as_bytes(),
        package_sha256.as_bytes(),
        executable_sha256.as_bytes(),
    ] {
        hasher.update((part.len() as u64).to_be_bytes());
        hasher.update(part);
    }
    for (path, digest) in companions {
        hasher.update((path.len() as u64).to_be_bytes());
        hasher.update(path.as_bytes());
        hasher.update(digest.as_bytes());
    }
    format!("engine-{}", hex(&hasher.finalize()))
}

fn path_string(path: &Path) -> io::Result<String> {
    path.to_str()
        .map(str::to_owned)
        .ok_or_else(|| io::Error::other("engine path is not UTF-8"))
}

fn hash_file(path: &Path) -> io::Result<[u8; 32]> {
    let mut file = File::open(path)?;
    let mut hasher = Sha256::new();
    let mut buffer = [0; 64 * 1024];
    loop {
        let read = std::io::Read::read(&mut file, &mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hasher.finalize().into())
}

fn hex(bytes: &[u8]) -> String {
    const HEX: &[u8; 16] = b"0123456789abcdef";
    let mut result = String::with_capacity(bytes.len() * 2);
    for byte in bytes {
        result.push(HEX[(byte >> 4) as usize] as char);
        result.push(HEX[(byte & 0x0f) as usize] as char);
    }
    result
}

pub(crate) fn sync_directory(path: &Path) -> io::Result<()> {
    #[cfg(unix)]
    File::open(path)?.sync_all()?;
    // Windows cannot open a directory through std::fs::File without additional
    // flags. The state file itself has already been flushed before replacement.
    #[cfg(not(unix))]
    let _ = path;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use menagerie_core::engine_catalog::{Backend, EngineSourceId, Platform};
    use tempfile::tempdir;

    fn recipe(release: &str) -> EngineRecipe {
        EngineRecipe {
            source: EngineSourceId::LlamaCpp,
            engine_family: "llama.cpp",
            release: release.into(),
            platform: Platform::LinuxX64,
            backend: Backend::Cpu,
            archive_format: "tar.gz",
            requirements: "synthetic fixture".into(),
            assets: Vec::new(),
        }
    }

    fn stage(root: &Path, name: &str, bytes: &[u8]) -> (PathBuf, VerifiedExecutable) {
        let staging = root.join(format!(".stage-{name}"));
        fs::create_dir(&staging).unwrap();
        let executable = staging.join("llama-server");
        fs::write(&executable, bytes).unwrap();
        let digest = Sha256::digest(bytes).into();
        (
            staging,
            VerifiedExecutable {
                path: executable,
                version: Some(name.into()),
                advertised_mechanisms: vec!["native_fit".into()],
                executable_sha256: digest,
                companions: Vec::new(),
            },
        )
    }

    #[test]
    fn side_by_side_activation_rollback_and_reference_safe_cleanup() {
        let temp = tempdir().unwrap();
        let root = temp.path().join("engines");
        fs::create_dir(&root).unwrap();
        let store = EngineStore::open(&root).unwrap();
        let (stage_one, verified_one) = stage(&root, "one", b"engine-one");
        let first = store
            .commit_verified(&recipe("b1"), [1; 32], &stage_one, verified_one, None)
            .unwrap();
        assert_eq!(
            store.active("llama.cpp").unwrap().unwrap().build_id,
            first.build_id
        );

        let (stage_two, verified_two) = stage(&root, "two", b"engine-two");
        let second = store
            .commit_verified(&recipe("b2"), [2; 32], &stage_two, verified_two, None)
            .unwrap();
        assert_ne!(first.build_id, second.build_id);
        assert_eq!(
            store.active("llama.cpp").unwrap().unwrap().build_id,
            second.build_id
        );
        store
            .add_reference(&first.build_id, "runtime:test")
            .unwrap();
        assert!(store.remove(&first.build_id).is_err());
        assert_eq!(
            store.rollback("llama.cpp").unwrap().unwrap().build_id,
            first.build_id
        );
        store
            .remove_reference(&first.build_id, "runtime:test")
            .unwrap();
        assert!(store.remove(&first.build_id).is_err());
        fs::remove_file(root.join(second.directory()).join("llama-server")).unwrap();
        assert!(store.remove(&second.build_id).unwrap());
    }

    #[test]
    fn interrupted_removal_replays_without_touching_a_reinstalled_copy() {
        use crate::{
            operations::{Authority, CommandKey, Key},
            registry::{Ledger, Outcome, Registry},
        };

        let temp = tempdir().unwrap();
        let root = temp.path().join("engines");
        let db = temp.path().join("registry");
        let store = EngineStore::open(&root).unwrap();
        let mut registry = Registry::create(&db).unwrap();
        let (staging, checked) = stage(&root, "one", b"engine-one");
        let first = store
            .commit_verified(&recipe("b1"), [1; 32], &staging, checked, None)
            .unwrap();
        let (staging, checked) = stage(&root, "two", b"engine-two");
        store
            .commit_verified(&recipe("b2"), [2; 32], &staging, checked, None)
            .unwrap();
        assert!(
            store
                .discard_rollback("llama.cpp", &first.build_id)
                .unwrap()
        );
        let command = CommandKey {
            authority: Authority {
                principal: "fixture-owner".into(),
                grant_generation: 1,
            },
            key: Key::parse("m1.1760000000000.00000000-0000-4000-8000-000000000001").unwrap(),
            binding: [3; 32],
            now_ms: 1_760_000_000_000,
            correlation: "fixture-correlation".into(),
        };
        let (Ledger::Fresh, Some(Outcome::EngineRemovalPending(id))) =
            registry.begin_engine_removal(&command).unwrap()
        else {
            panic!("fresh receipt was not persisted");
        };
        let old_revision = first.removal_revision();
        assert_eq!(
            store
                .remove_checked(&first.build_id, Some((old_revision, &id)))
                .unwrap(),
            Removal::Removed
        );
        // Simulate exit after the engine registry commits but before the
        // management receipt is finalized.
        drop(store);
        drop(registry);
        let store = EngineStore::open(&root).unwrap();
        let mut registry = Registry::resume(&db).unwrap();
        let (Ledger::Replay(Outcome::EngineRemovalPending(pending), _), None) =
            registry.begin_engine_removal(&command).unwrap()
        else {
            panic!("pending receipt was lost");
        };
        assert_eq!(pending, id);
        let (staging, checked) = stage(&root, "reinstalled", b"engine-one");
        let replacement = store
            .commit_verified(&recipe("b1"), [1; 32], &staging, checked, None)
            .unwrap();
        assert_eq!(replacement.build_id, first.build_id);
        assert_ne!(replacement.removal_revision(), old_revision);
        assert_eq!(
            store
                .remove_checked(&first.build_id, Some((old_revision, &id)))
                .unwrap(),
            Removal::Removed
        );
        assert!(root.join(replacement.directory()).is_dir());
        assert_eq!(store.get(&first.build_id).unwrap(), Some(replacement));
        registry
            .finish_engine_removal(&command, &id, Outcome::EngineRemoved)
            .unwrap();
        store.forget_removal(&id).unwrap();
        assert!(matches!(
            registry.begin_engine_removal(&command).unwrap(),
            (Ledger::Replay(Outcome::EngineRemoved, _), None)
        ));
    }

    #[test]
    fn changed_build_bytes_reject_activation_and_restart_keeps_current_selection() {
        let temp = tempdir().unwrap();
        let root = temp.path().join("engines");
        fs::create_dir(&root).unwrap();
        let store = EngineStore::open(&root).unwrap();
        let (staging, verified) = stage(&root, "one", b"engine-one");
        let build = store
            .commit_verified(&recipe("b1"), [1; 32], &staging, verified, None)
            .unwrap();
        fs::write(
            root.join(build.directory()).join("llama-server"),
            b"replaced",
        )
        .unwrap();
        assert!(store.activate(&build.build_id).is_err());
        assert_eq!(
            store.active("llama.cpp").unwrap().unwrap().build_id,
            build.build_id
        );
        drop(store);
        let reopened = EngineStore::open(root).unwrap();
        assert_eq!(
            reopened.active("llama.cpp").unwrap().unwrap().build_id,
            build.build_id
        );
    }
}
