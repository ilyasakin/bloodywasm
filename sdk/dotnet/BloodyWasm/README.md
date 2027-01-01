# `BloodyWasm`

.NET SDK (`net6.0+`) embedding `bloodywasm.wasm` — a pure-Blood (`caps: []`, zero `unsafe`, **0 host imports**) WebAssembly 1.0 and WASI Preview 1 interpreter with per-instruction fuel metering executed via Wasmtime.

- **Zero host imports:** Verifies `module.Imports.Count == 0` on load — no filesystem, network, or host syscalls.
- **Deterministic fuel metering:** Bounds guest execution with exact `MaxSteps` limits and deterministic trap reporting.
- **Virtual WASI Preview 1:** In-memory `wasi_snapshot_preview1` support (stdio, args, env, sandboxed VFS, deterministic clocks and PRNG).

## Installation

```sh
dotnet add package BloodyWasm
```

## Quick Start

```csharp
using BloodyWasm;

using var runtime = new BloodyWasmRuntime();

var check = runtime.Validate(guestWasmBytes, strictWasm1: true);
if (!check.Ok) throw new Exception(check.Error);

var res = runtime.Run(
    guestWasmBytes,
    "add",
    new[] { WasmVal.I32(20), WasmVal.I32(22) },
    new RunOptions { MaxSteps = 1_000_000 });

Console.WriteLine($"ok={res.Ok} value={res.Results[0].AsInt32()} steps={res.Steps}");
```

## API Overview

- `new BloodyWasmRuntime(byte[]? wasmBytes = null)` — loads the embedded `bloodywasm.wasm` into Wasmtime and verifies 0 host imports.
- `runtime.Decode(byte[] moduleBytes, bool strictWasm1 = false) -> ValidationResult`
- `runtime.Validate(byte[] moduleBytes, bool strictWasm1 = false) -> ValidationResult`
- `runtime.Run(byte[] moduleBytes, string exportName, IEnumerable<WasmVal>? args = null, RunOptions? options = null) -> RunResult`
- `runtime.RawRunJson(string requestJson) -> JsonDocument`
- `WasmVal` — lossless typed constructors (`I32`, `I64`, `F32`, `F32Bits`, `F64`, `F64Bits`) and accessors (`AsInt32`, `AsInt64`, `AsSingle`, `AsDouble`).

## Links

- Live Demo: [ilyasakin.dev/bloodywasm](https://ilyasakin.dev/bloodywasm/)
- Source & Conformance: [github.com/ilyasakin/bloodywasm](https://github.com/ilyasakin/bloodywasm)
- Security Policy: [SECURITY.md](https://github.com/ilyasakin/bloodywasm/blob/main/SECURITY.md)
- License: MIT © 2026 İlyas Akın
