#!/usr/bin/env node
/**
 * Reproducible Benchmark Suite for bloodywasm.
 *
 * Benchmarks 4 workloads across up to 4 WebAssembly runtimes:
 *   - bloodywasm Native (`dist/bloodywasm`, pure-Blood interpreter)
 *   - bloodywasm Wasm-in-Wasm (`dist/bloodywasm.wasm` running on Node V8)
 *   - Node V8 WebAssembly (JIT)
 *   - wasmtime CLI (if installed on PATH; shows `n/a` otherwise)
 *
 * Workloads:
 *   1. Recursive Fibonacci (`fib(N)`) — call/frame & branch dispatch throughput
 *   2. Linear Memory Copy (`memory.copy` 64 KiB x N + checksum) — bulk memory bandwidth
 *   3. SHA-256-like Bitwise & Rotation Mix (i32/i64 rotr/xor/add) — ALU & scalar loop speed
 *   4. `bloodkit.wasm` Startup + Bash/VFS JSON Execution — real-world 1.83 MB pure-Blood guest
 *
 * Usage:
 *   node bench/run.mjs
 *   node bench/run.mjs --markdown
 *   node bench/run.mjs --runs 5
 *   node bench/run.mjs --fib-n 25
 *   node bench/run.mjs --json
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { arch, cpus, platform, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const nativeBin = join(rootDir, 'dist', 'bloodywasm');
const wasmPath = join(rootDir, 'dist', 'bloodywasm.wasm');

// --- Minimal Wasm binary assembler ---
const I32 = 0x7f;
const I64 = 0x7e;
const VOID = 0x40;

function uleb(n) {
  const out = [];
  let v = n >>> 0;
  do {
    let b = v & 0x7f;
    v >>>= 7;
    if (v !== 0) b |= 0x80;
    out.push(b);
  } while (v !== 0);
  return out;
}

function sleb32(n) {
  const out = [];
  let v = n | 0;
  while (true) {
    const b = v & 0x7f;
    v >>= 7;
    if ((v === 0 && (b & 0x40) === 0) || (v === -1 && (b & 0x40) !== 0)) {
      out.push(b);
      break;
    }
    out.push(b | 0x80);
  }
  return out;
}

function sleb64(n) {
  const out = [];
  let v = BigInt.asIntN(64, BigInt(n));
  while (true) {
    const b = Number(v & 0x7fn);
    v >>= 7n;
    if ((v === 0n && (b & 0x40) === 0) || (v === -1n && (b & 0x40) !== 0)) {
      out.push(b);
      break;
    }
    out.push(b | 0x80);
  }
  return out;
}

function strBytes(s) {
  const b = [...new TextEncoder().encode(s)];
  return [...uleb(b.length), ...b];
}

function section(id, payload) {
  return [id, ...uleb(payload.length), ...payload];
}

function buildModule({ types = [], funcs = [], memories = [], exports = [] }) {
  const bytes = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  if (types.length) {
    const p = [...uleb(types.length)];
    for (const t of types) {
      p.push(0x60, ...uleb(t.params.length), ...t.params, ...uleb(t.results.length), ...t.results);
    }
    bytes.push(...section(1, p));
  }
  if (funcs.length) {
    bytes.push(...section(3, [...uleb(funcs.length), ...funcs.flatMap((f) => uleb(f.type))]));
  }
  if (memories.length) {
    const p = [...uleb(memories.length)];
    for (const m of memories) {
      if (m.max != null) p.push(0x01, ...uleb(m.min), ...uleb(m.max));
      else p.push(0x00, ...uleb(m.min));
    }
    bytes.push(...section(5, p));
  }
  if (exports.length) {
    const p = [...uleb(exports.length)];
    for (const e of exports) {
      p.push(...strBytes(e.name), e.kind ?? 0, ...uleb(e.index));
    }
    bytes.push(...section(7, p));
  }
  if (funcs.length) {
    const p = [...uleb(funcs.length)];
    for (const f of funcs) {
      const locals = f.locals || [];
      const body = [...uleb(locals.length)];
      for (const [count, vt] of locals) {
        body.push(...uleb(count), vt);
      }
      body.push(...f.code, 0x0b);
      p.push(...uleb(body.length), ...body);
    }
    bytes.push(...section(10, p));
  }
  return Uint8Array.from(bytes);
}

// --- Workload 1: Recursive Fibonacci ---
// fib(n): if (n < 2) n else fib(n-1) + fib(n-2)
const fibWasm = buildModule({
  types: [{ params: [I32], results: [I32] }],
  funcs: [
    {
      type: 0,
      code: [
        0x20, 0, 0x41, ...sleb32(2), 0x48, // n < 2
        0x04, I32,
          0x20, 0,
        0x05,
          0x20, 0, 0x41, ...sleb32(1), 0x6b, 0x10, 0,
          0x20, 0, 0x41, ...sleb32(2), 0x6b, 0x10, 0,
          0x6a,
        0x0b,
      ],
    },
  ],
  exports: [{ name: 'fib', index: 0 }],
});

// --- Workload 2: Linear Memory Copy (64 KiB x iters via memory.copy + word-copy checksum) ---
// mem_copy_bench(iters):
//   - Seeds page 0 (0..65536) with 32-bit pattern (addr ^ 0x5a5a5a5a)
//   - Loops `iters` times: memory.copy(65536, 0, 65536) then memory.copy(0, 65536, 65536)
//   - Returns XOR+ADD checksum of page 1 words so all runtimes prove byte-exact copy.
const memCopyWasm = buildModule({
  types: [{ params: [I32], results: [I32] }],
  memories: [{ min: 2, max: 2 }],
  funcs: [
    {
      type: 0,
      // locals: 0=iters, 1=i, 2=acc
      locals: [[2, I32]],
      code: [
        // Seed page 0: for (i = 0; i < 65536; i += 4) store32(i, (i * 2654435761) ^ 0x5a5a5a5a)
        0x41, ...sleb32(0), 0x21, 1,
        0x02, VOID,
          0x03, VOID,
            0x20, 1, 0x41, ...sleb32(65536), 0x4e, // i >= 65536
            0x0d, 1,
            0x20, 1,
            0x20, 1, 0x41, ...sleb32(-1640531535), 0x6c,
            0x41, ...sleb32(0x5a5a5a5a), 0x73,
            0x36, 2, 0, // i32.store
            0x20, 1, 0x41, ...sleb32(4), 0x6a, 0x21, 1,
            0x0c, 0,
          0x0b,
        0x0b,

        // Copy loop: for (i = 0; i < iters; i++) { memory.copy(65536, 0, 65536); memory.copy(0, 65536, 65536); }
        0x41, ...sleb32(0), 0x21, 1,
        0x02, VOID,
          0x03, VOID,
            0x20, 1, 0x20, 0, 0x4e, // i >= iters
            0x0d, 1,
            0x41, ...sleb32(65536), 0x41, ...sleb32(0), 0x41, ...sleb32(65536), 0xfc, 0x0a, 0x00, 0x00,
            0x41, ...sleb32(0), 0x41, ...sleb32(65536), 0x41, ...sleb32(65536), 0xfc, 0x0a, 0x00, 0x00,
            0x20, 1, 0x41, ...sleb32(1), 0x6a, 0x21, 1,
            0x0c, 0,
          0x0b,
        0x0b,

        // Checksum page 1 (65536..131072) in 4-byte steps
        0x41, ...sleb32(65536), 0x21, 1,
        0x41, ...sleb32(0), 0x21, 2,
        0x02, VOID,
          0x03, VOID,
            0x20, 1, 0x41, ...sleb32(131072), 0x4e,
            0x0d, 1,
            0x20, 2,
            0x20, 1, 0x28, 2, 0, // i32.load
            0x73, // xor
            0x41, ...sleb32(5), 0x77, // i32.rotl 5
            0x41, ...sleb32(0x9e3779b9 | 0), 0x6a, // add
            0x21, 2,
            0x20, 1, 0x41, ...sleb32(4), 0x6a, 0x21, 1,
            0x0c, 0,
          0x0b,
        0x0b,
        0x20, 2,
      ],
    },
  ],
  exports: [{ name: 'mem_copy_bench', index: 0 }],
});

// --- Workload 3: SHA-256-like Bitwise & Rotation Mix (i32 + i64 rotr/xor/add) ---
// sha_mix(rounds):
//   Runs `rounds` SHA-256-style compression steps using 32-bit Sigma0/Sigma1/Ch/Maj
//   with i32.rotr/xor/and/add PLUS a 64-bit SplitMix/SipHash-style i64.rotr/xor/add accumulator.
const shaMixWasm = buildModule({
  types: [{ params: [I32], results: [I32] }],
  funcs: [
    {
      type: 0,
      // locals:
      //   0: rounds (param i32)
      //   1: a, 2: b, 3: c, 4: d, 5: e, 6: i, 7: t1 (i32)
      //   8: acc64 (i64)
      locals: [
        [7, I32],
        [1, I64],
      ],
      code: [
        // Init SHA-256 IV-like state
        0x41, ...sleb32(0x6a09e667 | 0), 0x21, 1, // a
        0x41, ...sleb32(0xbb67ae85 | 0), 0x21, 2, // b
        0x41, ...sleb32(0x3c6ef372 | 0), 0x21, 3, // c
        0x41, ...sleb32(0xa54ff53a | 0), 0x21, 4, // d
        0x41, ...sleb32(0x510e527f | 0), 0x21, 5, // e
        0x41, ...sleb32(0), 0x21, 6,              // i = 0
        0x42, ...sleb64(0x243f6a8885a308d3n), 0x21, 8, // acc64

        0x02, VOID,
          0x03, VOID,
            0x20, 6, 0x20, 0, 0x4e, // i >= rounds
            0x0d, 1,

            // t1 = e + (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((b & c) ^ (d & i)) + 0x428a2f98
            0x20, 5,
            0x20, 1, 0x41, ...sleb32(2), 0x78,
            0x20, 1, 0x41, ...sleb32(13), 0x78,
            0x73,
            0x20, 1, 0x41, ...sleb32(22), 0x78,
            0x73,
            0x6a,
            0x20, 2, 0x20, 3, 0x71,
            0x20, 4, 0x20, 6, 0x71,
            0x73,
            0x6a,
            0x41, ...sleb32(0x428a2f98 | 0), 0x6a,
            0x21, 7,

            // Rotate 32-bit registers: e=d, d=c, c=b, b=a, a=t1 + rotr(b^c, 6)
            0x20, 4, 0x21, 5,
            0x20, 3, 0x21, 4,
            0x20, 2, 0x21, 3,
            0x20, 1, 0x21, 2,
            0x20, 7,
            0x20, 2, 0x20, 3, 0x73, 0x41, ...sleb32(6), 0x78,
            0x6a,
            0x21, 1,

            // 64-bit rotation + xor + add mix: acc64 = rotr64(acc64 ^ extend_u(a), 17) + 0x9e3779b97f4a7c15
            0x20, 8,
            0x20, 1, 0xad, // i64.extend_i32_u
            0x85, // i64.xor
            0x42, ...sleb64(17n), 0x8a, // i64.rotr
            0x42, ...sleb64(0x9e3779b97f4a7c15n), 0x7c, // i64.add
            0x21, 8,

            // i++
            0x20, 6, 0x41, ...sleb32(1), 0x6a, 0x21, 6,
            0x0c, 0,
          0x0b,
        0x0b,

        // return a ^ b ^ c ^ d ^ e ^ i32.wrap_i64(acc64 ^ (acc64 >> 32))
        0x20, 1, 0x20, 2, 0x73, 0x20, 3, 0x73, 0x20, 4, 0x73, 0x20, 5, 0x73,
        0x20, 8, 0x20, 8, 0x42, ...sleb64(32n), 0x88, 0x85, 0xa7,
        0x73,
      ],
    },
  ],
  exports: [{ name: 'sha_mix', index: 0 }],
});

function parseArgs(argv) {
  const opts = {
    markdown: false,
    json: false,
    runs: 3,
    fibN: 28,
    memIters: 1000,
    shaRounds: 200_000,
    skipWasm3: false,
    nativeBin: nativeBin,
    wasmPath: wasmPath,
    bloodkitWasm: process.env.BLOODKIT_WASM || null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--markdown' || a === '--md') opts.markdown = true;
    else if (a === '--json') opts.json = true;
    else if (a === '--skip-wasm3') opts.skipWasm3 = true;
    else if (a === '--runs') opts.runs = Math.max(1, Number(argv[++i]));
    else if (a === '--fib-n') opts.fibN = Number(argv[++i]);
    else if (a === '--mem-iters') opts.memIters = Number(argv[++i]);
    else if (a === '--sha-rounds') opts.shaRounds = Number(argv[++i]);
    else if (a === '--native') opts.nativeBin = resolve(process.cwd(), argv[++i]);
    else if (a === '--wasm') opts.wasmPath = resolve(process.cwd(), argv[++i]);
    else if (a === '--bloodkit-wasm') opts.bloodkitWasm = resolve(process.cwd(), argv[++i]);
    else if (a === '-h' || a === '--help') {
      console.log(`Usage: node bench/run.mjs [options]
  --markdown              Print Markdown benchmark table ready for README.md
  --json                  Print raw JSON benchmark results
  --runs <N>              Measured runs per workload/runtime (default: 3)
  --fib-n <N>             Fibonacci argument N (default: 28)
  --mem-iters <N>         Number of 64 KiB round-trip memory.copy iterations (default: 1000)
  --sha-rounds <N>        Number of SHA-256-like bitwise/rotation rounds (default: 200000)
  --native <path>         Path to bloodywasm native binary (default: dist/bloodywasm)
  --wasm <path>           Path to bloodywasm.wasm (default: dist/bloodywasm.wasm)
  --skip-wasm3            Skip Wasm-in-Wasm column
  --bloodkit-wasm <path>  Path to bloodkit.wasm`);
      process.exit(0);
    } else {
      console.error(`Unknown option: ${a}`);
      process.exit(2);
    }
  }
  return opts;
}

function resolveBloodkitWasm(explicitPath) {
  const candidates = [];
  if (explicitPath) candidates.push(explicitPath);
  candidates.push(resolve(rootDir, '..', 'bloodkit', 'dist', 'bloodkit.wasm'));
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: rootDir,
      encoding: 'utf8',
    }).trim();
    const mainRepoRoot = resolve(rootDir, commonDir, '..');
    candidates.push(resolve(mainRepoRoot, '..', 'bloodkit', 'dist', 'bloodkit.wasm'));
  } catch {
    // ignore
  }
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  return null;
}

function detectWasmtime() {
  const res = spawnSync('wasmtime', ['--version'], { encoding: 'utf8', timeout: 5000 });
  if (res.error || res.status !== 0) return null;
  return res.stdout.trim();
}

function median(arr) {
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function measure(fn, runs, warmup = 1) {
  let expected;
  for (let i = 0; i < warmup; i++) {
    expected = fn();
  }
  const times = [];
  for (let i = 0; i < runs; i++) {
    const t0 = performance.now();
    const res = fn();
    const dt = performance.now() - t0;
    if (res !== expected) {
      throw new Error(`Non-deterministic result: ${res} !== ${expected}`);
    }
    times.push(dt);
  }
  return {
    medianMs: median(times),
    minMs: Math.min(...times),
    maxMs: Math.max(...times),
    result: expected,
  };
}

function toHex(u8) {
  return Buffer.from(u8).toString('hex');
}

function runNativeJson(binPath, req) {
  const res = spawnSync(binPath, ['--json-stdio'], {
    input: JSON.stringify(req),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`native exited ${res.status}: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

function createWasmInWasmRunner(modPath) {
  const mod = new WebAssembly.Module(readFileSync(modPath));
  const inst = new WebAssembly.Instance(mod, {});
  const e = inst.exports;
  if (typeof e.__wasm_call_ctors === 'function') e.__wasm_call_ctors();
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  return function runJson(req, initialOutCap = 256 * 1024) {
    const reqBytes = enc.encode(JSON.stringify(req));
    const inPtr = e.blood_alloc(reqBytes.length, 16) >>> 0;
    let outCap = initialOutCap;
    let outPtr = e.blood_alloc(outCap, 16) >>> 0;
    try {
      new Uint8Array(e.memory.buffer, inPtr, reqBytes.length).set(reqBytes);
      let n = Number(e.bloodywasm_run_json(inPtr, reqBytes.length, outPtr, outCap));
      if (n < 0) {
        e.blood_free(outPtr, outCap);
        outCap = -n + 4096;
        outPtr = e.blood_alloc(outCap, 16) >>> 0;
        new Uint8Array(e.memory.buffer, inPtr, reqBytes.length).set(reqBytes);
        n = Number(e.bloodywasm_run_json(inPtr, reqBytes.length, outPtr, outCap));
      }
      return JSON.parse(dec.decode(new Uint8Array(e.memory.buffer, outPtr, n)));
    } finally {
      e.blood_free(inPtr, reqBytes.length);
      e.blood_free(outPtr, outCap);
    }
  };
}

function runWasmtimeInvoke(filePath, exportName, argStr) {
  const res = spawnSync('wasmtime', ['run', '--invoke', exportName, filePath, argStr], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) throw new Error(`wasmtime exited ${res.status}: ${res.stderr}`);
  const lines = res.stdout
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  return lines[lines.length - 1];
}

function runBloodkitV8(bloodkitBytes, reqObj) {
  const mod = new WebAssembly.Module(bloodkitBytes);
  const inst = new WebAssembly.Instance(mod, {});
  const e = inst.exports;
  e.__wasm_call_ctors();
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const reqBytes = enc.encode(JSON.stringify(reqObj));
  const inPtr = e.blood_alloc(reqBytes.length, 16) >>> 0;
  const outCap = 65_536;
  const outPtr = e.blood_alloc(outCap, 16) >>> 0;
  try {
    new Uint8Array(e.memory.buffer, inPtr, reqBytes.length).set(reqBytes);
    const n = Number(e.bloodkit_run_json(inPtr, reqBytes.length, outPtr, outCap));
    if (n < 0) throw new Error(`bloodkit_run_json returned ${n}`);
    return dec.decode(new Uint8Array(e.memory.buffer, outPtr, n));
  } finally {
    e.blood_free(inPtr, reqBytes.length);
    e.blood_free(outPtr, outCap);
  }
}

function buildBloodkitSessionReq(bloodkitHex, reqObj) {
  const reqBytes = Buffer.from(JSON.stringify(reqObj), 'utf8');
  const reqLen = reqBytes.length;
  const outCap = 65_536;
  return {
    wasm_hex: bloodkitHex,
    mode: 'session',
    strict_wasm1: false,
    stop_on_trap: true,
    max_steps: 200_000_000,
    actions: [
      { op: 'invoke', export: '__wasm_call_ctors', args: [] },
      { op: 'invoke', export: 'blood_alloc', args: [{ kind: 'i32', value: String(reqLen) }, { kind: 'i32', value: '16' }] },
      { op: 'invoke', export: 'blood_alloc', args: [{ kind: 'i32', value: String(outCap) }, { kind: 'i32', value: '16' }] },
      { op: 'mem_write_hex', addr_from_step: 1, addr_from_idx: 0, data_hex: reqBytes.toString('hex') },
      {
        op: 'invoke',
        export: 'bloodkit_run_json',
        args: [
          { kind: 'i32', value: '$1' },
          { kind: 'i32', value: String(reqLen) },
          { kind: 'i32', value: '$2' },
          { kind: 'i32', value: String(outCap) },
        ],
      },
      { op: 'mem_read_hex', addr_from_step: 2, addr_from_idx: 0, len_from_step: 4, len_from_idx: 0 },
      { op: 'invoke', export: 'blood_free', args: [{ kind: 'i32', value: '$1' }, { kind: 'i32', value: String(reqLen) }] },
      { op: 'invoke', export: 'blood_free', args: [{ kind: 'i32', value: '$2' }, { kind: 'i32', value: String(outCap) }] },
    ],
  };
}

function fmtMs(val) {
  if (val == null) return 'n/a';
  if (val < 1) return `${val.toFixed(2)} ms`;
  if (val < 100) return `${val.toFixed(1)} ms`;
  return `${Math.round(val)} ms`;
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!existsSync(opts.nativeBin)) {
    console.error(`Missing ${opts.nativeBin}; run ./scripts/build.sh first.`);
    process.exit(1);
  }
  const hasWasm = !opts.skipWasm3 && existsSync(opts.wasmPath);
  const runWasmJson = hasWasm ? createWasmInWasmRunner(opts.wasmPath) : null;
  const wasmtimeVersion = detectWasmtime();
  const bloodkitPath = resolveBloodkitWasm(opts.bloodkitWasm);

  const tmpDir = mkdtempSync(join(tmpdir(), 'bloodywasm-bench-'));
  const rows = [];

  try {
    const simpleWorkloads = [
      {
        id: 'fib',
        label: `Recursive Fibonacci \`fib(${opts.fibN})\``,
        wasm: fibWasm,
        export: 'fib',
        arg: opts.fibN,
        maxSteps: 100_000_000,
      },
      {
        id: 'memcopy',
        label: `Linear Memory Copy (64 KiB x ${opts.memIters * 2} \`memory.copy\`)`,
        wasm: memCopyWasm,
        export: 'mem_copy_bench',
        arg: opts.memIters,
        maxSteps: 100_000_000,
      },
      {
        id: 'sha_mix',
        label: `SHA-256-like Bitwise/Rotr Mix (${opts.shaRounds.toLocaleString('en-US')} rounds)`,
        wasm: shaMixWasm,
        export: 'sha_mix',
        arg: opts.shaRounds,
        maxSteps: 100_000_000,
      },
    ];

    for (const w of simpleWorkloads) {
      const wasmFile = join(tmpDir, `${w.id}.wasm`);
      writeFileSync(wasmFile, w.wasm);
      const req = {
        wasm_hex: toHex(w.wasm),
        mode: 'run',
        strict_wasm1: false,
        export: w.export,
        args: [{ kind: 'i32', value: String(w.arg) }],
        max_steps: w.maxSteps,
      };

      // 1. V8 WebAssembly (compile + instantiate + call)
      const v8 = measure(() => {
        const mod = new WebAssembly.Module(w.wasm);
        const inst = new WebAssembly.Instance(mod, {});
        return String(inst.exports[w.export](w.arg) | 0);
      }, opts.runs);

      // 2. bloodywasm Native
      let steps = 0;
      const native = measure(() => {
        const resp = runNativeJson(opts.nativeBin, req);
        if (!resp.ok) throw new Error(`native failed: ${resp.trap_kind} ${resp.error}`);
        steps = resp.steps;
        return String(resp.results[0].value);
      }, opts.runs);
      if (native.result !== v8.result) {
        throw new Error(`${w.id} parity mismatch: native=${native.result} vs v8=${v8.result}`);
      }

      // 3. bloodywasm Wasm-in-Wasm
      let wasm3 = null;
      if (runWasmJson) {
        wasm3 = measure(() => {
          const resp = runWasmJson(req);
          if (!resp.ok) throw new Error(`wasm-in-wasm failed: ${resp.trap_kind} ${resp.error}`);
          return String(resp.results[0].value);
        }, opts.runs);
        if (wasm3.result !== v8.result) {
          throw new Error(`${w.id} parity mismatch: wasm3=${wasm3.result} vs v8=${v8.result}`);
        }
      }

      // 4. wasmtime CLI
      let wt = null;
      if (wasmtimeVersion) {
        wt = measure(() => runWasmtimeInvoke(wasmFile, w.export, String(w.arg)), opts.runs);
        if (wt.result !== v8.result) {
          throw new Error(`${w.id} parity mismatch: wasmtime=${wt.result} vs v8=${v8.result}`);
        }
      }

      rows.push({
        id: w.id,
        label: w.label,
        v8Ms: v8.medianMs,
        wasmtimeMs: wt ? wt.medianMs : null,
        nativeMs: native.medianMs,
        wasm3Ms: wasm3 ? wasm3.medianMs : null,
        steps,
        result: v8.result,
      });
    }

    // Workload 4: bloodkit.wasm startup + real Bash/VFS JSON execution
    if (bloodkitPath) {
      const bloodkitBytes = readFileSync(bloodkitPath);
      const bloodkitHex = toHex(bloodkitBytes);
      const bkReqObj = {
        script: 'echo hello > a.txt && echo world >> a.txt && cat < a.txt',
        stdin: '',
        cwd: '/work',
        files: [],
        env: [],
      };
      const sessionReq = buildBloodkitSessionReq(bloodkitHex, bkReqObj);

      const v8 = measure(() => runBloodkitV8(bloodkitBytes, bkReqObj), opts.runs);

      let steps = 0;
      const native = measure(() => {
        const resp = runNativeJson(opts.nativeBin, sessionReq);
        if (!resp.ok || !resp.action_results?.[5]?.ok) {
          throw new Error(`bloodkit native failed: ${resp.error || JSON.stringify(resp)}`);
        }
        steps = resp.steps;
        return Buffer.from(resp.action_results[5].data_hex, 'hex').toString('utf8');
      }, opts.runs);
      if (native.result !== v8.result) {
        throw new Error(`bloodkit parity mismatch between native and V8`);
      }

      let wasm3 = null;
      if (runWasmJson) {
        wasm3 = measure(() => {
          const resp = runWasmJson(sessionReq, 512 * 1024);
          if (!resp.ok || !resp.action_results?.[5]?.ok) {
            throw new Error(`bloodkit wasm3 failed: ${resp.error || JSON.stringify(resp)}`);
          }
          return Buffer.from(resp.action_results[5].data_hex, 'hex').toString('utf8');
        }, Math.min(opts.runs, 3));
        if (wasm3.result !== v8.result) {
          throw new Error(`bloodkit parity mismatch between wasm3 and V8`);
        }
      }

      const bkMiB = (bloodkitBytes.length / (1024 * 1024)).toFixed(2);
      rows.push({
        id: 'bloodkit',
        label: `\`bloodkit.wasm\` Startup + Bash/VFS JSON Exec (${bkMiB} MiB)`,
        v8Ms: v8.medianMs,
        wasmtimeMs: null, // multi-step host-memory ABI not directly invokable via `wasmtime --invoke`
        nativeMs: native.medianMs,
        wasm3Ms: wasm3 ? wasm3.medianMs : null,
        steps,
        result: 'ok',
        wasmtimeNote: 'n/a (host ABI)',
      });
    } else {
      rows.push({
        id: 'bloodkit',
        label: '`bloodkit.wasm` Startup + Bash/VFS JSON Exec',
        v8Ms: null,
        wasmtimeMs: null,
        nativeMs: null,
        wasm3Ms: null,
        steps: 0,
        result: 'skipped (bloodkit.wasm not found)',
      });
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  const envInfo = {
    os: `${platform()} ${arch()}`,
    cpu: cpus()[0]?.model?.trim() || 'unknown',
    node: process.version,
    wasmtime: wasmtimeVersion || 'not installed',
    runs: opts.runs,
  };

  if (opts.json) {
    console.log(JSON.stringify({ env: envInfo, benchmarks: rows }, null, 2));
    return;
  }

  const mdLines = [
    `| Workload | Node V8 Wasm (JIT) | \`wasmtime\` CLI | \`bloodywasm\` Native | \`bloodywasm\` Wasm-in-Wasm | VM Steps |`,
    `|---|---:|---:|---:|---:|---:|`,
  ];
  for (const r of rows) {
    const wtCell = r.wasmtimeMs != null ? fmtMs(r.wasmtimeMs) : (r.wasmtimeNote || 'n/a');
    const stepsCell = r.steps ? r.steps.toLocaleString('en-US') : '—';
    mdLines.push(
      `| ${r.label} | ${fmtMs(r.v8Ms)} | ${wtCell} | ${fmtMs(r.nativeMs)} | ${fmtMs(r.wasm3Ms)} | ${stepsCell} |`,
    );
  }
  const wtFooter = wasmtimeVersion ? wasmtimeVersion : 'wasmtime not installed';
  const mdFooter = `\n> Measured on ${envInfo.os} (${envInfo.cpu}), Node ${envInfo.node}, ${wtFooter} (median of ${envInfo.runs} runs; end-to-end compile/decode + instantiate + execute per invocation).`;

  if (opts.markdown) {
    console.log(mdLines.join('\n') + '\n' + mdFooter);
    return;
  }

  console.log('=== bloodywasm Benchmark Suite ===');
  console.log(`  Host:     ${envInfo.os} (${envInfo.cpu})`);
  console.log(`  Node:     ${envInfo.node}`);
  console.log(`  wasmtime: ${envInfo.wasmtime}`);
  console.log(`  Runs:     median of ${envInfo.runs} (+1 warmup)`);
  console.log('');
  for (const r of rows) {
    const wt = r.wasmtimeMs != null ? fmtMs(r.wasmtimeMs) : (r.wasmtimeNote || 'n/a');
    console.log(
      `  ${r.id.padEnd(10)} V8=${fmtMs(r.v8Ms).padStart(9)}  wasmtime=${wt.padStart(14)}  Native=${fmtMs(r.nativeMs).padStart(9)}  Wasm^3=${fmtMs(r.wasm3Ms).padStart(9)}  steps=${String(r.steps).padStart(10)}`,
    );
  }
  console.log('\nMarkdown table (--markdown):');
  console.log(mdLines.join('\n'));
  console.log(mdFooter);
}

main();
