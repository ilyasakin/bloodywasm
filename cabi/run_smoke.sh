#!/usr/bin/env sh
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
DIST="$ROOT/dist"

OS_NAME="$(uname -s)"
case "$OS_NAME" in
  Darwin)
    LIB_FILE="$DIST/libbloodywasm.dylib"
    ;;
  *)
    LIB_FILE="$DIST/libbloodywasm.so"
    ;;
esac

if [ ! -f "$DIST/bloodywasm.h" ] || [ ! -f "$LIB_FILE" ]; then
  echo "Missing C ABI artifacts ($LIB_FILE / $DIST/bloodywasm.h). Run ./scripts/build.sh --emit-c first." >&2
  exit 1
fi

CC="${CC:-clang}"
BIN="$(mktemp "${TMPDIR:-/tmp}/bloodywasm_cabi_smoke.XXXXXX")"
trap 'rm -f "$BIN"' EXIT

echo "Compiling C ABI smoke test with $CC against $LIB_FILE ..."
"$CC" -std=c11 -Wall -Wextra -Werror \
  -I"$DIST" \
  "$ROOT/cabi/smoke_test.c" \
  -L"$DIST" -lbloodywasm \
  -Wl,-rpath,"$DIST" \
  -o "$BIN"

echo "Running C ABI smoke test ..."
"$BIN"
