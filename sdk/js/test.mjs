#!/usr/bin/env node
/**
 * Unit & integration tests for the bloodywasm JS/TS ESM SDK (`sdk/js/index.mjs`).
 */
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BloodyWasm,
  BloodyWasmTrapError,
  Val,
  bytesToHex,
  hexToBytes,
} from './index.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const distWasmPath = resolve(__dirname, '..', '..', 'dist', 'bloodywasm.wasm');

// --- Minimal Wasm binary encoder helpers for test fixtures ---
const I32 = 0x7f;
const I64 = 0x7e;
const F32 = 0x7d;
const F64 = 0x7c;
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

function strBytes(s) {
  const b = [...new TextEncoder().encode(s)];
  return [...uleb(b.length), ...b];
}

function section(id, payload) {
  return [id, ...uleb(payload.length), ...payload];
}

function buildModule({ types = [], imports = [], funcs = [], memories = [], globals = [], exports = [], data = [] }) {
  const bytes = [0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00];
  if (types.length) {
    const p = [...uleb(types.length)];
    for (const t of types) {
      p.push(0x60, ...uleb(t.params.length), ...t.params, ...uleb(t.results.length), ...t.results);
    }
    bytes.push(...section(1, p));
  }
  if (imports.length) {
    const p = [...uleb(imports.length)];
    for (const imp of imports) {
      p.push(...strBytes(imp.module), ...strBytes(imp.name), imp.kind ?? 0, ...uleb(imp.type));
    }
    bytes.push(...section(2, p));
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

// --- Test fixtures ---
// 1. Numeric ops across i32 / i64 / f32 / f64 + trap + infinite loop (fuel test)
const numericMod = buildModule({
  types: [
    { params: [I32, I32], results: [I32] }, // 0
    { params: [I64, I64], results: [I64] }, // 1
    { params: [F32, F32], results: [F32] }, // 2
    { params: [F64, F64], results: [F64] }, // 3
    { params: [], results: [] },            // 4
  ],
  funcs: [
    { type: 0, code: [0x20, 0, 0x20, 1, 0x6a] }, // add_i32
    { type: 0, code: [0x20, 0, 0x20, 1, 0x6d] }, // div_s_i32
    { type: 1, code: [0x20, 0, 0x20, 1, 0x7e] }, // mul_i64
    { type: 2, code: [0x20, 0, 0x20, 1, 0x92] }, // add_f32
    { type: 3, code: [0x20, 0, 0x20, 1, 0xa2] }, // mul_f64
    { type: 4, code: [0x03, VOID, 0x0c, 0, 0x0b] }, // spin (infinite loop)
  ],
  exports: [
    { name: 'add_i32', index: 0 },
    { name: 'div_s_i32', index: 1 },
    { name: 'mul_i64', index: 2 },
    { name: 'add_f32', index: 3 },
    { name: 'mul_f64', index: 4 },
    { name: 'spin', index: 5 },
  ],
});

// 2. Stateful counter + linear memory read/write module
const statefulMod = buildModule({
  types: [
    { params: [I32], results: [I32] },
    { params: [I32, I32], results: [I32] },
  ],
  memories: [{ min: 1, max: 2 }],
  globals: [{ type: I32, mutable: true, init: [0x41, ...sleb32(10)] }],
  funcs: [
    // bump(delta) -> new counter value
    { type: 0, code: [0x23, 0, 0x20, 0, 0x6a, 0x24, 0, 0x23, 0] },
    // sum_bytes(ptr, len) -> i32 sum of bytes in memory[ptr..ptr+len]
    {
      type: 1,
      locals: [[2, I32]], // local 2 = idx, local 3 = acc
      code: [
        0x02, VOID,
          0x03, VOID,
            0x20, 2, 0x20, 1, 0x4f, // idx >= len (i32.ge_u)
            0x0d, 1,                // br_if 1
            0x20, 3,
            0x20, 0, 0x20, 2, 0x6a, // ptr + idx
            0x2d, 0, 0,             // i32.load8_u
            0x6a, 0x21, 3,          // acc += byte
            0x20, 2, 0x41, 1, 0x6a, 0x21, 2, // idx += 1
            0x0c, 0,
          0x0b,
        0x0b,
        0x20, 3,
      ],
    },
  ],
  exports: [
    { name: 'bump', index: 0 },
    { name: 'sum_bytes', index: 1 },
    { name: 'memory', kind: 2, index: 0 },
    { name: 'counter', kind: 3, index: 0 },
  ],
});

// 3. Statically invalid module (returns i32 for i64 result)
const invalidMod = buildModule({
  types: [{ params: [I32], results: [I64] }],
  funcs: [{ type: 0, code: [0x20, 0] }],
  exports: [{ name: 'bad', index: 0 }],
});

// 4. Malformed binary (corrupt magic bytes)
const malformedMod = Uint8Array.from([0xde, 0xad, 0xbe, 0xef, 0x01, 0x00, 0x00, 0x00]);

// 5. Minimal WASI Preview 1 guest: writes "hello from WASI^2!\n" via fd_write + proc_exit(7)
const wasiMsg = [...new TextEncoder().encode('hello from WASI^2!\n')];
const wasiGuestMod = buildModule({
  types: [
    { params: [I32, I32, I32, I32], results: [I32] }, // 0: fd_write
    { params: [I32], results: [] },                    // 1: proc_exit
    { params: [], results: [] },                       // 2: _start
  ],
  imports: [
    { module: 'wasi_snapshot_preview1', name: 'fd_write', kind: 0, type: 0 },
    { module: 'wasi_snapshot_preview1', name: 'proc_exit', kind: 0, type: 1 },
  ],
  funcs: [
    {
      type: 2,
      code: [
        0x41, ...sleb32(1),  // fd = stdout
        0x41, ...sleb32(0),  // iovs_ptr = 0
        0x41, ...sleb32(1),  // iovs_len = 1
        0x41, ...sleb32(64), // nwritten_ptr = 64
        0x10, 0,             // call fd_write
        0x1a,                // drop errno
        0x41, ...sleb32(7),  // exit code = 7
        0x10, 1,             // call proc_exit
      ],
    },
  ],
  memories: [{ min: 1 }],
  exports: [
    { name: '_start', kind: 0, index: 2 },
    { name: 'memory', kind: 2, index: 0 },
  ],
  data: [
    // iovec { ptr = 16, len = wasiMsg.length } at offset 0
    { offset: 0, bytes: [16, 0, 0, 0, wasiMsg.length, 0, 0, 0] },
    // UTF-8 payload at offset 16
    { offset: 16, bytes: wasiMsg },
  ],
});

let passed = 0;
async function test(name, fn) {
  await fn();
  passed++;
  console.log(`  PASS  ${name}`);
}

async function main() {
  console.log('Running bloodywasm JS/TS SDK tests ...');

  // Auto-load from dist/bloodywasm.wasm
  const runtime = await BloodyWasm.load();

  await test('BloodyWasm.load() verifies zero imports and ABI version', async () => {
    assert.deepEqual(runtime.imports, []);
    assert.equal(runtime.abiVersion, 1);

    // Also test loading directly from Uint8Array bytes (browser/Deno/Bun path)
    const rawBytes = readFileSync(distWasmPath);
    const fromBytes = await BloodyWasm.load(rawBytes);
    assert.equal(fromBytes.abiVersion, 1);
    assert.deepEqual(fromBytes.imports, []);
  });

  await test('Val IEEE-754 bit encoding & hex utilities are lossless', async () => {
    // -0.0 preserves sign bit
    assert.equal(Val.f32(-0.0).value, String(0x80000000));
    assert.equal(Object.is(Val.bitsToF32(0x80000000), -0.0), true);
    assert.equal(Val.f64(-0.0).value, (0x8000000000000000n).toString());
    assert.equal(Object.is(Val.bitsToF64(0x8000000000000000n), -0.0), true);
    // Custom quiet NaN payload preserved verbatim
    assert.equal(Val.f32Bits(0x7fc12345).value, String(0x7fc12345));
    assert.equal(Val.f64Bits(0x7ff8000000001234n).value, (0x7ff8000000001234n).toString());
    // Hex roundtrip
    const sample = Uint8Array.from([0x00, 0x0a, 0x7f, 0xff]);
    assert.equal(bytesToHex(sample), '000a7fff');
    assert.deepEqual(hexToBytes('000a7fff'), sample);
  });

  await test('decode() accepts valid binary and rejects malformed binary', async () => {
    const ok = runtime.decode(numericMod, { strictWasm1: true });
    assert.equal(ok.ok, true);

    const bad = runtime.decode(malformedMod, { strictWasm1: true });
    assert.equal(bad.ok, false);
    assert.equal(bad.trapKind, 'decode_error');
    assert.ok(bad.error.length > 0);
  });

  await test('validate() accepts valid module and rejects type-invalid module', async () => {
    const ok = runtime.validate(numericMod, { strictWasm1: true });
    assert.equal(ok.ok, true);

    const bad = runtime.validate(invalidMod, { strictWasm1: true });
    assert.equal(bad.ok, false);
    assert.equal(bad.trapKind, 'validation_error');
    assert.ok(bad.error.length > 0);
  });

  await test('run() executes i32, i64, f32, and f64 exports accurately', async () => {
    const r32 = runtime.run(numericMod, 'add_i32', [Val.i32(20), Val.i32(22)]);
    assert.equal(r32.ok, true);
    assert.equal(r32.results.length, 1);
    assert.equal(r32.results[0].kind, 'i32');
    assert.equal(r32.results[0].value, 42);
    assert.ok(r32.steps > 0);

    const r64 = runtime.run(numericMod, 'mul_i64', [Val.i64(1_000_000_000n), Val.i64(3_000n)]);
    assert.equal(r64.ok, true);
    assert.equal(r64.results[0].kind, 'i64');
    assert.equal(r64.results[0].value, 3_000_000_000_000n);

    const rf32 = runtime.run(numericMod, 'add_f32', [Val.f32(1.5), Val.f32(2.25)]);
    assert.equal(rf32.ok, true);
    assert.equal(rf32.results[0].kind, 'f32');
    assert.equal(rf32.results[0].value, 3.75);
    assert.equal(rf32.results[0].bits, Val.f32ToBits(3.75));

    const rf64 = runtime.run(numericMod, 'mul_f64', [Val.f64(-3.5), Val.f64(2.0)]);
    assert.equal(rf64.ok, true);
    assert.equal(rf64.results[0].kind, 'f64');
    assert.equal(rf64.results[0].value, -7.0);
    assert.equal(rf64.results[0].bits, Val.f64ToBits(-7.0));
  });

  await test('run() reports traps (div-by-zero) and fuel exhaustion (maxSteps)', async () => {
    const divZero = runtime.run(numericMod, 'div_s_i32', [Val.i32(10), Val.i32(0)]);
    assert.equal(divZero.ok, false);
    assert.equal(divZero.trapKind, 'integer_divide_by_zero');

    const outOfFuel = runtime.run(numericMod, 'spin', [], { maxSteps: 200 });
    assert.equal(outOfFuel.ok, false);
    assert.equal(outOfFuel.trapKind, 'out_of_fuel');
    assert.ok(outOfFuel.steps >= 200);
  });

  await test('instantiate() supports stateful call, getGlobal, writeMemory, readMemory, and trap tracking', async () => {
    const inst = runtime.instantiate(statefulMod, { strictWasm1: true });
    assert.equal(inst.getGlobal('counter').value, 10);

    const [v1] = inst.call('bump', Val.i32(5));
    assert.equal(v1.value, 15);
    const [v2] = inst.call('bump', 27);
    assert.equal(v2.value, 42);
    assert.equal(inst.getGlobal('counter').value, 42);
    assert.equal(inst.lastTrap, null);
    assert.ok(inst.totalSteps > 0);

    // Write bytes to memory, read back, and pass pointer to Wasm function
    const payload = Uint8Array.from([10, 20, 30, 40]);
    inst.writeMemory(128, payload);
    const roundtrip = inst.readMemory(128, payload.length);
    assert.deepEqual(roundtrip, payload);

    const [sum] = inst.call('sum_bytes', 128, payload.length);
    assert.equal(sum.value, 100);

    // Out-of-bounds memory read sets lastTrap and throws BloodyWasmTrapError
    assert.throws(
      () => inst.readMemory(65536, 4),
      (err) => err instanceof BloodyWasmTrapError && err.trapKind === 'out_of_bounds_memory'
    );
    assert.equal(inst.lastTrap?.kind, 'out_of_bounds_memory');

    // Reset clears history back to initial state
    inst.reset();
    assert.equal(inst.getGlobal('counter').value, 10);
    assert.equal(inst.lastTrap, null);
  });

  await test('runSession() executes batched stateful actions + dynamic output buffer growth', async () => {
    const inst = runtime.instantiate(statefulMod);

    // Write a 40 KiB block (> 80 KiB hex in JSON output!) to exercise automatic
    // output buffer growth (`bloodywasm_run_json` negative required-len resize).
    const big = new Uint8Array(40 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = i & 0xff;

    const batch = inst.runSession([
      { op: 'invoke', export: 'bump', args: [Val.i32(100)] },
      { op: 'get_global', export: 'counter' },
      { op: 'mem_write_hex', addr: 0, data: big },
      { op: 'mem_read_hex', addr: 0, len: big.length },
    ]);

    assert.equal(batch.ok, true);
    assert.equal(batch.actionResults.length, 4);
    assert.equal(batch.actionResults[0].results[0].value, 110);
    assert.equal(batch.actionResults[1].results[0].value, 110);
    assert.equal(batch.actionResults[2].ok, true);
    assert.equal(batch.actionResults[3].ok, true);
    assert.deepEqual(batch.actionResults[3].data, big);
  });

  await test('WASI-in-Wasm: executes fd_write + proc_exit inside dist/bloodywasm.wasm', async () => {
    // Without WASI enabled, WASI imports are strictly rejected (unlinkable).
    const denied = runtime.run(wasiGuestMod, '_start', []);
    assert.equal(denied.ok, false);
    assert.equal(denied.trapKind, 'unlinkable');

    // With WASI enabled, virtual fd_write + proc_exit run cleanly inside Wasm-in-Wasm!
    const res = runtime.run(wasiGuestMod, '_start', [], {
      wasi: {
        enabled: true,
        args: ['guest.wasm'],
        env: { RUNTIME: 'bloodywasm' },
      },
    });
    assert.equal(res.ok, true);
    assert.equal(res.wasiExited, true);
    assert.equal(res.exitCode, 7);
    assert.equal(res.stdoutText, 'hello from WASI^2!\n');
    assert.equal(res.stderrText, '');
    assert.ok(res.steps > 0);
  });

  console.log(`\nSDK tests PASSED (${passed}/${passed})`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
