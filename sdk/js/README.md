# `bloodywasm` JavaScript / TypeScript SDK

Zero-dependency ESM + TypeScript SDK wrapping `dist/bloodywasm.wasm` — a pure-Blood (`caps: []`, zero `unsafe`), zero-import WebAssembly runtime executing guest `.wasm` modules inside WebAssembly.

Works in **Node 20+/24+**, **browsers**, **Deno**, and **Bun**.

## Quick Start

First build `dist/bloodywasm.wasm` from the repo root:

```sh
./scripts/build.sh --release
```

Then import and run guest WebAssembly modules:

```js
import { BloodyWasm, Val } from './sdk/js/index.mjs';

// Auto-locates ../../dist/bloodywasm.wasm in Node; pass Uint8Array or URL in browsers
const runtime = await BloodyWasm.load();

// Validate a guest Wasm binary
const check = runtime.validate(guestWasmBytes, { strictWasm1: true });
if (!check.ok) throw new Error(check.error);

// Single-shot invocation with fuel limit
const res = runtime.run(guestWasmBytes, 'add', [Val.i32(20), Val.i32(22)], {
  maxSteps: 1_000_000,
});
console.log(res.results[0].value); // 42

// Stateful instance handle (globals + linear memory + batch sessions)
const inst = runtime.instantiate(guestWasmBytes);
inst.writeMemory(64, new TextEncoder().encode('hello'));
const [sum] = inst.call('sum_bytes', 64, 5);
const bytes = inst.readMemory(64, 5);
```

## API Summary

- **`BloodyWasm.load(wasmBytesOrUrl?)`**: Loads `bloodywasm.wasm`, verifies zero Wasm imports, initializes runtime state, and manages linear memory buffers automatically (including dynamic output buffer resizing).
- **`runtime.decode(wasmBytes, { strictWasm1? })`**: Binary decoding check.
- **`runtime.validate(wasmBytes, { strictWasm1? })`**: Full decode + static type/stack validation.
- **`runtime.run(wasmBytes, exportName, args?, { maxSteps?, strictWasm1?, wasi? })`**: Decode, validate, instantiate, and invoke one export.
- **`runtime.instantiate(wasmBytes, { maxSteps?, strictWasm1?, wasi? })`**: Returns a `WasmInstance` with:
  - `inst.call(exportName, ...args)` / `inst.tryCall(exportName, ...args)`
  - `inst.getGlobal(exportName)`
  - `inst.writeMemory(addr, bytes)` / `inst.readMemory(addr, len)`
  - `inst.runSession(actions, { stopOnTrap?, commit? })`
  - `inst.lastTrap`, `inst.totalSteps`, `inst.reset()`
- **`Val`**: Lossless value constructors (`Val.i32`, `Val.i64`, `Val.f32`, `Val.f32Bits`, `Val.f64`, `Val.f64Bits`, `Val.v128`) using `DataView` for exact IEEE-754 bit patterns (`-0.0`, NaN payloads, subnormals).

## Running SDK Tests

```sh
node sdk/js/test.mjs
```
