//! Portable engine source and release-recipe selection.
//!
//! This module consumes release metadata supplied by an adapter. It does not
//! perform network requests or infer compatibility from an engine family.

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum EngineSourceId {
    LlamaCpp,
    Prism,
    Vllm,
}

impl EngineSourceId {
    pub fn parse(id: &str) -> Option<Self> {
        match id {
            "llama.cpp" => Some(Self::LlamaCpp),
            "prism" => Some(Self::Prism),
            "vllm" => Some(Self::Vllm),
            _ => None,
        }
    }

    pub fn id(self) -> &'static str {
        match self {
            Self::LlamaCpp => "llama.cpp",
            Self::Prism => "prism",
            Self::Vllm => "vllm",
        }
    }

    pub fn repository(self) -> &'static str {
        match self {
            Self::LlamaCpp => "ggml-org/llama.cpp",
            Self::Prism => "PrismML-Eng/llama.cpp",
            Self::Vllm => "vllm-project/vllm",
        }
    }

    pub fn engine_family(self) -> &'static str {
        match self {
            Self::LlamaCpp | Self::Prism => "llama.cpp",
            Self::Vllm => "vllm",
        }
    }

    pub fn name(self) -> &'static str {
        match self {
            Self::LlamaCpp => "llama.cpp",
            Self::Prism => "llama.cpp · Prism",
            Self::Vllm => "vLLM",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Platform {
    LinuxX64,
    LinuxArm64,
    WindowsX64,
}

impl Platform {
    pub fn current() -> Option<Self> {
        match (std::env::consts::OS, std::env::consts::ARCH) {
            ("linux", "x86_64") => Some(Self::LinuxX64),
            ("linux", "aarch64") => Some(Self::LinuxArm64),
            ("windows", "x86_64") => Some(Self::WindowsX64),
            _ => None,
        }
    }

    pub fn target(self) -> &'static str {
        match self {
            Self::LinuxX64 => "linux-x86_64",
            Self::LinuxArm64 => "linux-aarch64",
            Self::WindowsX64 => "windows-x86_64",
        }
    }

    fn asset_arch(self) -> &'static str {
        match self {
            Self::LinuxX64 | Self::WindowsX64 => "x64",
            Self::LinuxArm64 => "arm64",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Backend {
    Cpu,
    Cuda,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct CudaSupport {
    pub runtime_12: bool,
    pub runtime_13: bool,
}

impl CudaSupport {
    pub fn from_driver(platform: Platform, driver: (u32, u32, u32)) -> Self {
        // NVIDIA CUDA minor-version compatibility. This is a selection floor,
        // not proof that the GPU or any kernel can run the build.
        let floor_12 = match platform {
            Platform::LinuxX64 | Platform::LinuxArm64 => (525, 60, 13),
            Platform::WindowsX64 => (528, 33, 0),
        };
        Self {
            runtime_12: driver >= floor_12,
            runtime_13: driver.0 >= 580,
        }
    }

    fn allows(self, version: &str) -> bool {
        self.runtime_12 && version == "12.8"
            || self.runtime_13
                && version.strip_prefix("13.").is_some_and(|minor| {
                    !minor.is_empty() && minor.bytes().all(|byte| byte.is_ascii_digit())
                })
    }
}

impl Backend {
    pub fn id(self) -> &'static str {
        match self {
            Self::Cpu => "cpu",
            Self::Cuda => "cuda",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReleaseAsset {
    pub name: String,
    pub url: String,
    pub sha256: Option<[u8; 32]>,
    pub size: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Release {
    pub tag: String,
    pub prerelease: bool,
    pub draft: bool,
    pub assets: Vec<ReleaseAsset>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AssetRecipe {
    pub name: String,
    pub url: String,
    pub sha256: [u8; 32],
    pub size: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct EngineRecipe {
    pub source: EngineSourceId,
    pub engine_family: &'static str,
    pub release: String,
    pub platform: Platform,
    pub backend: Backend,
    pub archive_format: &'static str,
    pub requirements: String,
    pub assets: Vec<AssetRecipe>,
}

/// Select the first eligible release asset for each backend, in upstream
/// release order. A CUDA build with a declared companion is omitted unless
/// both assets have a pinned digest and positive size.
pub fn release_recipes(
    source: EngineSourceId,
    releases: &[Release],
    platform: Platform,
    cuda: CudaSupport,
) -> Vec<EngineRecipe> {
    if source == EngineSourceId::Vllm {
        return Vec::new();
    }
    if source == EngineSourceId::Prism && platform == Platform::LinuxArm64 {
        return Vec::new();
    }
    let mut selected = Vec::new();
    for release in releases {
        if release.draft || !valid_tag(source, &release.tag) {
            continue;
        }
        if release.prerelease && source != EngineSourceId::LlamaCpp {
            continue;
        }
        for backend in [Backend::Cuda, Backend::Cpu] {
            if selected
                .iter()
                .any(|recipe: &EngineRecipe| recipe.backend == backend)
            {
                continue;
            }
            if let Some(recipe) = select_asset(source, release, platform, backend, cuda) {
                selected.push(recipe);
            }
        }
    }
    selected
}

fn valid_tag(source: EngineSourceId, tag: &str) -> bool {
    match source {
        EngineSourceId::LlamaCpp => tag
            .strip_prefix('b')
            .is_some_and(|suffix| !suffix.is_empty() && suffix.bytes().all(|b| b.is_ascii_digit())),
        EngineSourceId::Prism => {
            let Some(rest) = tag.strip_prefix("prism-b") else {
                return false;
            };
            let Some((build, commit)) = rest.split_once('-') else {
                return false;
            };
            !build.is_empty()
                && build.bytes().all(|b| b.is_ascii_digit())
                && (6..=40).contains(&commit.len())
                && commit.bytes().all(|b| b.is_ascii_hexdigit())
        }
        EngineSourceId::Vllm => false,
    }
}

fn select_asset(
    source: EngineSourceId,
    release: &Release,
    platform: Platform,
    backend: Backend,
    support: CudaSupport,
) -> Option<EngineRecipe> {
    let arch = platform.asset_arch();
    let (asset, companion, archive_format, cuda_version) = match (source, platform, backend) {
        (EngineSourceId::LlamaCpp, Platform::LinuxX64 | Platform::LinuxArm64, Backend::Cuda) => {
            let prefix = format!("llama-{}-bin-ubuntu-cuda-", release.tag);
            let suffix = format!("-{arch}.tar.gz");
            let name = format!("{prefix}12.8{suffix}");
            let asset = release.assets.iter().find(|a| a.name == name)?;
            if !support.allows("12.8") {
                return None;
            }
            let companion = release
                .assets
                .iter()
                .find(|a| a.name == format!("cudart-{}", asset.name))?;
            (asset, Some(companion), "tar.gz", Some("12.8"))
        }
        (EngineSourceId::LlamaCpp, Platform::LinuxX64 | Platform::LinuxArm64, Backend::Cpu) => {
            let asset = release.assets.iter().find(|asset| {
                asset.name == format!("llama-{}-bin-ubuntu-{arch}.tar.gz", release.tag)
                    || asset.name == format!("llama-{}-bin-linux-{arch}.tar.gz", release.tag)
            })?;
            (asset, None, "tar.gz", None)
        }
        (EngineSourceId::LlamaCpp, Platform::WindowsX64, Backend::Cuda)
        | (EngineSourceId::Prism, Platform::WindowsX64, Backend::Cuda) => {
            let prefix = format!("llama-{}-bin-win-cuda-", release.tag);
            let suffix = format!("-{arch}.zip");
            release.assets.iter().find_map(|asset| {
                let cuda = asset.name.strip_prefix(&prefix)?.strip_suffix(&suffix)?;
                if !support.allows(cuda) {
                    return None;
                }
                checked_asset(asset)?;
                let companion = release.assets.iter().find(|candidate| {
                    candidate.name == format!("cudart-llama-bin-win-cuda-{cuda}-{arch}.zip")
                        && checked_asset(candidate).is_some()
                })?;
                Some((asset, Some(companion), "zip", Some(cuda)))
            })?
        }
        (EngineSourceId::LlamaCpp, Platform::WindowsX64, Backend::Cpu)
        | (EngineSourceId::Prism, Platform::WindowsX64, Backend::Cpu) => {
            let asset = release
                .assets
                .iter()
                .find(|a| a.name == format!("llama-{}-bin-win-cpu-{arch}.zip", release.tag))?;
            (asset, None, "zip", None)
        }
        (EngineSourceId::Prism, Platform::LinuxX64, Backend::Cuda) => {
            let name = format!("llama-{}-bin-linux-cuda-12.8-{arch}.tar.gz", release.tag);
            let asset = release.assets.iter().find(|a| a.name == name)?;
            if !support.allows("12.8") {
                return None;
            }
            (asset, None, "tar.gz", Some("12.8"))
        }
        (EngineSourceId::Prism, Platform::LinuxX64, Backend::Cpu) => {
            let asset = release
                .assets
                .iter()
                .find(|a| a.name == format!("llama-{}-bin-ubuntu-{arch}.tar.gz", release.tag))?;
            (asset, None, "tar.gz", None)
        }
        (EngineSourceId::Prism, Platform::LinuxArm64, _) => return None,
        (EngineSourceId::Vllm, _, _) => return None,
    };
    let mut assets = vec![checked_asset(asset)?];
    if let Some(companion) = companion {
        assets.push(checked_asset(companion)?);
    }
    let requirement = match cuda_version {
        None => format!("{} CPU", platform.target()),
        Some(version) => format!(
            "{}; CUDA {version} runtime; compatible NVIDIA driver; installed executable probe required",
            platform.target()
        ),
    };
    Some(EngineRecipe {
        source,
        engine_family: source.engine_family(),
        release: release.tag.clone(),
        platform,
        backend,
        archive_format,
        requirements: requirement,
        assets,
    })
}

fn checked_asset(asset: &ReleaseAsset) -> Option<AssetRecipe> {
    if asset.url.is_empty() || asset.size == 0 {
        return None;
    }
    Some(AssetRecipe {
        name: asset.name.clone(),
        url: asset.url.clone(),
        sha256: asset.sha256?,
        size: asset.size,
    })
}

#[cfg(test)]
mod tests {
    const CUDA: CudaSupport = CudaSupport {
        runtime_12: true,
        runtime_13: true,
    };

    use super::*;

    fn asset(name: &str) -> ReleaseAsset {
        ReleaseAsset {
            name: name.into(),
            url: format!("https://github.com/example/{name}"),
            sha256: Some([0x11; 32]),
            size: 10,
        }
    }

    #[test]
    fn upstream_requires_cuda_companion_digest_and_compatible_driver() {
        let cuda = "llama-b123-bin-ubuntu-cuda-12.8-x64.tar.gz";
        let companion = format!("cudart-{cuda}");
        let cpu = "llama-b123-bin-ubuntu-x64.tar.gz";
        let release = Release {
            tag: "b123".into(),
            prerelease: true,
            draft: false,
            assets: vec![asset(cuda), asset(cpu)],
        };
        let selected = release_recipes(
            EngineSourceId::LlamaCpp,
            std::slice::from_ref(&release),
            Platform::LinuxX64,
            CUDA,
        );
        assert_eq!(selected.len(), 1);
        assert_eq!(selected[0].backend, Backend::Cpu);

        let mut with_companion = release;
        with_companion.assets.push(asset(&companion));
        let selected = release_recipes(
            EngineSourceId::LlamaCpp,
            &[with_companion],
            Platform::LinuxX64,
            CUDA,
        );
        assert_eq!(selected.len(), 2);
        assert_eq!(selected[0].backend, Backend::Cuda);
        assert_eq!(selected[0].assets.len(), 2);
        assert!(
            release_recipes(
                EngineSourceId::LlamaCpp,
                &[selected_release_fixture()],
                Platform::LinuxX64,
                CudaSupport::default()
            )
            .iter()
            .all(|recipe| recipe.backend == Backend::Cpu)
        );
    }

    fn selected_release_fixture() -> Release {
        Release {
            tag: "b123".into(),
            prerelease: true,
            draft: false,
            assets: vec![
                asset("llama-b123-bin-ubuntu-cuda-12.8-x64.tar.gz"),
                asset("cudart-llama-b123-bin-ubuntu-cuda-12.8-x64.tar.gz"),
                asset("llama-b123-bin-ubuntu-x64.tar.gz"),
            ],
        }
    }

    #[test]
    fn fork_is_provenance_and_asset_families_are_not_conflated() {
        let release = Release {
            tag: "prism-b12128-d7b2896".into(),
            prerelease: false,
            draft: false,
            assets: vec![
                asset("llama-prism-b12128-d7b2896-bin-linux-cuda-12.8-x64.tar.gz"),
                asset("llama-prism-b12128-d7b2896-bin-ubuntu-x64.tar.gz"),
            ],
        };
        let recipes = release_recipes(EngineSourceId::Prism, &[release], Platform::LinuxX64, CUDA);
        assert_eq!(recipes.len(), 2);
        assert!(
            recipes
                .iter()
                .all(|recipe| recipe.engine_family == "llama.cpp")
        );
        assert!(
            recipes
                .iter()
                .all(|recipe| recipe.source == EngineSourceId::Prism)
        );
        assert_eq!(EngineSourceId::Prism.repository(), "PrismML-Eng/llama.cpp");
    }

    #[test]
    fn unsupported_architecture_or_unpinned_assets_produce_no_recipe() {
        let release = Release {
            tag: "prism-b12128-d7b2896".into(),
            prerelease: false,
            draft: false,
            assets: vec![ReleaseAsset {
                sha256: None,
                ..asset("llama-prism-b12128-d7b2896-bin-linux-cuda-12.8-x64.tar.gz")
            }],
        };
        assert!(
            release_recipes(
                EngineSourceId::Prism,
                &[release],
                Platform::LinuxArm64,
                CUDA
            )
            .is_empty()
        );
        let invalid_tag = Release {
            tag: "prism-b12128".into(),
            prerelease: false,
            draft: false,
            assets: vec![],
        };
        assert!(
            release_recipes(
                EngineSourceId::Prism,
                &[invalid_tag],
                Platform::LinuxX64,
                CUDA
            )
            .is_empty()
        );
    }

    #[test]
    fn windows_cuda_recipe_requires_matching_companion_and_accepts_supported_driver_lines() {
        let main = "llama-b9-bin-win-cuda-13.2-x64.zip";
        let companion = "cudart-llama-bin-win-cuda-13.2-x64.zip";
        let without_companion = Release {
            tag: "b9".into(),
            prerelease: true,
            draft: false,
            assets: vec![asset(main)],
        };
        assert!(
            release_recipes(
                EngineSourceId::LlamaCpp,
                &[without_companion],
                Platform::WindowsX64,
                CUDA
            )
            .iter()
            .all(|recipe| recipe.backend == Backend::Cpu)
        );
        let with_companion = Release {
            tag: "b9".into(),
            prerelease: true,
            draft: false,
            assets: vec![
                asset(main),
                asset(companion),
                asset("llama-b9-bin-win-cpu-x64.zip"),
            ],
        };
        let old_driver = release_recipes(
            EngineSourceId::LlamaCpp,
            std::slice::from_ref(&with_companion),
            Platform::WindowsX64,
            CudaSupport::from_driver(Platform::WindowsX64, (570, 0, 0)),
        );
        assert_eq!(old_driver.len(), 1);
        assert_eq!(old_driver[0].backend, Backend::Cpu);
        let recipes = release_recipes(
            EngineSourceId::LlamaCpp,
            &[with_companion],
            Platform::WindowsX64,
            CUDA,
        );
        assert_eq!(recipes.len(), 2);
        assert_eq!(recipes[0].backend, Backend::Cuda);
        assert_eq!(recipes[0].assets.len(), 2);
        assert!(recipes[0].requirements.contains("CUDA 13.2"));
    }

    #[test]
    fn stable_fork_releases_are_allowed_but_stable_upstream_markers_are_not() {
        let prism = Release {
            tag: "prism-b123-d7b2896".into(),
            prerelease: false,
            draft: false,
            assets: vec![asset("llama-prism-b123-d7b2896-bin-ubuntu-x64.tar.gz")],
        };
        assert_eq!(
            release_recipes(
                EngineSourceId::Prism,
                &[prism],
                Platform::LinuxX64,
                CudaSupport::default()
            )
            .len(),
            1
        );
        let marker = Release {
            tag: "v1".into(),
            prerelease: false,
            draft: false,
            assets: vec![asset("nightly-tag.txt")],
        };
        assert!(
            release_recipes(
                EngineSourceId::LlamaCpp,
                &[marker],
                Platform::LinuxX64,
                CudaSupport::default()
            )
            .is_empty()
        );
    }
}
