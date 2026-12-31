//! Extraction primitives for pinned engine release archives.

use std::{
    collections::BTreeSet,
    fs::{self, File, OpenOptions},
    io::{self, Write},
    path::{Component, Path, PathBuf},
};

use flate2::read::GzDecoder;
use menagerie_core::{engine_catalog::AssetRecipe, runtime_protocol::RuntimeProtocol};
use sha2::{Digest, Sha256};
use tar::Archive as TarArchive;
use tokio::io::AsyncWriteExt;
use zip::ZipArchive;

const MAX_ARCHIVE_ENTRIES: usize = 20_000;
const MAX_EXPANDED_BYTES: u64 = 12 * 1024 * 1024 * 1024;
const MAX_ARCHIVE_BYTES: u64 = 8 * 1024 * 1024 * 1024;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct VerifiedExecutable {
    pub path: PathBuf,
    pub version: Option<String>,
    pub advertised_mechanisms: Vec<String>,
    pub executable_sha256: [u8; 32],
    pub companions: Vec<(PathBuf, [u8; 32])>,
}

/// Find exactly one expected executable in an extracted tree, make it
/// executable on Unix, then probe it with the adapter's fixed argument vector.
pub async fn verify_executable(
    root: &Path,
    expected_name: &str,
    protocol: RuntimeProtocol,
    timeout: std::time::Duration,
) -> io::Result<VerifiedExecutable> {
    let mut matches = Vec::new();
    let mut directories = vec![root.to_owned()];
    let root = fs::canonicalize(root)?;
    while let Some(directory) = directories.pop() {
        for entry in fs::read_dir(&directory)? {
            let entry = entry?;
            let metadata = fs::symlink_metadata(entry.path())?;
            if metadata.file_type().is_symlink() {
                return Err(archive_error(
                    "engine installation contains a symbolic link",
                ));
            }
            if metadata.is_dir() {
                directories.push(entry.path());
            } else if metadata.is_file() && entry.file_name() == expected_name {
                matches.push(entry.path());
            }
        }
    }
    if matches.len() != 1 {
        return Err(archive_error(
            "engine release must contain exactly one expected executable",
        ));
    }
    let path = fs::canonicalize(matches.pop().expect("one match"))?;
    if !path.starts_with(&root) {
        return Err(archive_error("engine executable escapes installation root"));
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mut permissions = fs::metadata(&path)?.permissions();
        permissions.set_mode((permissions.mode() & 0o755) | 0o100);
        fs::set_permissions(&path, permissions)?;
    }
    #[cfg(windows)]
    if !fs::metadata(&path)?.is_file() {
        return Err(archive_error("engine executable is not a regular file"));
    }
    let result = crate::runtime_probe::probe(&path, protocol, timeout).await?;
    let mut advertised_mechanisms = protocol
        .advertised_mechanisms(&result.help)
        .into_iter()
        .filter_map(|(name, supported)| supported.then_some(name.to_owned()))
        .collect::<Vec<_>>();
    advertised_mechanisms.extend(
        protocol
            .advertised_features(&result.help)
            .into_iter()
            .map(|(name, _)| format!("feature:{name}")),
    );
    advertised_mechanisms.sort();
    advertised_mechanisms.dedup();
    if protocol.family == menagerie_core::runtime_protocol::RuntimeFamily::Vllm {
        let environment = root.join("python-env");
        return Ok(VerifiedExecutable {
            executable_sha256: hash_file(&path)?,
            path,
            version: result.version,
            advertised_mechanisms,
            companions: vec![(
                environment.clone(),
                crate::engine_evidence::hash_companion(&environment)?.0,
            )],
        });
    }
    let executable_path = path.clone();
    let mut companions = Vec::new();
    let mut pending = vec![root.clone()];
    while let Some(directory) = pending.pop() {
        for entry in fs::read_dir(directory)? {
            let entry = entry?;
            let path = entry.path();
            let metadata = fs::symlink_metadata(&path)?;
            if metadata.is_dir() && !metadata.file_type().is_symlink() {
                pending.push(path);
            } else if metadata.is_file() && is_runtime_companion(&path) && path != executable_path {
                companions.push((path.clone(), hash_file(&path)?));
            }
        }
    }
    companions.sort_by(|left, right| left.0.cmp(&right.0));
    Ok(VerifiedExecutable {
        executable_sha256: hash_file(&path)?,
        path,
        version: result.version,
        advertised_mechanisms,
        companions,
    })
}

fn is_runtime_companion(path: &Path) -> bool {
    let name = path
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or("");
    name.contains(".so") || name.ends_with(".dll") || name.ends_with(".dylib")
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

/// Downloads one catalog-pinned asset to a new file, verifies exact size and
/// SHA-256, and removes partial output if the future is cancelled or fails.
pub async fn download_verified(
    client: &reqwest::Client,
    asset: &AssetRecipe,
    destination: &Path,
) -> io::Result<()> {
    download_verified_with_policy(client, asset, destination, false).await
}

pub(crate) async fn download_verified_with_policy(
    client: &reqwest::Client,
    asset: &AssetRecipe,
    destination: &Path,
    allow_loopback_http: bool,
) -> io::Result<()> {
    if asset.size == 0 || asset.size > MAX_ARCHIVE_BYTES {
        return Err(archive_error("engine asset exceeds download limits"));
    }
    validate_download_url(&asset.url, allow_loopback_http)?;
    let mut response = client
        .get(&asset.url)
        .timeout(std::time::Duration::from_secs(120))
        .send()
        .await
        .map_err(network_error)?
        .error_for_status()
        .map_err(network_error)?;
    validate_response_url(response.url(), allow_loopback_http)?;
    if response
        .content_length()
        .is_some_and(|length| length != asset.size)
    {
        return Err(archive_error("engine asset size differs from catalog"));
    }
    let mut partial = PartialFile::create(destination)?;
    let mut hasher = Sha256::new();
    let mut received = 0_u64;
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        received = received
            .checked_add(chunk.len() as u64)
            .ok_or_else(|| archive_error("engine download size overflow"))?;
        if received > asset.size {
            return Err(archive_error("engine download exceeds catalog size"));
        }
        partial.file.write_all(&chunk).await?;
        hasher.update(&chunk);
    }
    if received != asset.size || <[u8; 32]>::from(hasher.finalize()) != asset.sha256 {
        return Err(archive_error(
            "engine download failed SHA-256 or size verification",
        ));
    }
    partial.file.sync_all().await?;
    partial.keep = true;
    Ok(())
}

fn validate_download_url(url: &str, allow_loopback_http: bool) -> io::Result<()> {
    let url = reqwest::Url::parse(url).map_err(|_| archive_error("invalid engine asset URL"))?;
    validate_response_url(&url, allow_loopback_http)
}

pub(crate) fn validate_response_url(
    url: &reqwest::Url,
    allow_loopback_http: bool,
) -> io::Result<()> {
    let approved = url.scheme() == "https"
        && url.port().is_none()
        && url.username().is_empty()
        && url.password().is_none()
        && matches!(
            url.host_str(),
            Some("github.com")
                | Some("release-assets.githubusercontent.com")
                | Some("objects.githubusercontent.com")
        );
    let loopback = allow_loopback_http
        && url.scheme() == "http"
        && url.port().is_some()
        && url
            .host_str()
            .is_some_and(|host| host == "127.0.0.1" || host == "localhost" || host == "[::1]");
    if !approved && !loopback {
        return Err(archive_error("engine asset URL is outside approved hosts"));
    }
    Ok(())
}

fn network_error(error: reqwest::Error) -> io::Error {
    io::Error::other(format!("engine asset download failed: {error}"))
}

struct PartialFile {
    path: PathBuf,
    file: tokio::fs::File,
    keep: bool,
}

impl PartialFile {
    fn create(path: &Path) -> io::Result<Self> {
        let file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(path)?;
        Ok(Self {
            path: path.to_owned(),
            file: tokio::fs::File::from_std(file),
            keep: false,
        })
    }
}

impl Drop for PartialFile {
    fn drop(&mut self) {
        if !self.keep {
            let _ = std::fs::remove_file(&self.path);
        }
    }
}

/// Extract only regular files and directories into a new private directory.
/// Symlinks, hard links, special files, traversal, collisions and oversized
/// archives are rejected before any member is written.
pub fn extract_archive(archive: &Path, destination: &Path, format: &str) -> io::Result<()> {
    if destination.exists() {
        return Err(io::Error::new(
            io::ErrorKind::AlreadyExists,
            "engine extraction destination already exists",
        ));
    }
    fs::create_dir(destination)?;
    let result = extract_archive_into(archive, destination, format);
    if result.is_err() {
        let _ = fs::remove_dir_all(destination);
    }
    result
}

/// Extract an additional archive into a staging directory. Directories may be
/// shared by companion packages; files may not collide or overwrite.
pub fn extract_archive_into(archive: &Path, destination: &Path, format: &str) -> io::Result<()> {
    let metadata = fs::symlink_metadata(destination)?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err(archive_error(
            "engine staging destination is not a directory",
        ));
    }
    match format {
        "tar.gz" => extract_tar_gz(archive, destination),
        "zip" => extract_zip(archive, destination),
        _ => Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "unsupported engine archive format",
        )),
    }
}

fn extract_tar_gz(archive_path: &Path, destination: &Path) -> io::Result<()> {
    {
        let file = File::open(archive_path)?;
        let mut archive = TarArchive::new(GzDecoder::new(file));
        let mut entries = archive.entries()?;
        let mut seen = BTreeSet::new();
        let mut total = 0_u64;
        let mut count = 0;
        for entry in &mut entries {
            let entry = entry?;
            count += 1;
            if count > MAX_ARCHIVE_ENTRIES {
                return Err(archive_error("engine archive has too many entries"));
            }
            let path = entry.path()?.into_owned();
            validate_member_path(&path, &mut seen)?;
            reject_existing_non_directory(
                destination,
                &path,
                entry.header().entry_type().is_dir(),
            )?;
            let kind = entry.header().entry_type();
            if !(kind.is_dir() || kind.is_file() || kind.is_contiguous()) {
                return Err(archive_error(
                    "engine archive contains a link or special file",
                ));
            }
            if kind.is_file() || kind.is_contiguous() {
                total = total
                    .checked_add(entry.size())
                    .ok_or_else(|| archive_error("engine expanded size overflow"))?;
                if total > MAX_EXPANDED_BYTES {
                    return Err(archive_error("engine archive exceeds extraction limit"));
                }
            }
        }
    }

    let file = File::open(archive_path)?;
    let mut archive = TarArchive::new(GzDecoder::new(file));
    for entry in archive.entries()? {
        let mut entry = entry?;
        let path = entry.path()?.into_owned();
        let target = safe_target(destination, &path)?;
        let kind = entry.header().entry_type();
        if kind.is_dir() {
            fs::create_dir_all(&target)?;
            continue;
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)?;
        io::copy(&mut entry, &mut output)?;
        output.flush()?;
        #[cfg(unix)]
        if let Ok(mode) = entry.header().mode() {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&target, fs::Permissions::from_mode(mode & 0o755))?;
        }
    }
    Ok(())
}

fn extract_zip(archive_path: &Path, destination: &Path) -> io::Result<()> {
    let file = File::open(archive_path)?;
    let mut archive = ZipArchive::new(file).map_err(zip_error)?;
    validate_zip(&mut archive, Some(destination))?;
    for index in 0..archive.len() {
        let mut file = archive.by_index(index).map_err(zip_error)?;
        let path = PathBuf::from(
            std::str::from_utf8(file.name_raw())
                .map_err(|_| archive_error("engine archive path is not UTF-8"))?,
        );
        let target = safe_target(destination, &path)?;
        if file.is_dir() {
            fs::create_dir_all(&target)?;
            continue;
        }
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        let mut output = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&target)?;
        io::copy(&mut file, &mut output)?;
        output.flush()?;
        #[cfg(unix)]
        if let Some(mode) = file.unix_mode() {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&target, fs::Permissions::from_mode(mode & 0o755))?;
        }
    }
    Ok(())
}

pub(crate) fn validate_wheel(path: &Path) -> io::Result<()> {
    validate_zip(
        &mut ZipArchive::new(File::open(path)?).map_err(zip_error)?,
        None,
    )
}

fn validate_zip(archive: &mut ZipArchive<File>, destination: Option<&Path>) -> io::Result<()> {
    if archive.len() > MAX_ARCHIVE_ENTRIES {
        return Err(archive_error("engine archive has too many entries"));
    }
    let mut seen = BTreeSet::new();
    let mut total = 0_u64;
    for index in 0..archive.len() {
        let file = archive.by_index(index).map_err(zip_error)?;
        let raw = std::str::from_utf8(file.name_raw())
            .map_err(|_| archive_error("engine archive path is not UTF-8"))?;
        let path = Path::new(raw);
        validate_member_path(path, &mut seen)?;
        if let Some(destination) = destination {
            reject_existing_non_directory(destination, path, file.is_dir())?;
        }
        if file.is_symlink() || !(file.is_dir() || file.is_file()) {
            return Err(archive_error(
                "engine archive contains a link or special file",
            ));
        }
        if file.is_file() {
            total = total
                .checked_add(file.size())
                .ok_or_else(|| archive_error("engine expanded size overflow"))?;
            if total > MAX_EXPANDED_BYTES {
                return Err(archive_error("engine archive exceeds extraction limit"));
            }
        }
    }
    Ok(())
}

fn validate_member_path(path: &Path, seen: &mut BTreeSet<String>) -> io::Result<()> {
    let text = path
        .to_str()
        .ok_or_else(|| archive_error("engine archive path is not UTF-8"))?;
    if text.is_empty()
        || text.starts_with('/')
        || text.starts_with('\\')
        || text.contains('\\')
        || text.bytes().any(|byte| byte < 0x20 || byte == 0x7f)
    {
        return Err(archive_error("engine archive contains an unsafe path"));
    }
    let mut normalized = Vec::new();
    for component in path.components() {
        let Component::Normal(part) = component else {
            return Err(archive_error("engine archive path escapes its root"));
        };
        let part = part
            .to_str()
            .ok_or_else(|| archive_error("engine archive path is not UTF-8"))?;
        let stem = part.split('.').next().unwrap_or(part);
        if part.contains(':')
            || part.ends_with([' ', '.'])
            || matches!(
                stem.to_ascii_uppercase().as_str(),
                "CON"
                    | "PRN"
                    | "AUX"
                    | "NUL"
                    | "COM1"
                    | "COM2"
                    | "COM3"
                    | "COM4"
                    | "COM5"
                    | "COM6"
                    | "COM7"
                    | "COM8"
                    | "COM9"
                    | "LPT1"
                    | "LPT2"
                    | "LPT3"
                    | "LPT4"
                    | "LPT5"
                    | "LPT6"
                    | "LPT7"
                    | "LPT8"
                    | "LPT9"
            )
        {
            return Err(archive_error("engine archive contains an unsafe path"));
        }
        normalized.push(part.to_ascii_lowercase());
    }
    if normalized.is_empty() || !seen.insert(normalized.join("/")) {
        return Err(archive_error("engine archive contains colliding paths"));
    }
    Ok(())
}

fn safe_target(destination: &Path, member: &Path) -> io::Result<PathBuf> {
    let mut target = destination.to_owned();
    for component in member.components() {
        match component {
            Component::Normal(part) => target.push(part),
            _ => return Err(archive_error("engine archive path escapes its root")),
        }
    }
    if !target.starts_with(destination) {
        return Err(archive_error("engine archive path escapes its root"));
    }
    Ok(target)
}

fn reject_existing_non_directory(
    destination: &Path,
    member: &Path,
    is_dir: bool,
) -> io::Result<()> {
    let target = safe_target(destination, member)?;
    match fs::symlink_metadata(target) {
        Ok(metadata) if is_dir && metadata.is_dir() && !metadata.file_type().is_symlink() => Ok(()),
        Ok(_) => Err(archive_error("engine archives contain colliding paths")),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

fn archive_error(message: &str) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, message)
}

fn zip_error(error: zip::result::ZipError) -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, error)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::test_asset_server::{serve_asset, write_response};
    use flate2::{Compression, write::GzEncoder};
    use menagerie_core::engine_catalog::AssetRecipe;
    use sha2::{Digest, Sha256};
    use std::{io::Cursor, time::Duration};
    use tar::{Builder, Header};
    use tempfile::tempdir;
    use zip::{ZipWriter, write::SimpleFileOptions};

    fn tar_fixture(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let encoder = GzEncoder::new(Vec::new(), Compression::default());
        let mut archive = Builder::new(encoder);
        for (name, content) in entries {
            let mut header = Header::new_gnu();
            header.set_path(name).unwrap();
            header.set_size(content.len() as u64);
            header.set_mode(0o755);
            header.set_cksum();
            archive
                .append(&header, Cursor::new(content.to_vec()))
                .unwrap();
        }
        archive.into_inner().unwrap().finish().unwrap()
    }

    fn escaping_tar_fixture() -> Vec<u8> {
        let encoder = GzEncoder::new(Vec::new(), Compression::default());
        let mut archive = Builder::new(encoder);
        let mut header = Header::new_gnu();
        let name = b"../escape";
        header.as_mut_bytes()[..name.len()].copy_from_slice(name);
        header.set_size(3);
        header.set_mode(0o644);
        header.set_cksum();
        archive.append(&header, Cursor::new(b"bad")).unwrap();
        archive.into_inner().unwrap().finish().unwrap()
    }

    fn zip_fixture(entries: &[(&str, &[u8])]) -> Vec<u8> {
        let cursor = Cursor::new(Vec::new());
        let mut archive = ZipWriter::new(cursor);
        for (name, content) in entries {
            archive
                .start_file(*name, SimpleFileOptions::default())
                .unwrap();
            archive.write_all(content).unwrap();
        }
        archive.finish().unwrap().into_inner()
    }

    fn recipe(url: String, bytes: &[u8]) -> AssetRecipe {
        AssetRecipe {
            name: "fixture.tar.gz".into(),
            url,
            sha256: Sha256::digest(bytes).into(),
            size: bytes.len() as u64,
        }
    }

    #[tokio::test]
    async fn pinned_download_requires_exact_digest_and_size() {
        let temp = tempdir().unwrap();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let url = serve_asset(b"fixture archive".to_vec()).await;
        let destination = temp.path().join("asset");
        download_verified_with_policy(
            &client,
            &recipe(url, b"fixture archive"),
            &destination,
            true,
        )
        .await
        .unwrap();
        assert_eq!(fs::read(destination).unwrap(), b"fixture archive");

        for (bytes, error) in [
            (
                &b"tampered"[..],
                "engine download failed SHA-256 or size verification",
            ),
            (&b"short"[..], "engine asset size differs from catalog"),
        ] {
            let url = serve_asset(bytes.to_vec()).await;
            let destination = temp.path().join("bad-asset");
            let rejected = download_verified_with_policy(
                &client,
                &recipe(url, b"expected"),
                &destination,
                true,
            )
            .await
            .unwrap_err();
            assert_eq!(rejected.to_string(), error);
            assert!(!destination.exists());
        }
    }

    #[tokio::test]
    async fn cancelled_download_removes_partial_file() {
        let temp = tempdir().unwrap();
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}/asset", listener.local_addr().unwrap());
        let (release, hold) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (mut socket, _) = listener.accept().await.unwrap();
            write_response(&mut socket, b"partial".len(), b"par").await;
            hold.await.unwrap();
        });
        let destination = temp.path().join("cancelled");
        let output = destination.clone();
        let client = reqwest::Client::builder().no_proxy().build().unwrap();
        let pinned = recipe(url, b"partial");
        let task = tokio::spawn(async move {
            download_verified_with_policy(&client, &pinned, &destination, true).await
        });
        tokio::time::timeout(Duration::from_secs(5), async {
            while !output.exists() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("download did not create partial output");
        task.abort();
        assert!(task.await.unwrap_err().is_cancelled());
        assert!(!output.exists());
        release.send(()).unwrap();
        server.await.unwrap();
    }

    #[cfg(unix)]
    fn executable(path: &Path) {
        use std::os::unix::fs::PermissionsExt;
        fs::write(path, "#!/bin/sh\necho '--device --models-preset'\n").unwrap();
        fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn executable_verification_hashes_bytes_and_captures_help_flags() {
        use menagerie_core::runtime_protocol::{RuntimeFamily, RuntimeProtocol};
        let temp = tempdir().unwrap();
        let path = temp.path().join("llama-server");
        executable(&path);
        fs::write(temp.path().join("libengine.so"), b"companion").unwrap();
        let verified = verify_executable(
            temp.path(),
            "llama-server",
            RuntimeProtocol::for_family(RuntimeFamily::LlamaCpp),
            std::time::Duration::from_secs(1),
        )
        .await
        .unwrap();
        assert_eq!(verified.path, fs::canonicalize(path).unwrap());
        assert!(
            verified
                .advertised_mechanisms
                .contains(&"device_selection".into())
        );
        assert_eq!(verified.companions.len(), 1);
        let expected: [u8; 32] = Sha256::digest(b"companion").into();
        assert_eq!(verified.companions[0].1, expected);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn multiple_expected_executables_refuse_ambiguous_activation() {
        use menagerie_core::runtime_protocol::{RuntimeFamily, RuntimeProtocol};
        let temp = tempdir().unwrap();
        let subdir = temp.path().join("nested");
        fs::create_dir(&subdir).unwrap();
        executable(&temp.path().join("llama-server"));
        executable(&subdir.join("llama-server"));
        assert!(
            verify_executable(
                temp.path(),
                "llama-server",
                RuntimeProtocol::for_family(RuntimeFamily::LlamaCpp),
                std::time::Duration::from_secs(1)
            )
            .await
            .is_err()
        );
    }

    #[test]
    fn extracts_regular_archive_files_and_preserves_executable_mode() {
        let temp = tempdir().unwrap();
        let archive = temp.path().join("engine.tar.gz");
        let destination = temp.path().join("stage");
        fs::write(&archive, tar_fixture(&[("bin/llama-server", b"engine")])).unwrap();
        extract_archive(&archive, &destination, "tar.gz").unwrap();
        assert_eq!(
            fs::read(destination.join("bin/llama-server")).unwrap(),
            b"engine"
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_ne!(
                fs::metadata(destination.join("bin/llama-server"))
                    .unwrap()
                    .permissions()
                    .mode()
                    & 0o111,
                0
            );
        }
    }

    #[test]
    fn companion_archives_merge_shared_directories_without_overwriting_files() {
        let temp = tempdir().unwrap();
        let first = temp.path().join("runtime.tar.gz");
        let second = temp.path().join("companion.tar.gz");
        let destination = temp.path().join("stage");
        fs::write(&first, tar_fixture(&[("lib/libengine.so", b"runtime")])).unwrap();
        fs::write(&second, tar_fixture(&[("lib/libcuda.so", b"companion")])).unwrap();
        fs::create_dir(&destination).unwrap();
        extract_archive_into(&first, &destination, "tar.gz").unwrap();
        extract_archive_into(&second, &destination, "tar.gz").unwrap();
        assert_eq!(
            fs::read(destination.join("lib/libengine.so")).unwrap(),
            b"runtime"
        );
        assert_eq!(
            fs::read(destination.join("lib/libcuda.so")).unwrap(),
            b"companion"
        );
    }

    #[test]
    fn rejects_tar_traversal_and_zip_collisions_before_extraction() {
        for (format, bytes) in [
            ("tar.gz", escaping_tar_fixture()),
            (
                "zip",
                zip_fixture(&[("bin/engine", b"one"), ("BIN/ENGINE", b"two")]),
            ),
        ] {
            let temp = tempdir().unwrap();
            let archive = temp.path().join("archive");
            let destination = temp.path().join("stage");
            fs::write(&archive, bytes).unwrap();
            assert!(extract_archive(&archive, &destination, format).is_err());
            assert!(!destination.exists());
        }
    }
}
