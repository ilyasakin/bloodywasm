#!/usr/bin/env sh
set -eu

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="$HOME/.blood/bin:$PATH"

mkdir -p "$ROOT/dist"
cd "$ROOT"

echo "Building native binary -> dist/bloodywasm"
blood build bloodywasm.cli.main -o dist/bloodywasm

echo "Building wasm-in-wasm module -> dist/bloodywasm.wasm"
BLOOD_WASM_LD="$ROOT/scripts/wasm-ld" blood build bloodywasm.wasm --target wasm32-unknown-unknown --emit cdylib -o dist/bloodywasm.wasm

ls -lh dist/bloodywasm dist/bloodywasm.wasm
