import re
from typing import Generic, Literal, TypeVar

from pydantic import BaseModel, ConfigDict, Field, field_validator

SupportStatus = Literal["supported", "unsupported", "unknown"]
ParameterOwner = Literal[
    "installation", "runtime-process", "model-deployment", "request-variant"
]
CapabilityValue = TypeVar("CapabilityValue")


class CapabilityEvidence(BaseModel):
    source: Literal[
        "artifact", "tokenizer", "model-card", "runtime", "inference-test", "user"
    ]
    detail: str
    confidence: Literal["high", "medium", "low"]


class Capability(BaseModel, Generic[CapabilityValue]):
    status: SupportStatus = "unknown"
    value: CapabilityValue | None = None
    evidence: list[CapabilityEvidence] = Field(default_factory=list)
    conflicting: bool = False


class ParameterPresentation(BaseModel):
    """Read-only schema annotations, never defaults to merge into a profile."""

    category: Literal["model-runtime", "resources-context", "generation", "advanced"]
    owner: ParameterOwner
    owner_by_mode: dict[Literal["standalone", "native-pool"], ParameterOwner] = Field(
        default_factory=dict
    )
    inheritable: bool = True
    # Absence means no known explicit automatic sentinel, not unsupported auto-fit.
    automatic_value: str | int | bool | None = None
    request_overridable: bool = False
    provenance: Literal["adapter", "executable-help"] = "adapter"


class Record(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str | None = None

    @field_validator("id")
    @classmethod
    def safe_id(cls, value):
        if value is not None and not re.fullmatch(
            r"[a-zA-Z0-9][a-zA-Z0-9_.-]{0,119}", value
        ):
            raise ValueError(
                "Use letters, numbers, dots, hyphens or underscores for IDs"
            )
        return value


# Acquisition status for a single file in a downloaded repository snapshot.
AcquisitionStatus = Literal[
    "not_downloaded", "downloading", "downloaded", "failed", "missing"
]
# Structural kind of an expandable download bundle.
FileGroupKind = Literal["gguf_split", "safetensors", "companion", "standalone"]


class FileGroup(Record):
    """An expandable bundle of files acquired as one unit. The bundle's main row
    carries the selection checkbox and selects every member in ``required``; expanded
    members are inspectable and are never independently selectable. A group is
    usable (selectable) only while ``complete`` — every required file is present at
    the selected revision. Incomplete groups stay visible to explain missing bytes."""

    name: str
    kind: FileGroupKind
    required: list[str] = Field(default_factory=list)
    complete: bool = True


class Artifact(Record):
    name: str
    local_path: str
    source: str = "local"
    repo: str | None = None
    source_revision: str | None = None
    upstream_ref: str | None = None
    format: Literal["gguf", "safetensors", "unknown"] = "gguf"
    quantization: str | None = None
    architecture: str | None = None
    sha256: str | None = None
    size_bytes: int = 0
    metadata: dict = Field(default_factory=dict)
    # Per-model template selection. The source is always explicit ("Automatic"
    # is the backwards-compatible initial default); asset_id identifies which
    # template asset satisfies the source when source != "automatic".
    template_default: dict | None = None


class DownloadedFile(Record):
    """A single file acquired from a repository snapshot.

    The acquired-file record, kept distinct from the deployable :class:`Artifact`
    and from deployment configuration: complete model downloads are registered
    separately, but never enabled. One record per repository file path; the same file may be
    shared across many deployments without copying bytes. Revision identity is
    part of the key, so changing revisions never silently applies old selection
    to new bytes. (The store-injected row ``revision`` is a separate integer and
    is not a field here, matching every other record.)"""

    repo: str
    source_revision: str
    name: str
    group_id: str | None = None
    role: str | None = None
    size_bytes: int | None = None
    sha256: str | None = None
    status: AcquisitionStatus = "not_downloaded"
    local_path: str | None = None
    error: str | None = None

    # Retained after artifact deletion so startup recovery does not resurrect it.
    registered_artifact_id: str | None = None


class TemplateAsset(Record):
    kind: Literal["published", "embedded", "custom"]
    artifact_id: str | None = None
    name: str
    repo: str | None = None
    revision: str | None = None
    file_path: str | None = None
    relative_path: str | None = None
    sha256: str
    size_bytes: int = 0
    content: str
    status: Literal["available", "missing", "failed"] = "available"
    error: str | None = None


class Runtime(Record):
    name: str
    engine: Literal["llama.cpp", "vllm", "sglang", "custom"]
    execution_kind: Literal["native", "docker", "podman"] = "native"
    executable: str
    version: str | None = None
    commit: str | None = None
    fork_url: str | None = None
    env: dict[str, str] = Field(default_factory=dict)
    command_template: list[str] = Field(default_factory=list)
    formats: list[Literal["gguf", "safetensors"]] = Field(
        default_factory=lambda: ["gguf"]
    )
    trust: bool = False


class CapabilityPreview(BaseModel):
    configuration: dict
    template_override: dict | None = None
    deployment_id: str | None = None


# The five configuration fields a deployment carries directly (the collapsed
# profile). Kept in one place so writers and readers stay in sync.
PROFILE_FIELDS = ("artifact_id", "runtime_id", "config", "raw_args", "catalog")


def profile_view(d: dict) -> dict:
    """The five configuration keys of a deployment-shaped dict."""
    return {k: d.get(k, {}) for k in PROFILE_FIELDS}


class DeploymentPolicy(Record):
    residency: Literal["pinned", "on-demand", "evictable"] = "on-demand"
    priority: int = Field(default=50, ge=0, le=100)
    idle_timeout: int = Field(default=300, ge=0, le=86400)
    allow_eviction: bool = False
    enabled: bool = True
    queue_timeout: int = Field(default=300, ge=1, le=1800)


DeploymentIcon = Literal[
    "deployment",
    "code",
    "conversation",
    "vision",
    "audio",
    "pen",
    "book",
    "research",
    "compass",
    "robot",
    "puzzle",
    "orbit",  # Legacy previews map this option to Terminal.
    "sparkles",
]
DeploymentIconColor = Literal[
    "red",
    "orange",
    "yellow",
    "green",
    "blue",
    "purple",
    "dark-gray",
    "dark-red",
    "dark-orange",
    "dark-yellow",
    "dark-green",
    "dark-blue",
    "dark-purple",
    # Kept for previously saved preview appearances.
    "teal",
    "lime",
    "amber",
    "rose",
    "violet",
]


class DeploymentAppearance(BaseModel):
    model_config = ConfigDict(extra="forbid")
    icon: DeploymentIcon | None
    icon_color: DeploymentIconColor | None = None
    revision: int = Field(ge=0)


class Deployment(DeploymentPolicy):
    name: str
    artifact_id: str
    # When the member sits in a pool the pool owns its runtime installation,
    # device and serving port; the member mirrors them (with the port null
    # while pooled). A standalone member carries them directly.
    runtime_id: str | None = None
    config: dict = Field(default_factory=dict)
    raw_args: list[str] = Field(default_factory=list)
    catalog: dict = Field(default_factory=dict)
    alias: str = Field(pattern=r"^[a-zA-Z0-9][a-zA-Z0-9_./-]{0,159}$")
    # How the API identifier (alias) is derived. In "generated" mode the
    # identifier follows the display name (deterministic slug); in "custom"
    # mode it is user-controlled and stable across renames. Existing deployments
    # load with this default and keep their stored alias; the identifier is
    # regenerated only when the name actually changes.
    identifier_mode: Literal["generated", "custom"] = "generated"
    runtime_assignment: Literal["automatic", "dedicated"] = "dedicated"
    port: int | None = Field(default=None, ge=1024, le=65535)
    gpu: int | None = Field(default=None, ge=0, le=31)
    # Member targeting for /api/model-setups: an existing pool id, or an
    # inline specification of a pool created atomically with the member.
    # Never persisted on the member itself.
    pool_id: str | None = None
    pool: dict | None = None
    # Per-deployment template override. None means "use model default";
    # an explicit {source: embedded|published|custom, asset_id} wins over the
    # model default. The source "automatic" is not stored at the deployment level
    # (that is expressed by omitting the override entirely and relying on the
    # model default).
    template_override: dict | None = None


class DeploymentSet(DeploymentPolicy):
    name: str
    engine_pool: bool = False
    # A runtime pool serves all of its members from one router process on one
    # port; the installation and device are the pool's, not each member's.
    # Members mirror runtime_id/gpu from the pool and never carry a port
    # while pooled.
    runtime_id: str | None = None
    gpu: int | None = Field(default=None, ge=0, le=31)
    port: int | None = Field(default=None, ge=1024, le=65535)
    max_loaded: int = Field(default=4, ge=1, le=128)
    # Explicit native limit, independent of whether Menagerie may unload the
    # whole router for another pool. None retains the legacy policy.
    router_swap_limit: int | None = Field(default=None, ge=1, le=128)
    member_ids: list[str] = Field(default_factory=list)
    members: list[Deployment] | None = None

    @field_validator("member_ids")
    @classmethod
    def unique_members(cls, value):
        if len(value) != len(set(value)):
            raise ValueError("A model can appear only once in a deployment")
        return value


class Settings(BaseModel):
    model_config = ConfigDict(extra="forbid")
    sample_seconds: float = Field(default=2, ge=1, le=60)
    retention_days: int = Field(default=7, ge=1, le=90)
    summary_days: int = Field(default=90, ge=1, le=365)
    history_quota_mib: int = Field(default=512, ge=16, le=16384)
    gpu_headroom_mib: int = Field(default=2048, ge=2048)
    ram_headroom_mib: int = Field(default=4096, ge=4096)
    temperature_limit: int = Field(default=85, ge=60, le=85)
    max_queue: int = Field(default=32, ge=1, le=256)
    expose_on_demand: bool = True


class ResourceDraft(BaseModel):
    name: str = "Draft model"
    gpu: int | None = Field(default=None, ge=0, le=31)
    configuration: dict


class MovePoolMember(BaseModel):
    destination_id: str
    source_revision: int
    destination_revision: int
    router_swap_limit: int | None = Field(default=None, ge=1, le=128)


class ModelDownload(BaseModel):
    repo: str = Field(min_length=1)
    revision: str = Field(pattern=r"^[a-f0-9]{40}$")
    filename: str = Field(min_length=1)
    upstream_ref: str | None = Field(default=None, max_length=160)
    projector: str | None = None
    draft: str | None = None


class ResourcePreview(BaseModel):
    members: list[ResourceDraft] = Field(max_length=64)
