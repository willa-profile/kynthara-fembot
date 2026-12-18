#!/usr/bin/env bash
# Build a clean, secret-free snapshot of the current tree for a public release.
#
# The private repository keeps its history. This script intentionally creates a
# NEW repository with a single commit: no private branches, no private commits,
# no author identities, no removed files that still live in the old history.
#
# Usage:
#   scripts/prepare-public-snapshot.sh [options] [source-ref] [output-dir]
#
#   source-ref          default: main
#   output-dir          default: a fresh directory under $TMPDIR
#   --denylist <file>   private identifiers that must not appear (default:
#                       <repo>/.privacy-denylist, or $FEMBOT_DENYLIST)
#   --skip-gitleaks     do not require the pinned Gitleaks binary
#   --gitleaks-bin <p>  explicit Gitleaks binary; its version is still checked
#
# The denylist is local and untracked on purpose. This script contains none of
# the names it protects — an earlier version did, which meant the tooling itself
# had to be excluded from the snapshot to avoid publishing them.
#
# The script never contacts a remote and never pushes. Review the result, then
# create the public repository yourself and push this directory to it.
#
# Exit codes: 0 = clean snapshot built, 1 = sensitive material found (nothing is
# committed), 2 = the release checks could not run or the arguments are invalid.
#
# The checks themselves live in scripts/verify-snapshot.js. Shell is a poor place
# for pattern matching: quoting mistakes in `grep -E` silently change what is
# checked, and a JavaScript probe inside an `echo` runs nothing at all. This file
# only sequences: export, verify, commit, verify again.

set -euo pipefail

SOURCE_REF=""
OUT_DIR=""
DENYLIST_FILE="${FEMBOT_DENYLIST:-}"
GITLEAKS_BIN=""
SKIP_GITLEAKS=0
POSITIONAL=()

usage() {
  cat <<'USAGE'
Build a clean, secret-free snapshot of the current tree for a public release.

Usage:
  scripts/prepare-public-snapshot.sh [options] [source-ref] [output-dir]

  source-ref          default: main
  output-dir          default: a fresh directory under $TMPDIR
  --denylist <file>   private identifiers that must not appear (default:
                      <repo>/.privacy-denylist, or $FEMBOT_DENYLIST)
  --skip-gitleaks     do not require the pinned Gitleaks binary
  --gitleaks-bin <p>  explicit Gitleaks binary; its version is still checked

Exit codes: 0 clean snapshot built, 1 sensitive material found,
            2 the release checks could not run or the arguments are invalid.
USAGE
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --denylist)
      [ "$#" -ge 2 ] || { echo "error: --denylist needs a file" >&2; exit 2; }
      DENYLIST_FILE="$2"
      shift 2
      ;;
    --denylist=*)
      DENYLIST_FILE="${1#--denylist=}"
      shift
      ;;
    --skip-gitleaks)
      SKIP_GITLEAKS=1
      shift
      ;;
    --gitleaks-bin)
      [ "$#" -ge 2 ] || { echo "error: --gitleaks-bin needs a path" >&2; exit 2; }
      GITLEAKS_BIN="$2"
      shift 2
      ;;
    --gitleaks-bin=*)
      GITLEAKS_BIN="${1#--gitleaks-bin=}"
      shift
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    --*)
      echo "error: unknown option $1" >&2
      exit 2
      ;;
    *)
      POSITIONAL+=("$1")
      shift
      ;;
  esac
done

SOURCE_REF="${POSITIONAL[0]:-main}"
OUT_DIR="${POSITIONAL[1]:-}"

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(git rev-parse --show-toplevel)"
if [ -z "$OUT_DIR" ]; then
  OUT_DIR="$(mktemp -d "${TMPDIR:-/tmp}/fembot-public-XXXXXX")"
  OUT_DIR="$OUT_DIR/snapshot"
fi

if [ -n "${POSITIONAL[1]:-}" ] && [ -e "$OUT_DIR" ] && [ -n "$(ls -A "$OUT_DIR" 2>/dev/null)" ]; then
  echo "error: output directory $OUT_DIR is not empty" >&2
  exit 2
fi

# ---------------------------------------------------------------- denylist ----

if [ -z "$DENYLIST_FILE" ]; then
  DENYLIST_FILE="$REPO_ROOT/.privacy-denylist"
fi
if [ ! -f "$DENYLIST_FILE" ]; then
  echo "error: no private denylist at $DENYLIST_FILE" >&2
  echo "       the release checks cannot run without it; nothing was exported" >&2
  echo "       create it locally (untracked, one identifier per line) or pass --denylist" >&2
  exit 2
fi
DENYLIST_FILE="$(cd "$(dirname "$DENYLIST_FILE")" && pwd)/$(basename "$DENYLIST_FILE")"

# A tracked denylist would be exported by `git archive` and published with the
# snapshot. Refuse rather than rely on remembering to ignore it.
DENYLIST_TRACKED=0
case "$DENYLIST_FILE" in
  "$REPO_ROOT"/*)
    DENYLIST_RELATIVE="${DENYLIST_FILE#"$REPO_ROOT"/}"
    if git -C "$REPO_ROOT" ls-files --error-unmatch -- "$DENYLIST_RELATIVE" >/dev/null 2>&1; then
      DENYLIST_TRACKED=1
    fi
    ;;
esac
if [ "$DENYLIST_TRACKED" -eq 1 ]; then
  echo "error: the denylist $DENYLIST_FILE is tracked by Git and would be published" >&2
  echo "       add it to .gitignore and 'git rm --cached' it; nothing was exported" >&2
  exit 2
fi

if ! command -v node >/dev/null 2>&1; then
  echo "error: node is required to run the release checks; nothing was exported" >&2
  exit 2
fi

if ! git -C "$REPO_ROOT" rev-parse --verify --quiet "$SOURCE_REF^{commit}" >/dev/null; then
  echo "error: source ref '$SOURCE_REF' does not exist in $REPO_ROOT" >&2
  exit 2
fi

# ------------------------------------------------------------------ export ----

echo "==> exporting $SOURCE_REF (tree only, no history)"
# `git archive` writes the files of the tree and nothing else: no .git, no
# reflog, no branches, no tags, no removed files, and nothing untracked — which
# is also why the denylist can never be part of it.
mkdir -p "$OUT_DIR"
git -C "$REPO_ROOT" archive --format=tar "$SOURCE_REF" | tar -x -C "$OUT_DIR"

echo "==> checking for credentials, personal identifiers and local state"
VERIFY_ARGS=(--root "$OUT_DIR" --denylist "$DENYLIST_FILE")
if [ -n "$GITLEAKS_BIN" ]; then
  VERIFY_ARGS+=(--gitleaks-bin "$GITLEAKS_BIN")
fi
if [ "$SKIP_GITLEAKS" -eq 1 ]; then
  VERIFY_ARGS+=(--skip-gitleaks)
fi

set +e
node "$SCRIPT_DIR/verify-snapshot.js" "${VERIFY_ARGS[@]}"
VERIFY_STATUS=$?
set -e

if [ "$VERIFY_STATUS" -ne 0 ]; then
  if [ "$VERIFY_STATUS" -eq 2 ]; then
    echo >&2
    echo "error: the release checks could not run; nothing was committed" >&2
  else
    echo >&2
    echo "error: the snapshot still contains sensitive material; nothing was committed" >&2
  fi
  echo "       the export is left at $OUT_DIR for inspection" >&2
  exit "$VERIFY_STATUS"
fi

# ------------------------------------------------------------------ commit ----

echo "==> creating a single-commit history"
cd "$OUT_DIR"
git init -q -b main .
git add -A
git -c user.name="FemBot" -c user.email="fembot@users.noreply.github.com" \
    -c commit.gpgsign=false \
    commit -q -m "Initial public release

Source snapshot of FemBot, prepared from the private development repository.
The private history is intentionally not included."

echo "==> verifying the new repository"
repo_fail=0
report_repo() {
  if [ "$2" -eq 0 ]; then
    echo "    ok    $1"
  else
    echo "    FAIL  $1" >&2
    repo_fail=1
  fi
}

expect() {
  local label="$1"
  shift
  if "$@"; then
    report_repo "$label" 0
  else
    report_repo "$label" 1
  fi
}

expect_one_commit() { [ "$(git rev-list --count HEAD)" = "1" ]; }
expect_no_remote() { [ -z "$(git remote)" ]; }
expect_no_tags() { [ -z "$(git tag)" ]; }
expect_no_parent() { [ "$(git rev-list --max-parents=0 --count HEAD)" = "1" ]; }
expect_no_unreachable() { [ -z "$(git fsck --unreachable --no-progress 2>/dev/null)" ]; }

expect "exactly one commit" expect_one_commit
expect "no remote configured" expect_no_remote
expect "no tags" expect_no_tags
expect "no parent commit" expect_no_parent
expect "no unreachable private commits" expect_no_unreachable

if [ "$repo_fail" -ne 0 ]; then
  echo >&2
  echo "error: the new repository is not a clean single-commit snapshot" >&2
  exit 1
fi

echo "==> re-verifying the committed snapshot with its own tooling"
# The snapshot carries its own copy of the checks, so the shipped tree is checked
# by the files it actually contains rather than by the checkout it came from.
for required in scripts/check-secrets.js scripts/check-english-only.js scripts/verify-snapshot.js; do
  if [ ! -f "$required" ]; then
    echo "error: the snapshot is missing $required, so it cannot verify itself" >&2
    exit 2
  fi
done

snapshot_fail=0
run_snapshot_check() {
  local label="$1"
  shift
  if "$@" >/dev/null 2>&1; then
    echo "    ok    $label"
  else
    echo "    FAIL  $label" >&2
    snapshot_fail=1
  fi
}

run_snapshot_check "committed tree passes the secret scan" \
  node scripts/check-secrets.js --root .
run_snapshot_check "committed tree is English-only outside documented exceptions" \
  node scripts/check-english-only.js --root . --strict
SNAPSHOT_VERIFY=(node scripts/verify-snapshot.js --root . --committed --denylist "$DENYLIST_FILE")
if [ -n "$GITLEAKS_BIN" ]; then
  SNAPSHOT_VERIFY+=(--gitleaks-bin "$GITLEAKS_BIN")
fi
if [ "$SKIP_GITLEAKS" -eq 1 ]; then
  SNAPSHOT_VERIFY+=(--skip-gitleaks)
fi
run_snapshot_check "committed tree is free of private identifiers" "${SNAPSHOT_VERIFY[@]}"

if [ "$snapshot_fail" -ne 0 ]; then
  echo >&2
  echo "error: the committed snapshot does not pass its own checks" >&2
  exit 1
fi

echo "==> done"
echo "    path:    $OUT_DIR"
echo "    commit:  $(git rev-parse --short HEAD)"
echo "    files:   $(git ls-files | wc -l | tr -d ' ')"
echo
echo "Next steps (manual, deliberate):"
echo "  1. review the snapshot:  cd $OUT_DIR && ls -R | head -50"
echo "  2. create the empty public repository yourself"
echo "  3. git remote add origin <public-url> && git push -u origin main"
echo "  4. verify the published tree is still free of personal data"
