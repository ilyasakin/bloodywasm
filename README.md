# bloodywasm

A **pure Blood (`caps: []`) WebAssembly runtime** with zero `unsafe` blocks and compile-time proven zero host syscalls — compiling to both **native binaries** and **WebAssembly** (Wasm-in-Wasm inception!).

## Architecture

| Package | Path | Capabilities | Purpose |
|---|---|---|---|
| `bloodywasm` | `core/` | `caps: []` | Binary decoder, LEB128, linear memory, stack VM, fuel metering, JSON API |
| `bloodywasm.cli` | `cli/` | `caps: [.Stdio, .Env, .Fs]` | Native CLI runner (`--json-stdio`) |
| `bloodywasm.wasm` | `wasm/` | `caps: []` | Zero-import Wasm build (`@export("bloodywasm_run_json")`) for Wasm-in-Wasm |
| Parity harness | `parity/` | Node 24 V8 | 3-way differential verification: V8 `WebAssembly` == Native == Wasm-in-Wasm |

## Quickstart

```sh
export PATH="$HOME/.blood/bin:$PATH"
blood check && blood test
./scripts/build.sh
node parity/run.mjs
```
