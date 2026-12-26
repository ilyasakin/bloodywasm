#!/usr/bin/env sh
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$HOME/.blood/bin:$PATH"

RELEASE=0
EMIT_C=0

usage() {
  cat <<'EOF'
Usage: ./scripts/build.sh [options]

Options:
  --release   Build with --release --opt z --lto full and report raw/gzip/brotli sizes
  --emit-c    Also build C ABI shared library (dist/libbloodywasm.{dylib,so}) + dist/bloodywasm.h
  --all       Run --release --emit-c
  -h, --help  Show this help
EOF
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --release)
      RELEASE=1
      ;;
    --emit-c)
      EMIT_C=1
      ;;
    --all)
      RELEASE=1
      EMIT_C=1
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
  esac
  shift
done

mkdir -p "$ROOT/dist"
cd "$ROOT"

OS_NAME="$(uname -s)"
case "$OS_NAME" in
  Darwin)
    C_LIB_EXT="dylib"
    ;;
  *)
    C_LIB_EXT="so"
    ;;
esac
C_LIB_OUT="dist/libbloodywasm.$C_LIB_EXT"

format_size_pair() {
  bytes="$1"
  awk -v b="$bytes" 'BEGIN { printf "%7d B (%5.1f KiB)", b, b / 1024.0 }'
}

report_artifact_sizes() {
  file="$1"
  raw="$(wc -c < "$file" | tr -d '[:space:]')"
  gz="$(gzip -9 -c "$file" | wc -c | tr -d '[:space:]')"
  raw_fmt="$(format_size_pair "$raw")"
  gz_fmt="$(format_size_pair "$gz")"
  if command -v brotli >/dev/null 2>&1; then
    br="$(brotli -Z -c "$file" | wc -c | tr -d '[:space:]')"
    br_fmt="$(format_size_pair "$br")"
  else
    br_fmt="       n/a (no brotli)"
  fi
  printf "  %-26s  %s  %s  %s\n" "$file" "$raw_fmt" "$gz_fmt" "$br_fmt"
}

if [ "$RELEASE" -eq 1 ]; then
  echo "Building native binary (release, --opt z --lto full) -> dist/bloodywasm"
  blood build bloodywasm.cli.main --release --opt z --lto full -o dist/bloodywasm

  echo "Building wasm-in-wasm module (release, --opt z --lto full) -> dist/bloodywasm.wasm"
  BLOOD_WASM_LD="$ROOT/scripts/wasm-ld" blood build bloodywasm.wasm \
    --target wasm32-unknown-unknown --emit cdylib --release --opt z --lto full \
    -o dist/bloodywasm.wasm
else
  echo "Building native binary -> dist/bloodywasm"
  blood build bloodywasm.cli.main -o dist/bloodywasm

  echo "Building wasm-in-wasm module -> dist/bloodywasm.wasm"
  BLOOD_WASM_LD="$ROOT/scripts/wasm-ld" blood build bloodywasm.wasm \
    --target wasm32-unknown-unknown --emit cdylib \
    -o dist/bloodywasm.wasm
fi

if [ "$EMIT_C" -eq 1 ]; then
  if [ "$RELEASE" -eq 1 ]; then
    echo "Building C ABI shared library (release, --opt z --lto full) -> $C_LIB_OUT + dist/bloodywasm.h"
    blood build bloodywasm.wasm --release --opt z --lto full \
      --emit cdylib --emit-header dist/bloodywasm.h -o "$C_LIB_OUT"
  else
    echo "Building C ABI shared library -> $C_LIB_OUT + dist/bloodywasm.h"
    blood build bloodywasm.wasm \
      --emit cdylib --emit-header dist/bloodywasm.h -o "$C_LIB_OUT"
  fi
fi

if [ "$RELEASE" -eq 1 ]; then
  echo ""
  echo "Release artifact sizes (--release --opt z --lto full):"
  printf "  %-26s  %-21s  %-21s  %-21s\n" "Artifact" "Raw" "gzip -9" "brotli -Z"
  printf "  %-26s  %-21s  %-21s  %-21s\n" "--------------------------" "---------------------" "---------------------" "---------------------"
  report_artifact_sizes "dist/bloodywasm"
  report_artifact_sizes "dist/bloodywasm.wasm"
  if [ "$EMIT_C" -eq 1 ]; then
    report_artifact_sizes "$C_LIB_OUT"
  fi
else
  if [ "$EMIT_C" -eq 1 ]; then
    ls -lh dist/bloodywasm dist/bloodywasm.wasm "$C_LIB_OUT" dist/bloodywasm.h
  else
    ls -lh dist/bloodywasm dist/bloodywasm.wasm
  fi
fi
