<p align="center">
  <img src="docs/assets/bloodywasm-banner.png" alt="bloodywasm — Zero-Import WebAssembly 1.0 and WASI Preview 1 Runtime" width="100%" />
</p>

<p align="center">
  <a href="https://ilyasakin.dev/bloodywasm/"><img src="https://img.shields.io/badge/Live%20Demo-ilyasakin.dev%2Fbloodywasm-e5192e?style=for-the-badge" alt="Live Demo" /></a>
  <a href="https://www.npmjs.com/package/bloodywasm"><img src="https://img.shields.io/npm/v/bloodywasm?style=for-the-badge&logo=npm&color=cb3837" alt="npm" /></a>
  <a href="https://pypi.org/project/bloodywasm/"><img src="https://img.shields.io/pypi/v/bloodywasm?style=for-the-badge&logo=pypi&logoColor=white&color=3775a9" alt="PyPI" /></a>
  <a href="https://www.nuget.org/packages/BloodyWasm"><img src="https://img.shields.io/nuget/v/BloodyWasm?style=for-the-badge&logo=nuget&color=004880" alt="NuGet" /></a>
  <a href="https://github.com/ilyasakin/homebrew-tap"><img src="https://img.shields.io/badge/Homebrew-bloodywasm-fbb040?style=for-the-badge&logo=homebrew&logoColor=white" alt="Homebrew" /></a>
  <a href="LICENSE"><img src="https://img.shields.io/badge/License-MIT-0f172a?style=for-the-badge" alt="MIT License" /></a>
</p>

# bloodywasm

A deterministic WebAssembly 1.0 and WASI Preview 1 interpreter (with bulk-memory and `v128` SIMD support) written in pure [Blood](https://blood-lang.org) (`caps: []` in `core/` and `wasm/`, zero `unsafe`, **0 WebAssembly host imports**).

From one codebase, it builds a native CLI (`441.7 KiB`), a C11 shared library (`343.6 KiB`), and a self-contained `418.9 KiB` (`90.3 KiB` Brotli) `.wasm` runtime with per-instruction fuel metering and an in-memory virtual WASI Preview 1 host. It passes all 18,367 binary assertions in the official W3C WebAssembly 1.0 core test suite with identical results across Native and Wasm-in-Wasm builds.

> **Try it live in your browser (client-side, no server calls):** **[ilyasakin.dev/bloodywasm](https://ilyasakin.dev/bloodywasm/)** · [Mirror](https://bloodywasm.bloodpkgs.org/)

---

## Install & Quick Start

```sh
npm i bloodywasm                        # JavaScript / TypeScript (Node, Browser, Deno, Bun)
pip install bloodywasm                  # Python 3.10+ (bundled zero-import Wasm)
dotnet add package BloodyWasm           # .NET 6+ (NuGet)
brew install ilyasakin/tap/bloodywasm   # Native CLI (macOS arm64)
```

### JavaScript / TypeScript

```js
import { BloodyWasm, Val } from 'bloodywasm';

const runtime = await BloodyWasm.load(); // loads bundled bloodywasm.wasm, verifies 0 host imports

// Validate and invoke a guest module with an instruction fuel limit
const check = runtime.validate(guestBytes, { strictWasm1: true });
const res = runtime.run(guestBytes, 'add', [Val.i32(20), Val.i32(22)], { maxSteps: 1_000_000 });
console.log(res.results[0].value); // 42

// Stateful instance (globals, linear memory, and batch sessions)
const inst = runtime.instantiate(statefulBytes);
inst.writeMemory(128, new Uint8Array([10, 20, 30, 40]));
const [sum] = inst.call('sum_bytes', 128, 4); // 100

// Virtual WASI Preview 1 inside bloodywasm.wasm
const wasiRes = runtime.run(wasiGuestBytes, '_start', [], {
  wasi: { enabled: true, args: ['guest.wasm'], env: { RUNTIME: 'bloodywasm' } },
});
console.log(wasiRes.stdoutText, wasiRes.exitCode);
```

### Native CLI

```sh
bloodywasm validate module.wasm --strict-wasm1
bloodywasm inspect module.wasm
bloodywasm run app.wasm --dir ./work --env MODE=prod --fuel 50000000 -- arg1 arg2
bloodywasm run math.wasm --invoke add 20 22
```

<details>
<summary><strong>Python, .NET / C#, and C11 ABI examples</strong></summary>

#### Python

```python
from bloodywasm import BloodyWasmRuntime, Val

with BloodyWasmRuntime() as rt:
    res = rt.run(guest_bytes, "add", [Val.i32(20), Val.i32(22)], max_steps=1_000_000)
    print(res.results[0].value)  # 42
```

#### .NET / C#

```csharp
using BloodyWasm;

using var rt = new BloodyWasmRuntime();
var res = rt.Run(guestBytes, "add", new[] { WasmVal.I32(20), WasmVal.I32(22) }, maxSteps: 1_000_000);
Console.WriteLine(res.Results[0].AsInt32()); // 42
```

#### C11 Shared Library (`libbloodywasm.{dylib,so}` + `bloodywasm.h`)

Build with `./scripts/build.sh --release --emit-c` and link against `dist/libbloodywasm.{dylib,so}`:

```c
#include "bloodywasm.h"

blood_thread_enter();
uint32_t abi = bloodywasm_abi_version(); // 1
uint8_t out[4096];
int64_t n = bloodywasm_run_json((const uint8_t *)req_json, strlen(req_json), out, sizeof(out));
// If n < 0, allocate (-n) bytes and retry; check blood_last_trap_code() == 0.
blood_thread_leave();
```

Run the 6-case C11 smoke test (`clang -std=c11 -Wall -Wextra -Werror`):

```sh
./scripts/build.sh --release --emit-c && sh ./cabi/run_smoke.sh
```

</details>

---

## Scope & Trade-offs

`bloodywasm` is a pure interpreter, not a JIT compiler. In browsers and server workloads that require peak compute throughput, native JIT runtimes (V8, Wasmtime) are orders of magnitude faster. `bloodywasm` targets environments similar to `wasmi` where deterministic execution, zero dynamic codegen, and minimal host surface matter more than raw throughput:

| Property | `bloodywasm` (`core/`, `wasm/`) | Typical JIT Wasm Runtime (V8, Wasmtime) |
| --- | --- | --- |
| Execution model | Pure iterative interpreter (no `MAP_JIT` / RWX memory) | Native machine-code JIT / AOT compiler |
| Capability boundary | `caps: []`, zero `unsafe`, 0 Wasm host imports | Large C++/Rust runtime with OS memory-mapping syscalls |
| Fuel metering | Exact per-instruction `--fuel` / `maxSteps` limits in CLI, C ABI, and browser Wasm | Supported in some native runtimes; unavailable in browser `WebAssembly.instantiate` |
| WASI Preview 1 | Deterministic in-memory virtual VFS, clocks, PRNG, and stdio (identical in CLI and Wasm) | Host-backed or external JS shim |
| Artifact footprint | `418.9 KiB` Wasm (`90.3 KiB` Br) / `441.7 KiB` CLI / `343.6 KiB` C library | Multi-MB runtime or full browser engine |

**Limitations & notes:**
- **Specification scope:** Full WebAssembly 1.0 core binary specification plus bulk-memory (`memory.copy`, `memory.fill`), select `v128` SIMD instructions, and virtual WASI Preview 1 (`wasi_snapshot_preview1`). Post-1.0 proposals such as GC, threads, and the Component Model are not implemented.
- **Performance:** As an interpreter, CPU-bound loops run significantly slower than V8 or Wasmtime (see benchmarks below).
- **Toolchain maturity:** [Blood](https://blood-lang.org) is a pre-alpha compiler; see [`SECURITY.md`](SECURITY.md) for capability boundaries and upstream compiler caveats.

---

## Benchmarks & Release Binary Sizes

Built with `./scripts/build.sh --release --emit-c` (`blood` v0.0.30, `--release --opt z --lto full` on macOS arm64) and benchmarked with `node bench/run.mjs --markdown`:

<!-- BENCHMARKS_START -->
| Workload | Node V8 Wasm (JIT) | `wasmtime` CLI | `bloodywasm` Native | `bloodywasm` Wasm-in-Wasm | VM Steps |
|---|---:|---:|---:|---:|---:|
| Recursive Fibonacci `fib(28)` | 1.4 ms | 20.7 ms | 278 ms | 584 ms | 11,313,023 |
| Linear Memory Copy (64 KiB x 2000 `memory.copy`) | 2.4 ms | 40.4 ms | 178 ms | 196 ms | 574,084 |
| SHA-256-like Bitwise/Rotr Mix (200,000 rounds) | 0.87 ms | 26.1 ms | 148 ms | 163 ms | 11,600,037 |
| `bloodkit.wasm` Startup + Bash/VFS JSON Exec (1.51 MiB) | 0.74 ms | n/a (host ABI) | 88.7 ms | 90.0 ms | 461,203 |

> Measured on darwin arm64 (Apple M3 Pro), Node v24.24.0, wasmtime 52.0.0 (78604e5c0 2026-12-21) (median of 3 runs; end-to-end compile/decode + instantiate + execute per invocation).
<!-- BENCHMARKS_END -->

<!-- RELEASE_SIZES_START -->
| Artifact | Raw | `gzip -9` | `brotli -Z` | Notes |
|---|---:|---:|---:|---|
| `dist/bloodywasm` | 452,279 B (441.7 KiB) | 251,408 B (245.5 KiB) | 207,778 B (202.9 KiB) | Native CLI binary |
| `dist/bloodywasm.wasm` | 428,950 B (418.9 KiB) | 115,747 B (113.0 KiB) | 92,430 B (90.3 KiB) | 0 host imports, Wasm-in-Wasm |
| `dist/libbloodywasm.dylib` | 351,888 B (343.6 KiB) | 187,257 B (182.9 KiB) | 156,764 B (153.1 KiB) | Native C ABI shared library (+ `dist/bloodywasm.h`) |
<!-- RELEASE_SIZES_END -->

---

## Verification & Spec Conformance

| Suite | Scope | Result |
| --- | --- | --- |
| Blood unit tests & lint | `blood check --all-errors && blood lint && blood test` | 52/52 pass, 0 lint findings |
| W3C Wasm 1.0 core spec | `WebAssembly/spec` (`w3c-1.0`) binary assertions (`--strict-wasm1`) | 18,367 / 18,367 pass (0 failed) |
| Native vs Wasm-in-Wasm parity | Spec parity assertions + 3-way V8 differential suite (`parity/run.mjs`) | 2,253 / 2,253 + 21 / 21 pass |
| Nested Wasm-in-Wasm guests | [`parity/inception_bloodkit.mjs`](parity/inception_bloodkit.mjs) (1.51 MiB Bash/VFS, 4 workloads) & [`parity/inception_blooddoom.mjs`](parity/inception_blooddoom.mjs) (301 KiB DOOM E1M1 renderer, 3 workloads, 320×200 RGBA framebuffer SHA-256) | Byte-exact V8 == Native == Wasm-in-Wasm parity |
| C11 & language SDKs | `cabi/run_smoke.sh`, `sdk/js/test.mjs`, Python & .NET SDKs | All checks pass |

Regenerate the conformance scoreboard directly from release binaries:

```sh
node parity/spec_runner.mjs --strict-wasm1 --parity --write-scoreboard README.md
```

<!-- SPEC_SCOREBOARD_START -->
### Official `WebAssembly/spec` (`w3c-1.0` @ `f750d21dcc`) Core Test Suite

**Overall Binary Conformance:** **18367 / 18367 (100.0%)** across **74 spec files** (0 failed, 0 skipped cross-module/register, 492 WAT text-syntax skipped, 13.21s).
**Wasm-in-Wasm Parity (Native == `dist/bloodywasm.wasm`):** **2253 / 2253 (100.0%)**

| Assertion Kind | Passed | Failed | Skipped | Pass % |
|---|---:|---:|---:|---:|
| `assert_return` | 15793 | 0 | 0 | 100.0% |
| `assert_trap` | 461 | 0 | 0 | 100.0% |
| `assert_exhaustion` | 15 | 0 | 0 | 100.0% |
| `assert_invalid` | 989 | 0 | 0 | 100.0% |
| `assert_malformed` | 662 | 0 | 0 | 100.0% |
| `assert_unlinkable` | 95 | 0 | 0 | 100.0% |
| `assert_uninstantiable` | 2 | 0 | 0 | 100.0% |
| `action` | 42 | 0 | 0 | 100.0% |
| `module` | 308 | 0 | 0 | 100.0% |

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
| `elem.wast` | 50 | 0 | 0 | 100.0% |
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
| `imports.wast` | 124 | 0 | 0 | 100.0% |
| `inline-module.wast` | 1 | 0 | 0 | 100.0% |
| `int_exprs.wast` | 89 | 0 | 0 | 100.0% |
| `int_literals.wast` | 30 | 0 | 0 | 100.0% |
| `labels.wast` | 28 | 0 | 0 | 100.0% |
| `left-to-right.wast` | 95 | 0 | 0 | 100.0% |
| `linking.wast` | 98 | 0 | 0 | 100.0% |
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

---

## Architecture

```mermaid
flowchart LR
  IN[".wasm bytes + JSON / CLI args"] --> DEC["decoder.blood\nCanonical LEB128 + Sections"]
  DEC --> VAL["validator.blood\nWasm 1.0 Type & Stack Check"]
  VAL --> STORE["store.blood\nMulti-Module Linking & Tables"]
  STORE --> VM["vm.blood + wasi.blood\nIterative Stack VM + Fuel + Virtual WASI"]
  VM --> OUT["Deterministic Results / Traps / WASI I/O\n(Native CLI === C ABI === bloodywasm.wasm)"]
```

| Component | Path | Capabilities | Role |
| --- | --- | --- | --- |
| Core VM | `core/` | `caps: []` | Binary decoder, Wasm 1.0 validator, multi-module `Store`, iterative stack VM, virtual WASI Preview 1 (0 `unsafe`) |
| Wasm & C ABI | `wasm/` | `caps: []` | Zero-import `bloodywasm.wasm` build & native C ABI shared library (`bloodywasm_run_json`, `bloodywasm_abi_version`) |
| Native CLI | `cli/` | `[.Stdio, .Env, .Fs]` | `run`, `validate`, `inspect`, `--json-stdio`, and host `--dir` VFS synchronization |
| C Embedder Smoke | `cabi/` | C11 (`clang`) | Native C11 smoke tests against `dist/libbloodywasm.{dylib,so}` + `dist/bloodywasm.h` |
| Official SDKs | `sdk/{js,python,dotnet}/` | Zero-import Wasm | [npm](sdk/js/README.md) · [PyPI](sdk/python/README.md) · [NuGet](sdk/dotnet/BloodyWasm/README.md) |
| Web Playground | `web/` | Browser Wasm | Client-side Wasm-in-Wasm and WASI playground ([ilyasakin.dev/bloodywasm](https://ilyasakin.dev/bloodywasm/)) |
| Parity & Benchmarks | `parity/`, `bench/` | Node 24 / `wasmtime` | W3C spec runner, 3-way differential parity, nested guest tests, and benchmark harness |
| Security Policy | [`SECURITY.md`](SECURITY.md) | — | Capability guarantees, compiler caveats, vulnerability reporting |

<details>
<summary><strong>Core module breakdown (<code>core/src/</code>, <code>caps: []</code>, 0 <code>unsafe</code>)</strong></summary>

| Module | Responsibility |
| --- | --- |
| `types.blood` | Wasm 1.0 + bulk-memory + `v128` SIMD IR, bit-exact `Val` (`I32`/`I64`/`F32`/`F64`/`V128`), sections 1–12, `DecodeConfig`, `ValidationError` |
| `leb128.blood` | Canonical LEB128 (`u32`, `i32`, `s33`, `i64`), IEEE-754 `f32`/`f64`/`v128` bit readers, hex codecs |
| `memory.blood` | Bounds-checked linear memory (`u64` overflow-safe), 8/16/32/64/128-bit load/store widths, `memory.copy` / `memory.fill` |
| `num_ops.blood` | Pure-Blood `i32`/`i64`/`f32`/`f64` arithmetic, bitwise, NaN-canonicalizing, rounding, and trapping/saturating truncation ops |
| `decoder.blood` | Strict binary decoder (`strict_wasm1` toggle) validating section ordering, canonical LEB128, UTF-8 names, reserved bytes, and opcodes |
| `validator.blood` | Wasm 1.0 static module and Appendix A polymorphic operand-stack / control-frame validator (`validate_module`) |
| `store.blood` | Multi-module `Store` with shared tables/memories/globals, typed import linking, atomic instantiation, `spectest`, and WASI dispatch hook |
| `vm.blood` | Iterative explicit-frame stack VM (`Vec<Frame>`), fuel metering, cross-module `call`/`call_indirect`, `br_table`, `start`, multi-value blocks, bulk memory & `v128` SIMD |
| `wasi.blood` | Virtual `wasi_snapshot_preview1` host (stdio, preopens, sandboxed VFS, args/env, deterministic clocks/PRNG, `poll_oneoff`, `proc_exit`) |
| `api.blood` | Stateless JSON API (`run`, `decode`, `validate`, `session`, multi-module `script`) with bit-exact float payloads and virtual WASI config/outputs |

</details>

---

## Build from Source

Requires [Blood](https://blood-lang.org) `v0.0.30`, Node.js 20+, `wasm-ld` (via `scripts/wasm-ld`), and `wasm-tools` (for converting official `WebAssembly/spec` `.wast` suites).

```sh
export PATH="$HOME/.blood/bin:$PATH"
blood check --all-errors && blood lint && blood test
./scripts/build.sh --release --emit-c

# Parity, spec, C ABI, SDK, and benchmark verification
node parity/run.mjs
node parity/spec_runner.mjs --strict-wasm1 --parity --fail-on-error
sh ./cabi/run_smoke.sh
node sdk/js/test.mjs
node parity/inception_bloodkit.mjs
node parity/inception_blooddoom.mjs
node bench/run.mjs --markdown
```

---

## License

[MIT License](LICENSE) © 2026 İlyas Akın
