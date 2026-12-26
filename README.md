# bloodywasm

A **pure Blood (`caps: []`) WebAssembly 1.0 runtime** (plus bulk memory & integer SIMD extensions) with **zero `unsafe` blocks** and compile-time proven **zero host syscalls** — compiling from one codebase to both **native binaries (`dist/bloodywasm`)** and **zero-import WebAssembly (`dist/bloodywasm.wasm`)** for deterministic Wasm-in-Wasm execution.

## Architecture

| Package | Path | Capabilities | Purpose |
|---|---|---|---|
| `bloodywasm` | `core/` | `caps: []` | Pure-Blood Wasm runtime core (zero `unsafe`, zero host syscalls) |
| `bloodywasm.cli` | `cli/` | `caps: [.Stdio, .Env, .Fs]` | Native CLI runner (`--json-stdio`) |
| `bloodywasm.wasm` | `wasm/` | `caps: []` | Zero-import Wasm build (`@export("bloodywasm_run_json")`) for Wasm-in-Wasm |
| Parity & Spec Harness | `parity/` | Node 24 V8 | 3-way parity, official `WebAssembly/spec` runner, and `bloodkit.wasm` inception tests |

### Core Modules (`core/src/`, `caps: []`)

| Module | Responsibility |
|---|---|
| `types.blood` | Wasm 1.0 + bulk-memory + `v128` SIMD IR, bit-exact `Val` (`I32`/`I64`/`F32`/`F64`/`V128`), sections 1–12, `DecodeConfig`, `ValidationError` |
| `leb128.blood` | Strict canonical LEB128 (`u32`, `i32`, `s33`, `i64`), IEEE-754 `f32`/`f64`/`v128` bit readers, hex codecs |
| `memory.blood` | Bounds-checked linear memory (`u64` overflow-safe), all 8/16/32/64/128-bit load/store widths, `memory.copy` / `memory.fill` |
| `num_ops.blood` | All 86 spec-exact pure-Blood `i32`/`i64`/`f32`/`f64` arithmetic, bitwise, NaN-canonicalizing, rounding, and trapping/saturating truncation ops |
| `decoder.blood` | Strict binary decoder (`strict_wasm1` toggle) validating section ordering, canonical LEB128, UTF-8 names, reserved bytes, and opcodes |
| `validator.blood` | Complete Wasm 1.0 static module & Appendix A polymorphic operand-stack / control-frame validator (`validate_module`) |
| `vm.blood` | Iterative explicit-frame stack VM (`Vec<Frame>`), fuel metering, tables/`elem`/`call_indirect`, `br_table`, `start`, multi-value blocks, built-in `spectest` imports, bulk memory & integer SIMD |
| `api.blood` | JSON API (`run`, `decode`, `validate`, stateful multi-action `session` with `$N`/`*_from_step` step refs and bit-exact `f32`/`f64` values) |

## Quickstart

Requires [Blood](https://blood-lang.org) (`v0.0.23+`), Node 20+ (tested on Node 24), `wasm-ld` (via `scripts/wasm-ld`), and `wasm-tools` (for converting official `WebAssembly/spec` `.wast` suites).

```sh
export PATH="$HOME/.blood/bin:$PATH"

# 1. Typecheck, unit tests (native & VM), and lint
blood check && blood test && blood lint

# 2. Build Native (dist/bloodywasm) and zero-import Wasm-in-Wasm (dist/bloodywasm.wasm)
./scripts/build.sh

# 3. 3-way differential parity (V8 WebAssembly == Native == Wasm-in-Wasm)
node parity/run.mjs

# 4. Official WebAssembly/spec (w3c-1.0) core test suite + Wasm-in-Wasm parity
node parity/spec_runner.mjs --strict-wasm1 --parity

# 5. bloodkit.wasm inception integration test (Native + Wasm^3)
node parity/inception_bloodkit.mjs
```

To regenerate the spec conformance scoreboard below directly from the built binaries:

```sh
node parity/spec_runner.mjs --strict-wasm1 --parity --write-scoreboard README.md
```

## Spec Conformance Scoreboard

<!-- SPEC_SCOREBOARD_START -->
### Official `WebAssembly/spec` (`w3c-1.0` @ `f750d21dcc`) Core Test Suite

**Overall Binary Conformance:** **18280 / 18290 (99.9%)** across **74 spec files** (10 failed, 77 skipped cross-module/register, 492 WAT text-syntax skipped, 13.45s).
**Wasm-in-Wasm Parity (Native == `dist/bloodywasm.wasm`):** **2552 / 2552 (100.0%)**

| Assertion Kind | Passed | Failed | Skipped | Pass % |
|---|---:|---:|---:|---:|
| `assert_return` | 15738 | 10 | 45 | 99.9% |
| `assert_trap` | 449 | 0 | 12 | 100.0% |
| `assert_exhaustion` | 15 | 0 | 0 | 100.0% |
| `assert_invalid` | 989 | 0 | 0 | 100.0% |
| `assert_malformed` | 662 | 0 | 0 | 100.0% |
| `assert_unlinkable` | 95 | 0 | 0 | 100.0% |
| `assert_uninstantiable` | 1 | 0 | 1 | 100.0% |
| `action` | 42 | 0 | 0 | 100.0% |
| `module` | 289 | 0 | 19 | 100.0% |

<details>
<summary>Per-file breakdown (74 files)</summary>

| Spec File | Passed | Failed | Skipped | Pass % |
|---|---:|---:|---:|---:|
| `address.wast` | 238 | 0 | 0 | 100.0% |
| `align.wast` | 108 | 0 | 0 | 100.0% |
| `binary-leb128.wast` | 81 | 0 | 0 | 100.0% |
| `binary.wast` | 84 | 0 | 0 | 100.0% |
| `block.wast` | 168 | 0 | 0 | 100.0% |
| `br.wast` | 83 | 0 | 0 | 100.0% |
| `br_if.wast` | 117 | 0 | 0 | 100.0% |
| `br_table.wast` | 167 | 0 | 0 | 100.0% |
| `break-drop.wast` | 3 | 0 | 0 | 100.0% |
| `call.wast` | 82 | 0 | 0 | 100.0% |
| `call_indirect.wast` | 140 | 0 | 0 | 100.0% |
| `comments.wast` | 4 | 0 | 0 | 100.0% |
| `const.wast` | 390 | 0 | 0 | 100.0% |
| `conversions.wast` | 434 | 0 | 0 | 100.0% |
| `custom.wast` | 10 | 0 | 0 | 100.0% |
| `data.wast` | 45 | 0 | 0 | 100.0% |
| `elem.wast` | 43 | 5 | 2 | 89.6% |
| `endianness.wast` | 68 | 0 | 0 | 100.0% |
| `exports.wast` | 80 | 0 | 0 | 100.0% |
| `f32.wast` | 2511 | 0 | 0 | 100.0% |
| `f32_bitwise.wast` | 363 | 0 | 0 | 100.0% |
| `f32_cmp.wast` | 2406 | 0 | 0 | 100.0% |
| `f64.wast` | 2511 | 0 | 0 | 100.0% |
| `f64_bitwise.wast` | 363 | 0 | 0 | 100.0% |
| `f64_cmp.wast` | 2406 | 0 | 0 | 100.0% |
| `fac.wast` | 6 | 0 | 0 | 100.0% |
| `float_exprs.wast` | 804 | 0 | 0 | 100.0% |
| `float_literals.wast` | 83 | 0 | 0 | 100.0% |
| `float_memory.wast` | 84 | 0 | 0 | 100.0% |
| `float_misc.wast` | 440 | 0 | 0 | 100.0% |
| `forward.wast` | 4 | 0 | 0 | 100.0% |
| `func.wast` | 105 | 0 | 0 | 100.0% |
| `func_ptrs.wast` | 33 | 0 | 0 | 100.0% |
| `global.wast` | 77 | 0 | 0 | 100.0% |
| `i32.wast` | 443 | 0 | 0 | 100.0% |
| `i64.wast` | 389 | 0 | 0 | 100.0% |
| `if.wast` | 140 | 0 | 0 | 100.0% |
| `imports.wast` | 107 | 0 | 17 | 100.0% |
| `inline-module.wast` | 1 | 0 | 0 | 100.0% |
| `int_exprs.wast` | 89 | 0 | 0 | 100.0% |
| `int_literals.wast` | 30 | 0 | 0 | 100.0% |
| `labels.wast` | 28 | 0 | 0 | 100.0% |
| `left-to-right.wast` | 95 | 0 | 0 | 100.0% |
| `linking.wast` | 35 | 5 | 58 | 87.5% |
| `load.wast` | 83 | 0 | 0 | 100.0% |
| `local_get.wast` | 35 | 0 | 0 | 100.0% |
| `local_set.wast` | 52 | 0 | 0 | 100.0% |
| `local_tee.wast` | 96 | 0 | 0 | 100.0% |
| `loop.wast` | 78 | 0 | 0 | 100.0% |
| `memory.wast` | 67 | 0 | 0 | 100.0% |
| `memory_grow.wast` | 89 | 0 | 0 | 100.0% |
| `memory_redundancy.wast` | 7 | 0 | 0 | 100.0% |
| `memory_size.wast` | 38 | 0 | 0 | 100.0% |
| `memory_trap.wast` | 171 | 0 | 0 | 100.0% |
| `names.wast` | 482 | 0 | 0 | 100.0% |
| `nop.wast` | 87 | 0 | 0 | 100.0% |
| `return.wast` | 83 | 0 | 0 | 100.0% |
| `select.wast` | 110 | 0 | 0 | 100.0% |
| `skip-stack-guard-page.wast` | 10 | 0 | 0 | 100.0% |
| `stack.wast` | 4 | 0 | 0 | 100.0% |
| `start.wast` | 17 | 0 | 0 | 100.0% |
| `store.wast` | 60 | 0 | 0 | 100.0% |
| `switch.wast` | 27 | 0 | 0 | 100.0% |
| `table.wast` | 0 | 0 | 0 | — |
| `token.wast` | 0 | 0 | 0 | — |
| `traps.wast` | 32 | 0 | 0 | 100.0% |
| `type.wast` | 3 | 0 | 0 | 100.0% |
| `unreachable.wast` | 63 | 0 | 0 | 100.0% |
| `unreached-invalid.wast` | 111 | 0 | 0 | 100.0% |
| `unwind.wast` | 49 | 0 | 0 | 100.0% |
| `utf8-custom-section-id.wast` | 176 | 0 | 0 | 100.0% |
| `utf8-import-field.wast` | 176 | 0 | 0 | 100.0% |
| `utf8-import-module.wast` | 176 | 0 | 0 | 100.0% |
| `utf8-invalid-encoding.wast` | 0 | 0 | 0 | — |

</details>
<!-- SPEC_SCOREBOARD_END -->

## Wasm³ Inception: Running `bloodkit.wasm` Inside `bloodywasm`

[`parity/inception_bloodkit.mjs`](parity/inception_bloodkit.mjs) loads [`bloodkit.wasm`](../bloodkit/dist/bloodkit.wasm) (~1.83 MB pure-Blood virtual Bash + VFS interpreter compiled to WebAssembly with zero imports) and executes 4 end-to-end Bash/VFS workloads (`vfs-redirect`, `pipeline-head-tail-wc`, `vars-env-test`, `vfs-cp-mv-rm-diff`) through its full memory/JSON ABI (`__wasm_call_ctors` → `blood_alloc` → `mem_write_hex` → `bloodkit_run_json` → `mem_read_hex` → `blood_free`) across three layers:

1. **Oracle:** Node 24 V8 `WebAssembly` running `bloodkit.wasm` directly.
2. **Native (`dist/bloodywasm`):** pure-Blood native VM executing `bloodkit.wasm` (**4/4 byte-for-byte identical** to V8, ~35–61ms per script, 260k–542k VM steps).
3. **Wasm³ (`V8 → dist/bloodywasm.wasm → bloodkit.wasm`):** V8 executing `bloodywasm.wasm` executing `bloodkit.wasm` executing virtual Bash (**100% byte-for-byte identical** to V8, ~120ms, 260k VM steps, ~75 MiB host Wasm memory).
