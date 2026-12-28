# Swarm Handoff — `bloodywasm`

> Origin conversation: [Setup & Architecture](conversation://9423bd7b-0892-445e-b9a5-713c9d5ed4e3)
> Commit email requirement: `git config user.email` is already set to `ashnwor@gmail.com` in this repo — preserve it on all commits.

## Goal
Build **`bloodywasm`**: a **pure Blood (`caps: []`, zero `unsafe`) WebAssembly 1.0/2.0 runtime** compiling to both **native binaries (`dist/bloodywasm`)** and **WebAssembly (`dist/bloodywasm.wasm` — Wasm-in-Wasm inception!)**, verified 1:1 against **Node 24 V8 `WebAssembly`** and the official **`WebAssembly/spec`** core test suite — culminating in running **`bloodkit.wasm`** inside `bloodywasm`!

## Environment & Blood v0.0.25 Ground Truth
- Blood `0.0.25` is installed at `/Users/ilyasakin/.blood/bin/blood`.
- **Mandatory reading before writing Blood code:**
  - `/Users/ilyasakin/.blood/toolchains/v0.0.25/share/skill/SKILL.md`
  - `blood guide language`, `blood guide effects`, `blood guide std`, `blood guide testing`
- Key Blood v0.0.25 rules:
  - `self` is a reserved keyword — name method receivers `c: Cursor`, `m: LinearMemory`, `inst: Instance`.
  - Use `@overflow(wrap)` for Wasm wrapping integer arithmetic (Blood traps on overflow by default!).
  - Core package `core/package.blood` MUST stay `caps: []` with zero `std.Unsafe`.
  - Wasm linking uses `BLOOD_WASM_LD="$PWD/scripts/wasm-ld"`.

## Verification Gate (Run Before Every Land)
```sh
export PATH="$HOME/.blood/bin:$PATH"
blood check && blood test && blood lint
./scripts/build.sh
node parity/run.mjs  # 3-way parity: V8 WebAssembly == Native == Wasm-in-Wasm
```

## Current Baseline
- Pure-Blood Wasm 1.0 decoder + linear memory + stack VM + fuel metering (`caps: []`).
- Verified 3-way parity (`V8 == Native == Wasm-in-Wasm`) across numeric ops, wraparound, loops, recursion, linear memory + active data segments, globals, and traps.

## Suggested Swarm Workstreams (Clean File Boundaries)
1. **Full Wasm 1.0 Instruction Set & Floats (`core/src/types.blood`, `decoder.blood`, `vm.blood`):**
   - Complete `i32`/`i64` ops (`clz`, `ctz`, `popcnt`, `rotl`, `rotr`, `i64` div_u/rem_u/shifts/bitwise/unsigned compares, sign-extension ops).
   - Full IEEE-754 `f32`/`f64` decode, arithmetic, comparisons, NaN canonicalization, `reinterpret`/`convert`/`trunc_sat`.
   - Complete memory load/store widths (`load8_s/u`, `load16_s/u`, `i64.load32_s/u`, `store16`, `i64.store32`, `memory.copy`, `memory.fill`, passive data segments).
   - Tables, `elem` segments, `call_indirect`, `br_table`, multi-value blocks, `start` section, and host imports!
2. **Spec Validator (`core/src/validator.blood`):**
   - Full Wasm 1.0 static type/stack validator matching `assert_invalid` / `assert_malformed` in `WebAssembly/spec`.
3. **Official `WebAssembly/spec` Test Suite Runner (`parity/`):**
   - Add Docker `wabt` (`wast2json`) or pre-converted official `WebAssembly/spec/test/core/*.wast` suite, run `assert_return` / `assert_trap` / `assert_invalid` / `assert_malformed`, and generate an automated spec conformance scoreboard for `README.md`.
4. **WASI Preview 1 + `bloodkit.wasm` Inception Demo (`core/src/wasi.blood`, `cli/`, `web/`):**
   - Add host import wiring + minimal WASI preview1 (`fd_write`, `args_get`, `proc_exit`) AND a demo executing `../bloodkit/dist/bloodkit.wasm` directly inside `bloodywasm`!

## Ready-to-Paste `/swarm` Prompt
> Read `HANDOFF.md` and `/Users/ilyasakin/.blood/toolchains/v0.0.25/share/skill/SKILL.md`. Coordinate a swarm to expand `bloodywasm` into a spec-tested Wasm 1.0 runtime in pure Blood (`caps: []`, zero `unsafe`): finish full i32/i64/f32/f64 ops, tables/`call_indirect`/`br_table`, static validator, wire the official `WebAssembly/spec` core test suite (tracking pass % in README), keep 100% Native == Wasm-in-Wasm parity, and add an inception integration test that runs `../bloodkit/dist/bloodkit.wasm` inside `bloodywasm`. Keep `git config user.email` as `ashnwor@gmail.com`.
