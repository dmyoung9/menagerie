#!/usr/bin/env bash
# Opt-in installer acceptance in a disposable container. No host installation.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
baseline="$(realpath "${1:?Pass the prior release installer and the candidate Linux bundle}")"
candidate="$(realpath "${2:?Pass the candidate Linux bundle}")"
manifest="${candidate%/*}/SHA256SUMS"
expect_incompatible=false
image=debian:bookworm-slim
baseline_bundle=''
shift 2
while (($#)); do
  case "$1" in
    --expect-incompatible) expect_incompatible=true; shift ;;
    --image|--baseline-bundle)
      (($# >= 2)) || { echo "$1 requires a value." >&2; exit 2; }
      case "$1" in
        --image) image="$2" ;;
        --baseline-bundle) baseline_bundle="$(realpath "$2")" ;;
      esac
      shift 2 ;;
    *) echo "Unknown option: $1" >&2; exit 2 ;;
  esac
done
[[ -f "$baseline" && -f "$candidate" && -f "$manifest" ]] || {
  echo 'The prior installer, candidate bundle and its adjacent SHA256SUMS must exist.' >&2; exit 2;
}
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/candidate"
cp -- "$baseline" "$work/baseline.sh"
cp -- "$candidate" "$manifest" "$work/candidate/"
if [[ -n "$baseline_bundle" ]]; then
  mkdir "$work/baseline"
  cp -- "$baseline_bundle" "${baseline_bundle%/*}/SHA256SUMS" "$work/baseline/"
fi
cp -- "$root/install.sh" "$root/scripts/check_wheel.py" "$root/scripts/check_support.py" "$work/"
docker run --rm -i --env "EXPECT_INCOMPATIBLE=$expect_incompatible" --mount "type=bind,src=$work,dst=/inputs,readonly" \
  -- "$image" bash -s <<'CONTAINER'
set -euo pipefail
# Install bootstrap tools only; never add Python, Node, Git, or uv here.
if command -v apt-get >/dev/null; then
  apt-get update -qq
  apt-get install -y -qq --no-install-recommends ca-certificates curl >/dev/null
elif command -v dnf >/dev/null; then
  dnf -y -q install ca-certificates curl tar gzip coreutils findutils >/dev/null
elif command -v pacman >/dev/null; then
  pacman -Syu --noconfirm --needed ca-certificates curl tar gzip coreutils findutils >/dev/null
else
  echo 'Use a disposable APT, DNF, or pacman image with Bash.' >&2; exit 2
fi
. /etc/os-release
printf 'Installer acceptance: %s (%s)\n' "$PRETTY_NAME" "$(uname -m)"
# Some distro base images already ship these tools; report rather than
# assuming a clean-image pass proves they were absent.
for tool in python3 node git uv; do
  if command -v "$tool" >/dev/null; then
    printf 'Pre-existing prerequisite: %s\n' "$tool"
  fi
done
export HOME=/installation-check
mkdir -p "$HOME"
baseline_args=()
if [[ -d /inputs/baseline ]]; then
  baseline_args=(--bundle /inputs/baseline/*-linux.tar.gz)
fi
bash /inputs/baseline.sh "${baseline_args[@]}" --yes --service --no-plugin --no-open
test -x "$HOME/.local/bin/menagerie"
baseline_version="$("$HOME/.local/bin/menagerie" --version)"
python="$HOME/.local/share/menagerie/app/current/bin/python"
"$python" /inputs/check_wheel.py
"$python" - <<'PY'
from pathlib import Path
from controlplane.store import Store
state = Path.home() / '.local/state/menagerie'
store = Store(state)
store.put('artifact', {'id': 'preserved', 'name': 'Synthetic model'})
(state / 'model.gguf').write_bytes(b'preserve-model-data')
PY
old_state="$HOME/.local/state/menagerie"
candidate_bundle=(/inputs/candidate/*-linux.tar.gz)
candidate_release="${candidate_bundle[0]##*/}"
candidate_release="${candidate_release#menagerie-}"
candidate_release="${candidate_release%-linux.tar.gz}"
install_candidate() {
  bash /inputs/install.sh --version "$candidate_release" --bundle "${candidate_bundle[0]}" --yes --no-service --no-plugin --no-open
}
if "$EXPECT_INCOMPATIBLE"; then
  original_pointer="$(readlink "$HOME/.local/share/menagerie/app/current")"
  original_registry="$(sha256sum "$old_state/registry.sqlite3")"
  if install_candidate >/tmp/upgrade.log 2>&1; then
    echo 'Expected the candidate to refuse the prior registry.' >&2; exit 1
  fi
  grep -F 'The active installation was not changed.' /tmp/upgrade.log
  test "$(readlink "$HOME/.local/share/menagerie/app/current")" = "$original_pointer"
  test "$(sha256sum "$old_state/registry.sqlite3")" = "$original_registry"
  test ! -e "$HOME/.local/share/menagerie/app/previous"
  export MENAGERIE_STATE="$HOME/.local/state/candidate"
fi
install_candidate
test -L "$HOME/.local/share/menagerie/app/previous"
candidate_version="$("$HOME/.local/bin/menagerie" --version)"
test "$candidate_version" = "Menagerie $candidate_release"
test "$baseline_version" != "$candidate_version"
"$python" /inputs/check_wheel.py
verify_preserved_state() {
  "$python" - <<'PY'
from pathlib import Path
from controlplane.store import Store
state = Path.home() / '.local/state/menagerie'
assert Store(state).get('artifact', 'preserved')['name'] == 'Synthetic model'
assert (state / 'model.gguf').read_bytes() == b'preserve-model-data'
PY
}
if ! "$EXPECT_INCOMPATIBLE"; then
  verify_preserved_state
fi
bash /inputs/install.sh --rollback
test "$("$HOME/.local/bin/menagerie" --version)" = "$baseline_version"
verify_preserved_state
bash /inputs/install.sh --rollback
test "$("$HOME/.local/bin/menagerie" --version)" = "$candidate_version"
rm "$HOME/.local/bin/menagerie"
rm -rf "$HOME/.local/share/menagerie/app"
test -f "$HOME/.local/state/menagerie/registry.sqlite3"
test "$(cat "$HOME/.local/state/menagerie/model.gguf")" = preserve-model-data
unset MENAGERIE_STATE
export HOME=/fresh-install-check
mkdir -p "$HOME"
install_candidate
test "$("$HOME/.local/bin/menagerie" --version)" = "$candidate_version"
"$HOME/.local/share/menagerie/app/current/bin/python" /inputs/check_wheel.py
if "$EXPECT_INCOMPATIBLE"; then
  echo 'PASS: incompatible upgrade blocked without switching the active application.'
fi
printf 'PASS: %s (%s), %s -> %s, fresh install, rollback, and uninstall preserve synthetic data.\n' \
  "$PRETTY_NAME" "$(uname -m)" "${baseline_version#Menagerie }" "${candidate_version#Menagerie }"
CONTAINER
