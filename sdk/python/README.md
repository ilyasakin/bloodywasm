# `bloodywasm` (Python SDK)

Pure-Blood (`caps: []`, zero `unsafe`) **WebAssembly 1.0 + WASI Preview 1** interpreter with exact per-instruction fuel metering, bundled as a **zero-import WebAssembly** module via `wasmtime`.

## Install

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
