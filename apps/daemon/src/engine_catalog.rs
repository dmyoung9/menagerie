//! Bounded discovery from the explicitly approved upstream release catalogs.

use menagerie_core::engine_catalog::{
    CudaSupport, EngineRecipe, EngineSourceId, Platform, Release, ReleaseAsset, release_recipes,
};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::io;

const MAX_CATALOG_BYTES: usize = 8 * 1024 * 1024;
const MAX_RELEASES: usize = 50;
const MAX_ASSETS: usize = 200;

pub async fn discover(
    client: &reqwest::Client,
    source: EngineSourceId,
    platform: Platform,
    cuda: CudaSupport,
) -> io::Result<Vec<EngineRecipe>> {
    let url = format!(
        "https://api.github.com/repos/{}/releases?per_page={MAX_RELEASES}",
        source.repository()
    );
    let mut response = client
        .get(url)
        .header(reqwest::header::USER_AGENT, "Menagerie/4")
        .header(reqwest::header::ACCEPT, "application/vnd.github+json")
        .send()
        .await
        .map_err(network_error)?
        .error_for_status()
        .map_err(network_error)?;
    let mut body = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(network_error)? {
        if body.len().saturating_add(chunk.len()) > MAX_CATALOG_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "engine release catalog exceeds 8 MiB",
            ));
        }
        body.extend_from_slice(&chunk);
    }
    let document: Value = serde_json::from_slice(&body).map_err(invalid_catalog)?;
    let releases = parse_releases(source, &document)?;
    Ok(release_recipes(source, &releases, platform, cuda))
}

fn parse_releases(source: EngineSourceId, document: &Value) -> io::Result<Vec<Release>> {
    let rows = document
        .as_array()
        .ok_or_else(|| invalid_catalog("release response is not an array"))?;
    let mut releases = Vec::with_capacity(rows.len().min(MAX_RELEASES));
    for row in rows.iter().take(MAX_RELEASES) {
        let tag = string_field(row, "tag_name")?;
        let assets = row["assets"]
            .as_array()
            .ok_or_else(|| invalid_catalog("release assets are missing"))?;
        if assets.len() > MAX_ASSETS {
            return Err(invalid_catalog("release has too many assets"));
        }
        let mut parsed_assets = Vec::with_capacity(assets.len());
        for asset in assets {
            let name = string_field(asset, "name")?;
            let url = string_field(asset, "browser_download_url")?;
            if !approved_asset_url(source, &tag, &name, &url) {
                continue;
            }
            let size = asset["size"]
                .as_u64()
                .ok_or_else(|| invalid_catalog("release asset size is invalid"))?;
            let sha256 = asset["digest"]
                .as_str()
                .and_then(|value| value.strip_prefix("sha256:"))
                .and_then(parse_sha256);
            parsed_assets.push(ReleaseAsset {
                name,
                url,
                sha256,
                size,
            });
        }
        releases.push(Release {
            tag,
            prerelease: row["prerelease"].as_bool().unwrap_or(false),
            draft: row["draft"].as_bool().unwrap_or(false),
            assets: parsed_assets,
        });
    }
    Ok(releases)
}

fn approved_asset_url(source: EngineSourceId, tag: &str, name: &str, url: &str) -> bool {
    let prefix = format!(
        "https://github.com/{}/releases/download/{tag}/",
        source.repository()
    );
    url.starts_with(&prefix)
        && !url[prefix.len()..].contains('/')
        && &url[prefix.len()..] == name
        && !name.is_empty()
        && !name.contains(['/', '\\'])
}

fn string_field(value: &Value, field: &str) -> io::Result<String> {
    value[field]
        .as_str()
        .filter(|value| !value.is_empty())
        .map(str::to_owned)
        .ok_or_else(|| invalid_catalog(format!("release field {field} is missing")))
}

fn parse_sha256(value: &str) -> Option<[u8; 32]> {
    if value.len() != 64 || !value.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let mut digest = [0; 32];
    for (index, byte) in digest.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&value[index * 2..index * 2 + 2], 16).ok()?;
    }
    Some(digest)
}

pub fn recipe_package_digest(recipe: &EngineRecipe) -> [u8; 32] {
    let mut hasher = Sha256::new();
    for asset in &recipe.assets {
        hasher.update((asset.name.len() as u64).to_be_bytes());
        hasher.update(asset.name.as_bytes());
        hasher.update(asset.sha256);
        hasher.update(asset.size.to_be_bytes());
    }
    hasher.finalize().into()
}

pub fn sha256_text(digest: &[u8; 32]) -> String {
    let mut text = String::with_capacity(71);
    text.push_str("sha256:");
    for byte in digest {
        use std::fmt::Write as _;
        let _ = write!(text, "{byte:02x}");
    }
    text
}

fn network_error(error: reqwest::Error) -> io::Error {
    io::Error::other(format!("engine release discovery failed: {error}"))
}

fn invalid_catalog(message: impl ToString) -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        format!("invalid engine release catalog: {}", message.to_string()),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_pinned_assets_from_the_selected_repository_become_recipes() {
        let tag = "b123";
        let name = "llama-b123-bin-ubuntu-x64.tar.gz";
        let url = format!("https://github.com/ggml-org/llama.cpp/releases/download/{tag}/{name}");
        let digest = "11".repeat(32);
        let value = serde_json::json!([{
            "tag_name":tag,
            "prerelease":true,
            "draft":false,
            "assets":[
                {"name":name,"browser_download_url":url,"digest":format!("sha256:{digest}"),"size":12},
                {"name":"llama-b123-bin-ubuntu-cuda-12.8-x64.tar.gz",
                 "browser_download_url":"https://github.com/other/repo/releases/download/b123/fake",
                 "digest":format!("sha256:{digest}"),"size":12}
            ]
        }]);
        let releases = parse_releases(EngineSourceId::LlamaCpp, &value).unwrap();
        let recipes = release_recipes(
            EngineSourceId::LlamaCpp,
            &releases,
            Platform::LinuxX64,
            CudaSupport::from_driver(Platform::LinuxX64, (580, 0, 0)),
        );
        assert_eq!(recipes.len(), 1);
        assert_eq!(recipes[0].backend.id(), "cpu");
        assert_eq!(recipes[0].assets[0].sha256, [0x11; 32]);
    }

    #[test]
    fn malformed_digest_is_never_accepted_as_a_recipe() {
        let value = serde_json::json!([{
            "tag_name":"b123",
            "prerelease":true,
            "draft":false,
            "assets":[{
                "name":"llama-b123-bin-ubuntu-x64.tar.gz",
                "browser_download_url":"https://github.com/ggml-org/llama.cpp/releases/download/b123/llama-b123-bin-ubuntu-x64.tar.gz",
                "digest":"sha256:not-a-digest",
                "size":12
            }]
        }]);
        let releases = parse_releases(EngineSourceId::LlamaCpp, &value).unwrap();
        assert!(
            release_recipes(
                EngineSourceId::LlamaCpp,
                &releases,
                Platform::LinuxX64,
                CudaSupport::default()
            )
            .is_empty()
        );
    }
}
