#!/usr/bin/env bash
# Opt-in installer acceptance in a disposable container. No host installation.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
baseline="$(realpath "${1:?Pass the prior release installer and the candidate Linux bundle}")"
candidate="$(realpath "${2:?Pass the candidate Linux bundle}")"
manifest="${candidate%/*}/SHA256SUMS"
expect_incompatible=false
case "${3:-}" in
  "") ;;
  --expect-incompatible) expect_incompatible=true ;;
  *) echo 'Unknown option; use --expect-incompatible only to rehearse a blocked upgrade.' >&2; exit 2 ;;
esac
[[ -f "$baseline" && -f "$candidate" && -f "$manifest" ]] || {
  echo 'The prior installer, candidate bundle and its adjacent SHA256SUMS must exist.' >&2; exit 2;
}
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/candidate"
cp -- "$baseline" "$work/baseline.sh"
cp -- "$candidate" "$manifest" "$work/candidate/"
cp -- "$root/install.sh" "$root/scripts/check_wheel.py" "$root/scripts/check_support.py" "$work/"
docker run --rm -i --env "EXPECT_INCOMPATIBLE=$expect_incompatible" --mount "type=bind,src=$work,dst=/inputs,readonly" \
  debian:bookworm-slim bash -s <<'CONTAINER'
set -euo pipefail
apt-get update -qq
apt-get install -y -qq --no-install-recommends ca-certificates curl >/dev/null
! command -v python3
! command -v node
! command -v git
! command -v uv
export HOME=/installation-check
mkdir -p "$HOME"
bash /inputs/baseline.sh --yes --service --no-plugin --no-open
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
install_candidate() {
  bash /inputs/install.sh --bundle /inputs/candidate/*-linux.tar.gz --yes --no-service --no-plugin --no-open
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
test "$baseline_version" != "$candidate_version"
"$python" /inputs/check_wheel.py
bash /inputs/install.sh --rollback
test "$("$HOME/.local/bin/menagerie" --version)" = "$baseline_version"
"$python" - <<'PY'
from pathlib import Path
from controlplane.store import Store
state = Path.home() / '.local/state/menagerie'
assert Store(state).get('artifact', 'preserved')['name'] == 'Synthetic model'
assert (state / 'model.gguf').read_bytes() == b'preserve-model-data'
PY
bash /inputs/install.sh --rollback
test "$("$HOME/.local/bin/menagerie" --version)" = "$candidate_version"
rm "$HOME/.local/bin/menagerie"
rm -rf "$HOME/.local/share/menagerie/app"
test -f "$HOME/.local/state/menagerie/registry.sqlite3"
test "$(cat "$HOME/.local/state/menagerie/model.gguf")" = preserve-model-data
unset MENAGERIE_STATE
export HOME=/fresh-install-check
mkdir -p "$HOME"
bash /inputs/install.sh --bundle /inputs/candidate/*-linux.tar.gz --yes --no-service --no-plugin --no-open
test "$("$HOME/.local/bin/menagerie" --version)" = "$candidate_version"
"$HOME/.local/share/menagerie/app/current/bin/python" /inputs/check_wheel.py
if "$EXPECT_INCOMPATIBLE"; then
  echo 'PASS: incompatible upgrade blocked without switching the active application.'
fi
echo 'PASS: isolated fresh install, application rollback, and uninstall preserve synthetic data.'
CONTAINER
