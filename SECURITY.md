# Security Policy

## Scope & Sandbox Guarantees

`bloodywasm` compiles its WebAssembly 1.0 validator, interpreter, multi-module `Store`, virtual WASI Preview 1 host, and zero-import Wasm-in-Wasm target (`core/` and `wasm/`) in pure Blood with `caps: []` (compile-time proven zero host syscalls) and zero `unsafe` blocks. Guest execution is bounded by linear-memory bounds checks and deterministic instruction fuel metering (`--fuel` / `maxSteps`).

> **Pre-alpha notice:** Blood (`blood-lang.org`) is an early pre-alpha compiler whose ownership checker and toolchain are still evolving. Review upstream [Blood security notes](https://github.com/anomalyco/blood/blob/dev/.github/SECURITY.md) before deploying untrusted workloads in production.

## Reporting a Vulnerability

If you discover a validator bypass, out-of-bounds memory access, fuel-metering bypass, virtual WASI sandbox escape, or crash on malformed `.wasm` binaries:

1. **Preferred:** Open a private report via GitHub Security Advisories on [`ilyasakin/bloodywasm`](https://github.com/ilyasakin/bloodywasm/security/advisories/new).
2. **Email:** Send details and a minimal `.wasm` / `.wat` reproduction to `ashnwor@gmail.com`.

Please avoid opening public issues for unpatched security vulnerabilities. We aim to acknowledge reports within 72 hours.
