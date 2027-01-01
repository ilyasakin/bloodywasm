# `bloodywasm`

Python 3.10+ SDK bundling `bloodywasm.wasm` — a pure-Blood (`caps: []`, zero `unsafe`, **0 host imports**) WebAssembly 1.0 and WASI Preview 1 interpreter with per-instruction fuel metering executed via Wasmtime.

- **Zero host imports:** `bloodywasm.wasm` declares 0 WebAssembly host imports — no filesystem, network, or host syscalls.
- **Deterministic fuel metering:** Bounds guest execution with exact `max_steps` limits and deterministic trap reporting.
- **Virtual WASI Preview 1:** In-memory `wasi_snapshot_preview1` support (stdio, args, env, sandboxed VFS, deterministic clocks and PRNG).

## Installation

```sh
pip install bloodywasm
```

## Quick Start

```python
from bloodywasm import BloodyWasmRuntime, Val

with BloodyWasmRuntime() as rt:
    check = rt.validate(guest_wasm_bytes, strict_wasm1=True)
    assert check.ok

    res = rt.run(
        guest_wasm_bytes,
        "add",
        [Val.i32(20), Val.i32(22)],
        max_steps=1_000_000,
    )
    print(res.ok, res.results[0].value, res.steps)
```

## API Reference

- `BloodyWasmRuntime(*, wasm_bytes=None)` — context-managed runtime loading the bundled `bloodywasm.wasm` into Wasmtime and verifying 0 host imports.
  - `rt.decode(wasm_bytes, *, strict_wasm1=False) -> ValidationResult`
  - `rt.validate(wasm_bytes, *, strict_wasm1=False) -> ValidationResult`
  - `rt.run(wasm_bytes, export_name, args=(), *, max_steps=None, strict_wasm1=False, wasi=None) -> RunResult`
  - `rt.raw_run_json(request) -> dict[str, Any]`
  - `rt.close()`
- `validate(...)` / `run(...)` — top-level helpers backed by a shared compiled module.
- `Val` — lossless constructors (`Val.i32`, `Val.i64`, `Val.f32`, `Val.f32_bits`, `Val.f64`, `Val.f64_bits`, `Val.v128`).

## Links

- Live Demo: [ilyasakin.dev/bloodywasm](https://ilyasakin.dev/bloodywasm/)
- Source & Conformance: [github.com/ilyasakin/bloodywasm](https://github.com/ilyasakin/bloodywasm)
- Security Policy: [SECURITY.md](https://github.com/ilyasakin/bloodywasm/blob/main/SECURITY.md)
- License: MIT © 2026 İlyas Akın
