# `bloodywasm`

Zero-dependency ESM and TypeScript SDK bundling `bloodywasm.wasm` — a pure-Blood (`caps: []`, zero `unsafe`, **0 host imports**) WebAssembly 1.0 and WASI Preview 1 interpreter with per-instruction fuel metering.

- **Zero host imports:** `WebAssembly.Module.imports(mod).length === 0` — no filesystem, network, or host syscalls.
- **Deterministic fuel metering:** Bounds guest execution with exact `maxSteps` limits in Node.js 20+, browsers, Deno, and Bun.
- **Virtual WASI Preview 1:** In-memory `wasi_snapshot_preview1` support (stdio, args, env, sandboxed VFS, deterministic clocks and PRNG) running inside `bloodywasm.wasm`.

## Installation

```sh
npm install bloodywasm
```

## Quick Start

```js
import { BloodyWasm, Val } from 'bloodywasm';

// Loads the bundled zero-import bloodywasm.wasm; pass Uint8Array or URL to override
const runtime = await BloodyWasm.load();

// Validate a guest Wasm binary
const check = runtime.validate(guestWasmBytes, { strictWasm1: true });
if (!check.ok) throw new Error(check.error);

// Single-shot invocation with fuel limit
const res = runtime.run(guestWasmBytes, 'add', [Val.i32(20), Val.i32(22)], {
  maxSteps: 1_000_000,
});
console.log(res.results[0].value); // 42

// Stateful instance handle (globals, linear memory, and batch sessions)
const inst = runtime.instantiate(guestWasmBytes);
inst.writeMemory(64, new TextEncoder().encode('hello'));
const [sum] = inst.call('sum_bytes', 64, 5);
const bytes = inst.readMemory(64, 5);

// Virtual WASI Preview 1 execution
const wasiRes = runtime.run(wasiGuestBytes, '_start', [], {
  wasi: { enabled: true, args: ['guest.wasm'], env: { RUNTIME: 'bloodywasm' } },
});
console.log(wasiRes.stdoutText, wasiRes.exitCode);
```

## API Reference

- `BloodyWasm.load(wasmBytesOrUrl?)` — loads `bloodywasm.wasm`, verifies 0 host imports, initializes runtime state, and manages linear memory buffers automatically (including dynamic output resizing).
- `runtime.decode(wasmBytes, { strictWasm1? })` — binary decoding check.
- `runtime.validate(wasmBytes, { strictWasm1? })` — binary decode and static type/stack validation.
- `runtime.run(wasmBytes, exportName, args?, { maxSteps?, strictWasm1?, wasi? })` — decode, validate, instantiate, and invoke one export.
- `runtime.instantiate(wasmBytes, { maxSteps?, strictWasm1?, wasi? })` — returns a `WasmInstance` with `call`, `tryCall`, `getGlobal`, `writeMemory`, `readMemory`, `runSession`, `lastTrap`, `totalSteps`, and `reset`.
- `Val` — lossless value constructors (`Val.i32`, `Val.i64`, `Val.f32`, `Val.f32Bits`, `Val.f64`, `Val.f64Bits`, `Val.v128`) using `DataView` for exact IEEE-754 bit patterns (`-0.0`, NaN payloads, subnormals).

## Running Tests

```sh
node sdk/js/test.mjs
```

## Links

- Live Demo: [ilyasakin.dev/bloodywasm](https://ilyasakin.dev/bloodywasm/)
- Source & Conformance: [github.com/ilyasakin/bloodywasm](https://github.com/ilyasakin/bloodywasm)
- Security Policy: [SECURITY.md](https://github.com/ilyasakin/bloodywasm/blob/main/SECURITY.md)
- License: MIT © 2026 İlyas Akın
