#!/usr/bin/env sh
set -eu

# Fetch the official W3C WebAssembly 1.0 core spec test suite (WebAssembly/spec)
# and convert all test/core/*.wast files into JSON + .wasm binaries via wasm-tools.
#
# Usage:
#   ./parity/fetch_spec.sh            # fetch & convert (reuses cached repo if present)
#   ./parity/fetch_spec.sh --force    # clean re-clone and reconvert
#   SPEC_REF=wg-2.0 ./parity/fetch_spec.sh

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SPEC_REPO="${SPEC_REPO:-https://github.com/WebAssembly/spec.git}"
SPEC_REF="${SPEC_REF:-w3c-1.0}"
CACHE_DIR="$ROOT/parity/spec/cache/spec"
OUT_DIR="$ROOT/parity/spec/json"
FORCE=0

for arg in "$@"; do
  case "$arg" in
    --force|-f) FORCE=1 ;;
    -h|--help)
      echo "Usage: $0 [--force]"
      echo "Env: SPEC_REF (default: w3c-1.0), SPEC_REPO (default: https://github.com/WebAssembly/spec.git)"
      exit 0
      ;;
    *)
      echo "Unknown option: $arg" >&2
      exit 2
      ;;
  esac
done

if ! command -v wasm-tools >/dev/null 2>&1; then
  echo "error: wasm-tools is required (not found in PATH)." >&2
  echo "Install via: cargo install wasm-tools  (or mise use -g wasm-tools)" >&2
  exit 1
fi

if [ "$FORCE" -eq 1 ]; then
  rm -rf "$CACHE_DIR"
fi

mkdir -p "$(dirname "$CACHE_DIR")"

if [ ! -d "$CACHE_DIR/.git" ]; then
  echo "Cloning $SPEC_REPO (ref: $SPEC_REF) -> parity/spec/cache/spec ..."
  git clone --depth 1 --branch "$SPEC_REF" "$SPEC_REPO" "$CACHE_DIR"
else
  CURRENT_REF="$(git -C "$CACHE_DIR" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
  if [ "$CURRENT_REF" != "$SPEC_REF" ]; then
    echo "Switching cached spec repo to $SPEC_REF ..."
    git -C "$CACHE_DIR" fetch --depth 1 origin "$SPEC_REF"
    git -C "$CACHE_DIR" checkout -q FETCH_HEAD
  fi
fi

SPEC_COMMIT="$(git -C "$CACHE_DIR" rev-parse HEAD)"
WASM_TOOLS_VER="$(wasm-tools --version | head -n 1)"

rm -rf "$OUT_DIR"
mkdir -p "$OUT_DIR"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

OK=0
FAIL=0
FAILED_LIST=""

for wast in "$CACHE_DIR"/test/core/*.wast; do
  [ -f "$wast" ] || continue
  base="$(basename "$wast" .wast)"
  if wasm-tools json-from-wast "$wast" -o "$OUT_DIR/$base.json" --wasm-dir "$OUT_DIR" 2>"$TMP_DIR/err.txt"; then
    OK=$((OK + 1))
  else
    # Wasm 1.0 text format allowed `(data $m (i32.const ...))` and `(elem $t (i32.const ...))`
    # to reference memory/table indices; wasm-tools 1.x parses under WAT 2.0 naming rules where
    # those require `(data (memory $m) ...)` / `(elem (table $t) ... func)` (identical .wasm bytes).
    patched="$TMP_DIR/$base.wast"
    if [ "$base" = "data" ]; then
      sed 's/(data \$m (/(data (memory $m) (/g' "$wast" > "$patched"
    elif [ "$base" = "elem" ]; then
      sed -E 's/\(elem \$t (\([^)]+\)|\([^)]+\([^)]+\)\))/\(elem (table $t) \1 func/g' "$wast" > "$patched"
    else
      patched=""
    fi

    if [ -n "$patched" ] && wasm-tools json-from-wast "$patched" -o "$OUT_DIR/$base.json" --wasm-dir "$OUT_DIR" 2>"$TMP_DIR/err.txt"; then
      OK=$((OK + 1))
    else
      FAIL=$((FAIL + 1))
      FAILED_LIST="$FAILED_LIST $base"
      echo "WARN: failed to convert $base.wast: $(head -n 2 "$TMP_DIR/err.txt")" >&2
    fi
  fi
done

cat > "$OUT_DIR/_meta.json" <<EOF
{
  "spec_repo": "$SPEC_REPO",
  "spec_ref": "$SPEC_REF",
  "spec_commit": "$SPEC_COMMIT",
  "wasm_tools": "$WASM_TOOLS_VER",
  "converted_files": $OK,
  "failed_files": $FAIL
}
EOF

echo "Converted $OK/$((OK + FAIL)) official WebAssembly/spec ($SPEC_REF @ $(echo "$SPEC_COMMIT" | cut -c1-12)) .wast files -> parity/spec/json/"
if [ "$FAIL" -gt 0 ]; then
  echo "Failed files:$FAILED_LIST" >&2
fi
