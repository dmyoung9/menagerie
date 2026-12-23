#!/usr/bin/env bash
# Menagerie user-space installer. No sudo and no shell startup-file edits.
set -euo pipefail
umask 077

prefix="${XDG_DATA_HOME:-$HOME/.local/share}/menagerie/app"
bin_dir="$HOME/.local/bin"
version=3.5.0
bundle='' wheel='' constraints=''
service=ask plugin=ask open=ask links=auto
unattended=false rollback=false stage_only=false expected_bundle_sha256=''
usage() {
  cat <<'EOF'
Usage: bash install.sh [options]
  --bundle PATH         Install a local release bundle with adjacent SHA256SUMS
  --wheel PATH          Install a locally built wheel (before publication)
  --constraints PATH    Use release dependency constraints
  --version VERSION     Release version (default: 3.5.0)
  --prefix PATH         Application directory
  --bin-dir PATH        CLI launcher directory
  --service | --no-service   Enable/start the systemd user service
  --plugin | --no-plugin     Install the bundled OpenCode plugin
  --open | --no-open         Open the local dashboard
  --links | --no-links       Enable or skip Menagerie link registration (desktop default: on)
  --stage-only          Prepare a verified bundle without changing the active version
  --expected-bundle-sha256 SHA256  Required with --stage-only (from trusted provenance)
  --rollback            Switch back to the previously installed application
  --yes                 Noninteractive; skips service, plugin, and open prompts
Existing models and state are preserved. Updates keep the previous application.
EOF
}
while (($#)); do
  case "$1" in
    --bundle|--wheel|--version|--prefix|--bin-dir|--constraints|--expected-bundle-sha256)
      (($# >= 2)) || { usage >&2; exit 2; }
      key="${1#--}"; key="${key//-/_}"; printf -v "$key" '%s' "$2"; shift 2 ;;
    --service) service=yes; shift ;; --no-service) service=no; shift ;;
    --plugin) plugin=yes; shift ;; --no-plugin) plugin=no; shift ;;
    --open) open=yes; shift ;; --no-open) open=no; shift ;;
    --links) links=yes; shift ;; --no-links) links=no; shift ;;
    --rollback) rollback=true; shift ;;
    --stage-only) stage_only=true; shift ;;
    --yes) unattended=true; shift ;;
    --help|-h) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done
[[ "$(uname -s)" == Linux ]] || { echo 'This installer currently supports Linux.' >&2; exit 1; }
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+(-beta[1-9][0-9]*)?$ ]] || { echo 'Use a release version such as 3.5.0.' >&2; exit 2; }
if [[ -n "$wheel" && -n "$bundle" || -n "$constraints" && -z "$wheel" ]]; then
  echo 'Use --bundle by itself, or use --wheel with optional --constraints.' >&2
  exit 2
fi
if $stage_only; then
  [[ -n "$bundle" && -z "$wheel" && "$expected_bundle_sha256" =~ ^[0-9a-f]{64}$ ]] &&
    ! $rollback || { echo '--stage-only needs a local bundle and its verified digest.' >&2; exit 2; }
elif [[ -n "$expected_bundle_sha256" ]]; then
  echo '--expected-bundle-sha256 requires --stage-only.' >&2; exit 2
fi
if [[ -n "$constraints" ]]; then
  [[ -f "$constraints" ]] || { echo 'Dependency constraints file not found.' >&2; exit 1; }
  constraints="$(realpath "$constraints")"
fi
for command in curl tar sha256sum mktemp flock; do
  command -v "$command" >/dev/null || { echo "Required utility missing: $command" >&2; exit 1; }
done
mkdir -p "$prefix"
prefix="$(cd "$prefix" && pwd -P)"
install_lock="$prefix/.menagerie-install.lock"
[[ ! -L "$install_lock" && ( ! -e "$install_lock" || -f "$install_lock" && -O "$install_lock" ) ]] || {
  echo 'The installation lock is not an installer-owned file.' >&2; exit 1;
}
exec {lock_fd}>>"$install_lock"
flock --exclusive --nonblock "$lock_fd" || { echo 'Another installation is in progress.' >&2; exit 1; }
if ! $stage_only; then
  mkdir -p "$bin_dir"
  bin_dir="$(cd "$bin_dir" && pwd -P)"
fi
launcher="$bin_dir/menagerie"
if ! $stage_only && [[ -e "$launcher" || -L "$launcher" ]]; then
  [[ -L "$launcher" && "$(readlink "$launcher")" == "$prefix/current/bin/menagerie" ]] || {
    echo "An unrelated launcher exists at $launcher. Choose another --bin-dir." >&2; exit 1;
  }
fi
if [[ -e "$prefix/current" && ! -L "$prefix/current" ]]; then
  echo 'Application current path is not an installer-owned symlink.' >&2; exit 1
fi
if [[ ( -e "$prefix/current" || -L "$prefix/current" || -e "$prefix/previous" || -L "$prefix/previous" ) && ! -f "$prefix/.menagerie-installer" ]]; then
  echo 'Existing application pointers have no Menagerie installer ownership marker.' >&2; exit 1
fi
work="$(mktemp -d "$prefix/.install-XXXXXX")"
created=''
cleanup() { rm -rf -- "$work"; if [[ -n "$created" ]]; then rm -rf -- "$created"; fi; }
trap cleanup EXIT

if $rollback; then
  [[ -L "$prefix/current" && -L "$prefix/previous" ]] || {
    echo 'No previous application is retained; nothing to roll back to.' >&2; exit 1;
  }
  current="$(readlink "$prefix/current")"
  previous="$(readlink "$prefix/previous")"
  [[ -d "$previous" && -f "$previous/.complete" ]] || {
    echo "Previous application is incomplete: $previous" >&2; exit 1;
  }
  # Swap the pointers so a later --rollback returns to the newer application.
  ln -s "$previous" "$work/current"
  ln -s "$current" "$work/previous"
  mv -Tf "$work/current" "$prefix/current"
  mv -Tf "$work/previous" "$prefix/previous"
  "$prefix/current/bin/menagerie" --version
  if command -v systemctl >/dev/null && systemctl --user is-enabled --quiet menagerie.service 2>/dev/null; then
    exec_path="$(systemctl --user cat menagerie.service 2>/dev/null | sed -n 's/^ExecStart=//p' | head -n1 | awk '{print $1}' | tr -d '"')"
    ours=false
    if [[ -n "$exec_path" ]]; then
      resolved="$(realpath -m -- "$exec_path")"
      if [[ "$resolved" == "$(realpath -m -- "$launcher")" || "$resolved" == "$prefix/"* ]]; then ours=true; fi
    fi
    if $ours; then
      if systemctl --user is-active --quiet menagerie.service 2>/dev/null; then
        systemctl --user restart menagerie.service
        echo 'Restarted menagerie.service on the restored application.'
      else
        echo 'Start menagerie.service to run the restored application: systemctl --user start menagerie.service'
      fi
    else
      echo 'menagerie.service runs a different installation; it was left untouched.' >&2
    fi
  fi
  echo "Rolled back: $prefix/current -> $previous"
  echo "The newer application remains at $prefix/previous."
  exit 0
fi

if [[ -z "$wheel" ]]; then
  asset="menagerie-$version-linux.tar.gz"
  if [[ -z "$bundle" ]]; then
    url="https://github.com/dmyoung9/menagerie/releases/download/v$version"
    manifest="$work/SHA256SUMS"
    bundle="$work/$asset"
    echo "Downloading Menagerie $version…"
    curl -fLSs "$url/SHA256SUMS" -o "$manifest" && curl -fLSs "$url/$asset" -o "$bundle" || {
      echo "Linux bundle unavailable for $version. Get install.sh from the release you want to install." >&2; exit 1;
    }
  else
    bundle="$(realpath -- "$bundle")"
    manifest="${bundle%/*}/SHA256SUMS"
  fi
  [[ -f "$bundle" && -f "$manifest" ]] || { echo 'Linux bundle or SHA256SUMS not found.' >&2; exit 1; }
  digest="$(awk -v asset="$asset" '$2 == asset {print $1}' "$manifest")"
  [[ "$digest" =~ ^[0-9a-f]{64}$ ]] || { echo 'Missing or invalid Linux bundle checksum.' >&2; exit 1; }
  if $stage_only && [[ "$digest" != "$expected_bundle_sha256" ]]; then
    echo 'Linux bundle digest does not match verified provenance.' >&2; exit 1
  fi
  # Read a private copy of the verified bytes; do not extract arbitrary paths.
  if [[ "$bundle" != "$work/$asset" ]]; then cp -- "$bundle" "$work/$asset"; fi
  bundle="$work/$asset"
  [[ "$(sha256sum "$bundle" | cut -d ' ' -f 1)" == "$digest" ]] || { echo 'Linux bundle checksum mismatch.' >&2; exit 1; }
  wheel="$work/menagerie-${version/-beta/b}-py3-none-any.whl"
  constraints="$work/menagerie-$version-requirements.txt"
  members="$(tar -tzf "$bundle")"
  [[ "$members" == "${wheel##*/}"$'\n'"${constraints##*/}" ]] &&
    tar -xOzf "$bundle" -- "${wheel##*/}" > "$wheel" &&
    tar -xOzf "$bundle" -- "${constraints##*/}" > "$constraints" &&
    [[ -s "$wheel" && -s "$constraints" ]] || {
      echo 'Linux bundle has unexpected or missing contents.' >&2; exit 1;
    }
else
  [[ -f "$wheel" ]] || { echo "Wheel not found: $wheel" >&2; exit 1; }
  wheel="$(realpath "$wheel")"
fi

# Pin the bootstrap tool and verify its upstream release digest before execution.
case "$(uname -m)" in
  x86_64) target=x86_64-unknown-linux-gnu; uv_hash=f29c3e94ffabd7e6f3ba521dba169a9b7ec12100bf3257087f0f24f6123f3645 ;;
  aarch64) target=aarch64-unknown-linux-gnu; uv_hash=229e194255c7958d86d56e8790d969a6f74736592133f0dfd0076f754c642c1d ;;
  *) echo 'Managed bootstrap supports Linux x86_64 and aarch64.' >&2; exit 1 ;;
esac
curl -fLSs --retry 4 --retry-delay 1 --retry-max-time 30 --max-time 30 "https://github.com/astral-sh/uv/releases/download/0.13.6/uv-$target.tar.gz" -o "$work/uv.tar.gz"
[[ "$(sha256sum "$work/uv.tar.gz" | cut -d ' ' -f 1)" == "$uv_hash" ]] || { echo 'Bootstrap checksum mismatch.' >&2; exit 1; }
tar -xzf "$work/uv.tar.gz" -C "$work"
uv="$work/uv-$target/uv"
export UV_PYTHON_INSTALL_DIR="$prefix/python"
export UV_CACHE_DIR="$prefix/cache"
export UV_NO_CONFIG=1
digest="$(sha256sum "$wheel" | cut -d ' ' -f 1)"
if [[ -n "$constraints" ]]; then
  # The installed environment identity includes its dependency selection.
  digest="$(printf '%s\n%s\n' "$digest" "$(sha256sum "$constraints" | cut -d ' ' -f 1)" | sha256sum | cut -d ' ' -f 1)"
fi
release="$prefix/releases/$digest"
if [[ ! -d "$release" ]]; then
  mkdir -p "$prefix/releases"
  mkdir "$release"
  created="$release"
  "$uv" venv --python 3.12 --managed-python "$release"
  dependency_args=()
  if [[ -n "$constraints" ]]; then dependency_args=(--constraint "$constraints"); fi
  "$uv" pip install --python "$release/bin/python" "${dependency_args[@]}" "$wheel"
  "$release/bin/menagerie" --version
  "$release/bin/python" -I -c 'from pathlib import Path; import controlplane; assert (Path(controlplane.__file__).parent / "static/index.html").is_file(), "Wheel lacks dashboard assets"'
  touch "$release/.complete"
elif [[ ! -f "$release/.complete" ]]; then
  echo "Incomplete installation at $release; inspect it before retrying." >&2; exit 1
fi
# Do not select a release that would refuse to open the intended state.
# Manual wheel installs also accept older builds predating this check.
"$release/bin/python" -I - <<'PY' || exit 1
import sqlite3
from controlplane.host import state_path
from controlplane.store import Store

check = getattr(Store, "check_compatible", None)
if check is not None:
    try:
        check(state_path())
    except (OSError, ValueError, sqlite3.Error) as error:
        raise SystemExit(
            f"Cannot use the existing Menagerie registry: {error}\n"
            "The active installation was not changed. Back up your state. "
            "For a separate fresh install, select an empty directory with MENAGERIE_STATE."
        ) from None
PY
if $stage_only; then
  [[ -f "$prefix/.menagerie-installer" && -L "$prefix/current" ]] || {
    echo 'Update preparation requires an existing managed Linux installation.' >&2; exit 1;
  }
  # Keep the complete environment side by side. Do not change application
  # pointers, binaries outside this prefix, options, state, or running services.
  created=''
  printf 'Prepared application: %s\n' "$release"
  exit 0
fi
previous="$(readlink "$prefix/current" 2>/dev/null || true)"
if [[ -n "$previous" && "$previous" != "$release" ]]; then
  ln -s "$previous" "$work/previous"
  mv -Tf "$work/previous" "$prefix/previous"
fi
install -m 0600 -- "${BASH_SOURCE[0]}" "$work/update-preparer"
mv -Tf -- "$work/update-preparer" "$prefix/.update-preparer.sh"
ln -s "$release" "$work/current"
mv -Tf "$work/current" "$prefix/current"
touch "$prefix/.menagerie-installer"
created=''
if [[ ! -L "$launcher" ]]; then ln -s "$prefix/current/bin/menagerie" "$launcher"; fi

choose() {
  local value="$1" prompt="$2" answer
  if [[ "$value" != ask ]]; then [[ "$value" == yes ]]; return; fi
  if $unattended; then return 1; fi
  if [[ ! -r /dev/tty || ! -w /dev/tty ]]; then return 1; fi
  printf '%s [y/N] ' "$prompt" >/dev/tty
  read -r answer </dev/tty || return 1
  [[ "$answer" == y || "$answer" == Y || "$answer" == yes ]]
}
if choose "$service" 'Run Menagerie in the background at login?'; then
  if ! command -v systemctl >/dev/null || ! systemctl --user show-environment >/dev/null 2>&1; then
    echo 'No systemd user session is available. Installation is complete; use the foreground command below.' >&2
  elif "$prefix/current/bin/python" -I -m controlplane.cli service install --interpreter "$prefix/current/bin/python"; then
    # An upgrade requires an explicit restart to run the selected application.
    if systemctl --user enable menagerie.service && systemctl --user restart menagerie.service; then
      echo 'Started menagerie.service.'
    else
      echo 'Service activation failed; the application is installed. Inspect systemctl --user status menagerie.service, or use the foreground command below.' >&2
    fi
  else
    echo 'Service setup did not complete; the application itself is installed.' >&2
    echo 'Resolve the message above, then run: menagerie service install' >&2
  fi
fi
# Only create the application-menu entry on a local graphical desktop.
if [[ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" && -z "${SSH_CONNECTION:-}" ]]; then
  if ! "$launcher" desktop install; then
    echo 'Application-menu registration did not complete. Menagerie can still be started from the terminal.' >&2
  fi
fi
# A desktop install can open shares without requiring service setup. Honor an
# installer opt-out on later installs; updates staged above do not edit XDG.
links_choice="$prefix/.desktop-links-opt-out"
if [[ "$links" == no ]]; then
  : >"$work/desktop-links-opt-out"
  mv -Tf -- "$work/desktop-links-opt-out" "$links_choice"
elif [[ "$links" == yes ]] || { [[ ! -e "$links_choice" && ! -L "$links_choice" ]] &&
  [[ -n "${DISPLAY:-}${WAYLAND_DISPLAY:-}" && -z "${SSH_CONNECTION:-}" ]]; }; then
  link_args=(--keep-existing)
  if [[ "$links" == yes ]]; then link_args=(); fi
  if command -v xdg-mime >/dev/null && "$launcher" register-links "${link_args[@]}"; then
    if [[ "$links" == yes ]]; then rm -f -- "$links_choice"; fi
  else
    echo 'Desktop link registration did not complete. You can still paste links under Deployments.' >&2
  fi
fi
if choose "$plugin" 'Install the OpenCode discovery plugin?'; then "$launcher" plugin install; fi
if choose "$open" 'Open the dashboard?'; then
  if curl -fsS http://127.0.0.1:8017/health >/dev/null; then
    if ! command -v xdg-open >/dev/null || ! xdg-open http://127.0.0.1:8017/; then
      echo 'Open http://127.0.0.1:8017/ in your browser.'
    fi
  else
    echo 'Start Menagerie with: menagerie serve. Then open http://127.0.0.1:8017/'
  fi
fi
echo "Installed: $launcher"
printf 'Start in a terminal: %q serve\n' "$launcher"
echo 'Keep that terminal open; press Ctrl+C to stop. Dashboard: http://127.0.0.1:8017/'
case ":$PATH:" in *":$bin_dir:"*) ;; *) echo "Add $bin_dir to PATH, or use the full launcher path." ;; esac
if [[ -n "$previous" && "$previous" != "$release" ]]; then
  echo "Previous application retained at $prefix/previous; switch back with: bash install.sh --rollback"
fi
