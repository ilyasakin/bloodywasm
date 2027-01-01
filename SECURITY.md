# Security Policy

## Scope & Architecture

`bloodywasm` compiles its WebAssembly 1.0 binary decoder, static validator, multi-module `Store`, iterative stack VM, virtual WASI Preview 1 host, and zero-import Wasm/C ABI target (`core/` and `wasm/`) in pure Blood with:

- **`caps: []` (Zero Capabilities):** Compile-time verified zero host syscalls in `core/` and `wasm/`. The VM core has no network, filesystem, process, clock, or environment capabilities.
- **Zero `unsafe`:** No `unsafe` blocks and no `std.Unsafe` usage anywhere in `core/` or `wasm/`.
- **Zero-Import WebAssembly:** `bloodywasm.wasm` compiles with `WebAssembly.Module.imports(mod).length === 0` — it cannot reach browser DOM, `fetch`, `fs`, or any host API.
- **Deterministic Fuel Metering & Memory Isolation:** Guest execution is bounded by linear-memory bounds checks, explicit heap call-frame stacks (`Vec<Frame>`), and per-instruction fuel limits (`--fuel` / `maxSteps`). Virtual WASI Preview 1 runs entirely in memory with sandboxed preopens, deterministic clocks/PRNG, and captured stdio.
- **CLI Capability Boundary:** Host filesystem access (`--dir`) is isolated to `cli/` (`caps: [.Stdio, .Env, .Fs]`) and never enters `core/` or `wasm/`.

> **Pre-alpha notice:** Blood (`blood-lang.org`) is an early pre-alpha compiler whose ownership checker and toolchain are still evolving. Review upstream [Blood security notes](https://github.com/anomalyco/blood/blob/dev/.github/SECURITY.md).

## Reporting a Vulnerability

If you discover a validator bypass, out-of-bounds memory access, fuel-metering bypass, virtual WASI sandbox escape, or crash on malformed `.wasm` binaries:

1. **Preferred:** Open a private report via GitHub Security Advisories on [`ilyasakin/bloodywasm`](https://github.com/ilyasakin/bloodywasm/security/advisories/new).
2. **Email:** Send details and a minimal `.wasm` / `.wat` reproduction to `me@ilyasakin.dev`.
