#!/usr/bin/env node
/**
 * 3-Way Differential Parity Harness for bloodywasm:
 *   1. V8 WebAssembly (Node built-in certified Wasm oracle)
 *   2. bloodywasm Native (dist/bloodywasm --json-stdio)
 *   3. bloodywasm Wasm-in-Wasm (dist/bloodywasm.wasm running guest .wasm inside V8!)
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const nativeBin = join(rootDir, 'dist', 'bloodywasm');
const wasmPath = join(rootDir, 'dist', 'bloodywasm.wasm');

// --- Minimal Wasm binary assembler for self-contained differential cases ---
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
  let v = BigInt(n);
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

function buildModule({ types = [], funcs = [], memories = [], globals = [], exports = [], data = [] }) {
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
  if (globals.length) {
    const p = [...uleb(globals.length)];
    for (const g of globals) {
      p.push(g.type, g.mutable ? 1 : 0, ...g.init, 0x0b);
    }
    bytes.push(...section(6, p));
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
  if (data.length) {
    const p = [...uleb(data.length)];
    for (const d of data) {
      p.push(0x00, 0x41, ...sleb32(d.offset), 0x0b, ...uleb(d.bytes.length), ...d.bytes);
    }
    bytes.push(...section(11, p));
  }
  return Uint8Array.from(bytes);
}

function toHex(u8) {
  return [...u8].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// --- Test modules ---
const arithMod = buildModule({
  types: [{ params: [I32, I32], results: [I32] }],
  funcs: [
    { type: 0, code: [0x20, 0, 0x20, 1, 0x6a] }, // add
    { type: 0, code: [0x20, 0, 0x20, 1, 0x6b] }, // sub
    { type: 0, code: [0x20, 0, 0x20, 1, 0x6c] }, // mul
    { type: 0, code: [0x20, 0, 0x20, 1, 0x6d] }, // div_s
    { type: 0, code: [0x20, 0, 0x20, 1, 0x6e] }, // div_u
    { type: 0, code: [0x20, 0, 0x20, 1, 0x6f] }, // rem_s
    { type: 0, code: [0x20, 0, 0x20, 1, 0x74] }, // shl
    { type: 0, code: [0x20, 0, 0x20, 1, 0x76] }, // shr_u
  ],
  exports: [
    { name: 'add', index: 0 },
    { name: 'sub', index: 1 },
    { name: 'mul', index: 2 },
    { name: 'div_s', index: 3 },
    { name: 'div_u', index: 4 },
    { name: 'rem_s', index: 5 },
    { name: 'shl', index: 6 },
    { name: 'shr_u', index: 7 },
  ],
});

// Iterative factorial using block + loop + br_if + local.tee
const factMod = buildModule({
  types: [{ params: [I32], results: [I32] }],
  funcs: [
    {
      type: 0,
      locals: [[1, I32]], // local 1 = acc
      code: [
        0x41, ...sleb32(1), 0x21, 1, // acc = 1
        0x02, VOID, // block
          0x03, VOID, // loop
            0x20, 0, 0x41, ...sleb32(1), 0x4c, // n <= 1
            0x0d, 1, // br_if 1 (exit block)
            0x20, 1, 0x20, 0, 0x6c, 0x21, 1, // acc = acc * n
            0x20, 0, 0x41, ...sleb32(1), 0x6b, 0x21, 0, // n = n - 1
            0x0c, 0, // br 0 (continue loop)
          0x0b,
        0x0b,
        0x20, 1,
      ],
    },
  ],
  exports: [{ name: 'fact', index: 0 }],
});

// Recursive Fibonacci using if/else + call
const fibMod = buildModule({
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

// Linear memory: active data segment + load/store + memory.grow + OOB trap
const memMod = buildModule({
  types: [
    { params: [I32], results: [I32] },
    { params: [I32, I32], results: [I32] },
  ],
  memories: [{ min: 1, max: 2 }],
  data: [{ offset: 16, bytes: [0x2a, 0x00, 0x00, 0x00, 0x68, 0x69] }],
  funcs: [
    { type: 0, code: [0x20, 0, 0x28, 2, 0] }, // load_i32(addr)
    { type: 1, code: [0x20, 0, 0x20, 1, 0x36, 2, 0, 0x20, 0, 0x28, 2, 0] }, // store_and_load(addr, val)
    { type: 0, code: [0x20, 0, 0x40, 0] }, // grow(delta)
  ],
  exports: [
    { name: 'load_i32', index: 0 },
    { name: 'store_and_load', index: 1 },
    { name: 'grow', index: 2 },
  ],
});

// i64 + globals + unreachable
const i64Mod = buildModule({
  types: [
    { params: [I64, I64], results: [I64] },
    { params: [], results: [I32] },
  ],
  globals: [{ type: I32, mutable: true, init: [0x41, ...sleb32(100)] }],
  funcs: [
    { type: 0, code: [0x20, 0, 0x20, 1, 0x7e] }, // i64.mul
    { type: 1, code: [0x23, 0, 0x41, ...sleb32(5), 0x6a, 0x24, 0, 0x23, 0] }, // inc_global
    { type: 1, code: [0x00] }, // trap_unreachable
  ],
  exports: [
    { name: 'mul64', index: 0 },
    { name: 'inc_global', index: 1 },
    { name: 'trap_unreachable', index: 2 },
  ],
});

const cases = [
  { name: 'i32.add basic', cat: 'numeric', wasm: arithMod, export: 'add', args: [{ kind: 'i32', value: '19' }, { kind: 'i32', value: '23' }] },
  { name: 'i32.add wraparound INT_MAX + 1', cat: 'numeric', wasm: arithMod, export: 'add', args: [{ kind: 'i32', value: '2147483647' }, { kind: 'i32', value: '1' }] },
  { name: 'i32.sub negative', cat: 'numeric', wasm: arithMod, export: 'sub', args: [{ kind: 'i32', value: '5' }, { kind: 'i32', value: '12' }] },
  { name: 'i32.mul wraparound', cat: 'numeric', wasm: arithMod, export: 'mul', args: [{ kind: 'i32', value: '100000' }, { kind: 'i32', value: '100000' }] },
  { name: 'i32.div_s signed', cat: 'numeric', wasm: arithMod, export: 'div_s', args: [{ kind: 'i32', value: '-43' }, { kind: 'i32', value: '5' }] },
  { name: 'i32.div_u unsigned high bit', cat: 'numeric', wasm: arithMod, export: 'div_u', args: [{ kind: 'i32', value: '-1' }, { kind: 'i32', value: '2' }] },
  { name: 'i32.rem_s INT_MIN % -1 == 0', cat: 'numeric', wasm: arithMod, export: 'rem_s', args: [{ kind: 'i32', value: '-2147483648' }, { kind: 'i32', value: '-1' }] },
  { name: 'i32.shl shift mod 32', cat: 'numeric', wasm: arithMod, export: 'shl', args: [{ kind: 'i32', value: '1' }, { kind: 'i32', value: '35' }] },
  { name: 'i32.shr_u logical shift', cat: 'numeric', wasm: arithMod, export: 'shr_u', args: [{ kind: 'i32', value: '-1' }, { kind: 'i32', value: '24' }] },
  { name: 'control: iterative factorial(10)', cat: 'control', wasm: factMod, export: 'fact', args: [{ kind: 'i32', value: '10' }] },
  { name: 'control: recursive fib(12)', cat: 'control', wasm: fibMod, export: 'fib', args: [{ kind: 'i32', value: '12' }] },
  { name: 'memory: load active data segment', cat: 'memory', wasm: memMod, export: 'load_i32', args: [{ kind: 'i32', value: '16' }] },
  { name: 'memory: store and load i32', cat: 'memory', wasm: memMod, export: 'store_and_load', args: [{ kind: 'i32', value: '1024' }, { kind: 'i32', value: '-123456' }] },
  { name: 'memory: grow within max', cat: 'memory', wasm: memMod, export: 'grow', args: [{ kind: 'i32', value: '1' }] },
  { name: 'memory: grow beyond max returns -1', cat: 'memory', wasm: memMod, export: 'grow', args: [{ kind: 'i32', value: '5' }] },
  { name: 'i64.mul 64-bit', cat: 'i64', wasm: i64Mod, export: 'mul64', args: [{ kind: 'i64', value: '1000000000' }, { kind: 'i64', value: '3000' }] },
  { name: 'global: mutable global.get/set', cat: 'globals', wasm: i64Mod, export: 'inc_global', args: [] },
  { name: 'trap: i32.div_s by zero', cat: 'traps', wasm: arithMod, export: 'div_s', args: [{ kind: 'i32', value: '10' }, { kind: 'i32', value: '0' }] },
  { name: 'trap: i32.div_s INT_MIN / -1 overflow', cat: 'traps', wasm: arithMod, export: 'div_s', args: [{ kind: 'i32', value: '-2147483648' }, { kind: 'i32', value: '-1' }] },
  { name: 'trap: out of bounds memory load', cat: 'traps', wasm: memMod, export: 'load_i32', args: [{ kind: 'i32', value: '65536' }] },
  { name: 'trap: unreachable', cat: 'traps', wasm: i64Mod, export: 'trap_unreachable', args: [] },
];

function runV8Oracle(c) {
  try {
    const mod = new WebAssembly.Module(c.wasm);
    const inst = new WebAssembly.Instance(mod, {});
    const fn = inst.exports[c.export];
    const jsArgs = c.args.map((a) => (a.kind === 'i64' ? BigInt(a.value) : Number(a.value) | 0));
    const ret = fn(...jsArgs);
    if (ret === undefined) return { ok: true, results: [] };
    const kind = typeof ret === 'bigint' ? 'i64' : 'i32';
    return { ok: true, results: [{ kind, value: ret.toString() }] };
  } catch (err) {
    return { ok: false, results: [], trap: err.message };
  }
}

function runNative(req) {
  const res = spawnSync(nativeBin, ['--json-stdio'], {
    input: JSON.stringify(req),
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (res.status !== 0) throw new Error(`native failed: ${res.stderr}`);
  return JSON.parse(res.stdout);
}

async function createWasmInWasmRunner() {
  const bytes = readFileSync(wasmPath);
  const { instance } = await WebAssembly.instantiate(bytes, {});
  const e = instance.exports;
  if (typeof e.__wasm_call_ctors === 'function') e.__wasm_call_ctors();
  const enc = new TextEncoder();
  const dec = new TextDecoder();
  return function runWasm(req) {
    const reqBytes = enc.encode(JSON.stringify(req));
    const inPtr = e.blood_alloc(reqBytes.length, 16) >>> 0;
    const outCap = 256 * 1024;
    const outPtr = e.blood_alloc(outCap, 16) >>> 0;
    try {
      new Uint8Array(e.memory.buffer, inPtr, reqBytes.length).set(reqBytes);
      const n = Number(e.bloodywasm_run_json(inPtr, reqBytes.length, outPtr, outCap));
      return JSON.parse(dec.decode(new Uint8Array(e.memory.buffer, outPtr, n)));
    } finally {
      e.blood_free(inPtr, reqBytes.length);
      e.blood_free(outPtr, outCap);
    }
  };
}

async function main() {
  if (!existsSync(nativeBin) || !existsSync(wasmPath)) {
    console.error('Missing build artifacts; run ./scripts/build.sh first.');
    process.exit(1);
  }
  const runWasm = await createWasmInWasmRunner();
  let passed = 0;
  let failed = 0;
  let inceptionMatched = 0;
  const byCat = new Map();

  for (const c of cases) {
    const oracle = runV8Oracle(c);
    const req = { wasm_hex: toHex(c.wasm), export: c.export, args: c.args };
    const nativeRes = runNative(req);
    const wasmRes = runWasm(req);

    const diffs = [];
    if (nativeRes.ok !== oracle.ok) {
      diffs.push(`ok mismatch: got ${nativeRes.ok} (${nativeRes.trap_kind}), V8=${oracle.ok} (${oracle.trap || ''})`);
    } else if (oracle.ok && JSON.stringify(nativeRes.results) !== JSON.stringify(oracle.results)) {
      diffs.push(`results: got ${JSON.stringify(nativeRes.results)}, V8=${JSON.stringify(oracle.results)}`);
    }
    const inceptionOk = JSON.stringify(wasmRes) === JSON.stringify(nativeRes);
    if (inceptionOk) inceptionMatched++;
    else diffs.push(`native !== wasm-in-wasm:\n  native: ${JSON.stringify(nativeRes)}\n  wasm:   ${JSON.stringify(wasmRes)}`);

    const stat = byCat.get(c.cat) || { pass: 0, total: 0 };
    stat.total++;
    if (diffs.length === 0) {
      passed++;
      stat.pass++;
    } else {
      failed++;
      console.error(`FAIL ${c.name}\n  ${diffs.join('\n  ')}`);
    }
    byCat.set(c.cat, stat);
  }

  console.log('\n=== bloodywasm 3-Way Differential Parity (V8 == Native == Wasm-in-Wasm) ===');
  for (const [cat, st] of byCat.entries()) {
    console.log(`  ${cat.padEnd(12)} ${st.pass}/${st.total}`);
  }
  console.log(`  TOTAL          ${passed}/${cases.length} passed (${failed} failed)`);
  console.log(`  WASM-IN-WASM   ${inceptionMatched}/${cases.length}`);
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
