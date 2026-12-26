#!/usr/bin/env node
/**
 * blooddoom.wasm E1M1 Inception Integration Test for bloodywasm!
 *
 * Executes real E1M1 DOOM ticks & 320x200 RGBA software rendering through
 * ../blooddoom/dist/blooddoom.wasm (a 249 KB zero-import pure-Blood DOOM engine
 * compiled to WebAssembly) inside THREE runtimes:
 *   1. Node 24 V8 WebAssembly (certified oracle)
 *   2. bloodywasm Native (dist/bloodywasm --json-stdio)
 *   3. bloodywasm Wasm^3 (V8 -> dist/bloodywasm.wasm -> blooddoom.wasm!)
 *
 * Asserts byte-exact 320x200 RGBA framebuffer SHA-256 hash parity, EngineStatus
 * JSON equality, valid dimensions, and non-zero rendered pixels across all 3 runtimes.
 *
 * Calling convention (ABI of blooddoom.wasm):
 *   Persistent handle API:
 *     - __wasm_call_ctors()
 *     - rgba_ptr   = blood_alloc(256000, 16)
 *     - status_ptr = blood_alloc(16384, 16)
 *     - handle     = blooddoom_create(wad_ptr, wad_len) -> u64 (0 = built-in E1M1 IWAD)
 *     - status_len = blooddoom_snapshot(handle, rgba_ptr, 256000, status_ptr, 16384) -> i64
 *     - status_len = blooddoom_step(handle, input_mask, turn_mrad, rgba_ptr, 256000, status_ptr, 16384) -> i64
 *     - status_len = blooddoom_run_seq(wad_ptr, wad_len, in_ptr, in_len, rgba_ptr, 256000, status_ptr, 16384) -> i64
 *     - blooddoom_destroy(handle) -> i64
 *     - blood_free(ptr, len)
 *
 * Usage:
 *   node parity/inception_blooddoom.mjs
 *   node parity/inception_blooddoom.mjs --all-wasm3
 *   node parity/inception_blooddoom.mjs --skip-wasm3
 *   node parity/inception_blooddoom.mjs --max-steps 500000000
 *   node parity/inception_blooddoom.mjs --wad ../blooddoom/assets/doom1.wad
 *   node parity/inception_blooddoom.mjs --blooddoom-wasm /path/to/blooddoom.wasm
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const nativeBin = join(rootDir, 'dist', 'bloodywasm');
const wasmPath = join(rootDir, 'dist', 'bloodywasm.wasm');

const FB_W = 320;
const FB_H = 200;
const FB_BYTES = FB_W * FB_H * 4; // 256,000 bytes RGBA8
const STATUS_CAP = 16_384;

// blooddoom input bitmasks (matching blooddoom/core/src/engine.blood)
const FWD = 1;
const LEFT = 4;
const RIGHT = 8;
const FIRE = 128;

function parseArgs(argv) {
  const opts = {
    blooddoomWasm: process.env.BLOODDOOM_WASM || null,
    nativeBin: nativeBin,
    wasmPath: wasmPath,
    wadPath: null,
    maxSteps: 500_000_000,
    allWasm3: true,
    skipWasm3: false,
    v8Only: false,
    timeoutMs: 180_000,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--all-wasm3') opts.allWasm3 = true;
    else if (a === '--first-wasm3') opts.allWasm3 = false;
    else if (a === '--skip-wasm3') opts.skipWasm3 = true;
    else if (a === '--v8-only') opts.v8Only = true;
    else if (a === '--blooddoom-wasm') opts.blooddoomWasm = resolve(process.cwd(), argv[++i]);
    else if (a === '--native') opts.nativeBin = resolve(process.cwd(), argv[++i]);
    else if (a === '--wasm') opts.wasmPath = resolve(process.cwd(), argv[++i]);
    else if (a === '--wad') opts.wadPath = resolve(process.cwd(), argv[++i]);
    else if (a === '--max-steps') opts.maxSteps = Number(argv[++i]);
    else if (a === '--timeout') opts.timeoutMs = Number(argv[++i]);
    else if (a === '-h' || a === '--help') {
      console.log(`Usage: node parity/inception_blooddoom.mjs [options]
  --blooddoom-wasm <path>  Path to blooddoom.wasm (default: ../blooddoom/dist/blooddoom.wasm)
  --native <path>          Path to bloodywasm native binary (default: dist/bloodywasm)
  --wasm <path>            Path to bloodywasm.wasm (default: dist/bloodywasm.wasm)
  --wad <path>             Optional external .wad file (default: built-in E1M1 demo IWAD)
  --max-steps <N>          VM fuel budget per run (default: 500000000)
  --all-wasm3              Run all cases in Wasm^3 (default)
  --first-wasm3            Run only case 1 in Wasm^3
  --skip-wasm3             Skip Wasm^3 check
  --v8-only                Run V8 oracle only (smoke check)
  --timeout <ms>           Timeout for native run (default: 180000)`);
      process.exit(0);
    } else {
      console.error(`Unknown option: ${a}`);
      process.exit(2);
    }
  }
  return opts;
}

function resolveBlooddoomWasm(explicitPath) {
  const candidates = [];
  if (explicitPath) candidates.push(explicitPath);
  candidates.push(resolve(rootDir, '..', 'blooddoom', 'dist', 'blooddoom.wasm'));
  try {
    const commonDir = execFileSync('git', ['rev-parse', '--git-common-dir'], {
      cwd: rootDir,
      encoding: 'utf8',
    }).trim();
    const mainRepoRoot = resolve(rootDir, commonDir, '..');
    candidates.push(resolve(mainRepoRoot, '..', 'blooddoom', 'dist', 'blooddoom.wasm'));
  } catch {
    // ignore
  }
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  console.error('Could not locate blooddoom.wasm. Checked:\n  ' + candidates.join('\n  '));
  process.exit(1);
}

const INCEPTION_CASES = [
  {
    name: 'e1m1-spawn-snapshot',
    mode: 'persistent',
    steps: [],
  },
  {
    name: 'e1m1-walk-turn-fire',
    mode: 'persistent',
    steps: [FWD, FWD | RIGHT, FIRE],
  },
  {
    name: 'e1m1-batch-run-seq',
    mode: 'batch',
    steps: [FWD, FWD, LEFT, FIRE],
  },
];

function analyzeFramebuffer(rgbaBuf, statusRaw) {
  if (rgbaBuf.length !== FB_BYTES) {
    throw new Error(`Expected ${FB_BYTES} RGBA bytes (${FB_W}x${FB_H}x4), got ${rgbaBuf.length}`);
  }
  let nonZeroRgbPixels = 0;
  let opaquePixels = 0;
  for (let i = 0; i < FB_BYTES; i += 4) {
    if (rgbaBuf[i] !== 0 || rgbaBuf[i + 1] !== 0 || rgbaBuf[i + 2] !== 0) {
      nonZeroRgbPixels++;
    }
    if (rgbaBuf[i + 3] === 255) {
      opaquePixels++;
    }
  }
  const sha256 = createHash('sha256').update(rgbaBuf).digest('hex');
  const status = JSON.parse(statusRaw);
  const hashMatch = statusRaw.match(/"frame_hash":(\d+)/);
  const frameHash = hashMatch ? hashMatch[1] : '0';
  return {
    width: FB_W,
    height: FB_H,
    byteLength: rgbaBuf.length,
    nonZeroRgbPixels,
    opaquePixels,
    sha256,
    frameHash,
    statusRaw,
    status,
  };
}

function runBlooddoomV8(blooddoomBytes, testCase, wadBytes) {
  const t0 = performance.now();
  const mod = new WebAssembly.Module(blooddoomBytes);
  const inst = new WebAssembly.Instance(mod, {});
  const e = inst.exports;
  if (typeof e.__wasm_call_ctors === 'function') e.__wasm_call_ctors();
  const dec = new TextDecoder();

  const rgbaPtr = e.blood_alloc(FB_BYTES, 16) >>> 0;
  const statusPtr = e.blood_alloc(STATUS_CAP, 16) >>> 0;
  let wadPtr = 0;
  const wadLen = wadBytes ? wadBytes.length : 0;
  if (wadLen > 0) {
    wadPtr = e.blood_alloc(wadLen, 16) >>> 0;
    new Uint8Array(e.memory.buffer, wadPtr, wadLen).set(wadBytes);
  }

  let statusLen = -1;
  try {
    if (testCase.mode === 'persistent') {
      const handle = e.blooddoom_create(wadPtr, wadLen);
      if (handle === 0n) throw new Error('blooddoom_create returned 0');
      try {
        if (testCase.steps.length === 0) {
          statusLen = Number(e.blooddoom_snapshot(handle, rgbaPtr, FB_BYTES, statusPtr, STATUS_CAP));
        } else {
          for (const mask of testCase.steps) {
            statusLen = Number(
              e.blooddoom_step(handle, mask >>> 0, 0, rgbaPtr, FB_BYTES, statusPtr, STATUS_CAP),
            );
            if (statusLen < 0) throw new Error(`blooddoom_step returned ${statusLen}`);
          }
        }
      } finally {
        const d = Number(e.blooddoom_destroy(handle));
        if (d !== 0) throw new Error(`blooddoom_destroy returned ${d}`);
      }
    } else {
      const inArr = Uint8Array.from(testCase.steps);
      const inPtr = inArr.length > 0 ? e.blood_alloc(inArr.length, 16) >>> 0 : 0;
      try {
        if (inArr.length > 0) {
          new Uint8Array(e.memory.buffer, inPtr, inArr.length).set(inArr);
        }
        statusLen = Number(
          e.blooddoom_run_seq(
            wadPtr,
            wadLen,
            inPtr,
            inArr.length,
            rgbaPtr,
            FB_BYTES,
            statusPtr,
            STATUS_CAP,
          ),
        );
      } finally {
        if (inPtr) e.blood_free(inPtr, inArr.length);
      }
    }

    if (statusLen < 0) throw new Error(`blooddoom returned error ${statusLen}`);
    const statusRaw = dec.decode(new Uint8Array(e.memory.buffer, statusPtr, statusLen)).trim();
    const rgbaBuf = Buffer.from(new Uint8Array(e.memory.buffer, rgbaPtr, FB_BYTES));
    return {
      ok: true,
      ...analyzeFramebuffer(rgbaBuf, statusRaw),
      elapsedMs: performance.now() - t0,
    };
  } finally {
    if (wadPtr) e.blood_free(wadPtr, wadLen);
    e.blood_free(rgbaPtr, FB_BYTES);
    e.blood_free(statusPtr, STATUS_CAP);
  }
}

function buildBlooddoomSessionRequest(blooddoomHex, testCase, wadBytes, maxSteps) {
  const actions = [];
  const push = (act) => {
    const idx = actions.length;
    actions.push(act);
    return idx;
  };

  // 0: __wasm_call_ctors()
  push({ op: 'invoke', export: '__wasm_call_ctors', args: [] });

  // 1: rgba_ptr = blood_alloc(FB_BYTES, 16)
  const rgbaAllocIdx = push({
    op: 'invoke',
    export: 'blood_alloc',
    args: [
      { kind: 'i32', value: String(FB_BYTES) },
      { kind: 'i32', value: '16' },
    ],
  });

  // 2: status_ptr = blood_alloc(STATUS_CAP, 16)
  const statusAllocIdx = push({
    op: 'invoke',
    export: 'blood_alloc',
    args: [
      { kind: 'i32', value: String(STATUS_CAP) },
      { kind: 'i32', value: '16' },
    ],
  });

  // Optional WAD allocation + upload
  const wadLen = wadBytes ? wadBytes.length : 0;
  let wadPtrArg = { kind: 'i32', value: '0' };
  let wadAllocIdx = -1;
  if (wadLen > 0) {
    wadAllocIdx = push({
      op: 'invoke',
      export: 'blood_alloc',
      args: [
        { kind: 'i32', value: String(wadLen) },
        { kind: 'i32', value: '16' },
      ],
    });
    push({
      op: 'mem_write_hex',
      addr_from_step: wadAllocIdx,
      addr_from_idx: 0,
      data_hex: Buffer.from(wadBytes).toString('hex'),
    });
    wadPtrArg = { kind: 'i32', value: `$${wadAllocIdx}` };
  }

  let statusLenIdx = -1;
  let handleIdx = -1;
  let inAllocIdx = -1;

  if (testCase.mode === 'persistent') {
    // handle = blooddoom_create(wad_ptr, wad_len) -> i64
    handleIdx = push({
      op: 'invoke',
      export: 'blooddoom_create',
      args: [wadPtrArg, { kind: 'i32', value: String(wadLen) }],
    });

    if (testCase.steps.length === 0) {
      statusLenIdx = push({
        op: 'invoke',
        export: 'blooddoom_snapshot',
        args: [
          { kind: 'i64', value: `$${handleIdx}` },
          { kind: 'i32', value: `$${rgbaAllocIdx}` },
          { kind: 'i32', value: String(FB_BYTES) },
          { kind: 'i32', value: `$${statusAllocIdx}` },
          { kind: 'i32', value: String(STATUS_CAP) },
        ],
      });
    } else {
      for (const mask of testCase.steps) {
        statusLenIdx = push({
          op: 'invoke',
          export: 'blooddoom_step',
          args: [
            { kind: 'i64', value: `$${handleIdx}` },
            { kind: 'i32', value: String(mask >>> 0) },
            { kind: 'i32', value: '0' },
            { kind: 'i32', value: `$${rgbaAllocIdx}` },
            { kind: 'i32', value: String(FB_BYTES) },
            { kind: 'i32', value: `$${statusAllocIdx}` },
            { kind: 'i32', value: String(STATUS_CAP) },
          ],
        });
      }
    }
  } else {
    const inBuf = Buffer.from(testCase.steps);
    let inPtrArg = { kind: 'i32', value: '0' };
    if (inBuf.length > 0) {
      inAllocIdx = push({
        op: 'invoke',
        export: 'blood_alloc',
        args: [
          { kind: 'i32', value: String(inBuf.length) },
          { kind: 'i32', value: '16' },
        ],
      });
      push({
        op: 'mem_write_hex',
        addr_from_step: inAllocIdx,
        addr_from_idx: 0,
        data_hex: inBuf.toString('hex'),
      });
      inPtrArg = { kind: 'i32', value: `$${inAllocIdx}` };
    }
    statusLenIdx = push({
      op: 'invoke',
      export: 'blooddoom_run_seq',
      args: [
        wadPtrArg,
        { kind: 'i32', value: String(wadLen) },
        inPtrArg,
        { kind: 'i32', value: String(inBuf.length) },
        { kind: 'i32', value: `$${rgbaAllocIdx}` },
        { kind: 'i32', value: String(FB_BYTES) },
        { kind: 'i32', value: `$${statusAllocIdx}` },
        { kind: 'i32', value: String(STATUS_CAP) },
      ],
    });
  }

  // Read status JSON (length returned by statusLenIdx)
  const statusReadIdx = push({
    op: 'mem_read_hex',
    addr_from_step: statusAllocIdx,
    addr_from_idx: 0,
    len_from_step: statusLenIdx,
    len_from_idx: 0,
  });

  // Read full 320x200x4 RGBA framebuffer (256,000 bytes)
  const rgbaReadIdx = push({
    op: 'mem_read_hex',
    addr_from_step: rgbaAllocIdx,
    addr_from_idx: 0,
    len: FB_BYTES,
  });

  // Cleanup inside guest
  if (handleIdx >= 0) {
    push({
      op: 'invoke',
      export: 'blooddoom_destroy',
      args: [{ kind: 'i64', value: `$${handleIdx}` }],
    });
  }
  if (inAllocIdx >= 0) {
    push({
      op: 'invoke',
      export: 'blood_free',
      args: [
        { kind: 'i32', value: `$${inAllocIdx}` },
        { kind: 'i32', value: String(testCase.steps.length) },
      ],
    });
  }
  if (wadAllocIdx >= 0) {
    push({
      op: 'invoke',
      export: 'blood_free',
      args: [
        { kind: 'i32', value: `$${wadAllocIdx}` },
        { kind: 'i32', value: String(wadLen) },
      ],
    });
  }
  push({
    op: 'invoke',
    export: 'blood_free',
    args: [
      { kind: 'i32', value: `$${rgbaAllocIdx}` },
      { kind: 'i32', value: String(FB_BYTES) },
    ],
  });
  push({
    op: 'invoke',
    export: 'blood_free',
    args: [
      { kind: 'i32', value: `$${statusAllocIdx}` },
      { kind: 'i32', value: String(STATUS_CAP) },
    ],
  });

  return {
    req: {
      wasm_hex: blooddoomHex,
      mode: 'session',
      strict_wasm1: false,
      stop_on_trap: true,
      max_steps: maxSteps,
      actions,
    },
    indices: { statusLenIdx, statusReadIdx, rgbaReadIdx, handleIdx },
  };
}

function extractSessionOutput(resp, indices) {
  if (!resp.ok) {
    return {
      ok: false,
      error: `session failed (${resp.trap_kind}): ${resp.error}`,
      steps: resp.steps || 0,
    };
  }
  const ar = resp.action_results || [];
  for (let i = 0; i < ar.length; i++) {
    if (!ar[i].ok) {
      return {
        ok: false,
        error: `step ${i} failed (${ar[i].trap_kind}): ${ar[i].error}`,
        steps: resp.steps || 0,
      };
    }
  }
  if (indices.handleIdx >= 0) {
    const h = BigInt(ar[indices.handleIdx]?.results?.[0]?.value ?? '0');
    if (h === 0n) {
      return { ok: false, error: 'blooddoom_create returned handle 0', steps: resp.steps || 0 };
    }
  }
  const statusLen = Number(ar[indices.statusLenIdx]?.results?.[0]?.value ?? -1);
  if (statusLen < 0) {
    return {
      ok: false,
      error: `blooddoom status length negative (${statusLen})`,
      steps: resp.steps || 0,
    };
  }
  const statusRaw = Buffer.from(ar[indices.statusReadIdx]?.data_hex || '', 'hex')
    .toString('utf8')
    .trim();
  const rgbaBuf = Buffer.from(ar[indices.rgbaReadIdx]?.data_hex || '', 'hex');
  try {
    return {
      ok: true,
      ...analyzeFramebuffer(rgbaBuf, statusRaw),
      steps: resp.steps || 0,
    };
  } catch (err) {
    return {
      ok: false,
      error: `framebuffer/status parse error: ${err.message}`,
      steps: resp.steps || 0,
    };
  }
}

function runNativeSession(binPath, sessionReq, indices, timeoutMs) {
  const t0 = performance.now();
  const res = spawnSync(binPath, ['--json-stdio'], {
    input: JSON.stringify(sessionReq),
    encoding: 'utf8',
    maxBuffer: 128 * 1024 * 1024,
    timeout: timeoutMs,
  });
  const elapsedMs = performance.now() - t0;
  if (res.error) {
    return { ok: false, error: `spawn error: ${res.error.message}`, steps: 0, elapsedMs };
  }
  if (res.status !== 0) {
    return {
      ok: false,
      error: `native exited ${res.status}: ${(res.stderr || '').slice(0, 300)}`,
      steps: 0,
      elapsedMs,
    };
  }
  try {
    const resp = JSON.parse(res.stdout);
    return { ...extractSessionOutput(resp, indices), elapsedMs };
  } catch (err) {
    return { ok: false, error: `bad JSON from native: ${err.message}`, steps: 0, elapsedMs };
  }
}

function runWasmInWasmInWasm(bloodywasmMod, sessionReq, indices) {
  const t0 = performance.now();
  try {
    const inst = new WebAssembly.Instance(bloodywasmMod, {});
    const e = inst.exports;
    if (typeof e.__wasm_call_ctors === 'function') e.__wasm_call_ctors();
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const reqBytes = enc.encode(JSON.stringify(sessionReq));
    const inPtr = e.blood_alloc(reqBytes.length, 16) >>> 0;
    // Framebuffer hex alone is 512 KiB; start at 1 MiB to avoid double execution.
    let outCap = 1024 * 1024;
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
      const rawResp = dec.decode(new Uint8Array(e.memory.buffer, outPtr, n));
      const resp = JSON.parse(rawResp);
      const memPages = e.memory.buffer.byteLength / 65536;
      return {
        ...extractSessionOutput(resp, indices),
        elapsedMs: performance.now() - t0,
        hostMemMiB: Number(((memPages * 65536) / (1024 * 1024)).toFixed(1)),
      };
    } finally {
      e.blood_free(inPtr, reqBytes.length);
      e.blood_free(outPtr, outCap);
    }
  } catch (err) {
    return {
      ok: false,
      error: `wasm^3 trap/error: ${err.message}`,
      steps: 0,
      elapsedMs: performance.now() - t0,
    };
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const blooddoomPath = resolveBlooddoomWasm(opts.blooddoomWasm);
  const blooddoomBytes = readFileSync(blooddoomPath);
  const wadBytes = opts.wadPath ? readFileSync(opts.wadPath) : null;

  if (!opts.v8Only && !existsSync(opts.nativeBin)) {
    console.error(`Missing ${opts.nativeBin}; run ./scripts/build.sh first.`);
    process.exit(1);
  }

  const modCheck = new WebAssembly.Module(blooddoomBytes);
  const imports = WebAssembly.Module.imports(modCheck);
  if (imports.length !== 0) {
    console.error(`Expected zero-import blooddoom.wasm, got ${imports.length} imports.`);
    process.exit(1);
  }

  const blooddoomHex = Buffer.from(blooddoomBytes).toString('hex');
  const bloodywasmMod =
    !opts.v8Only && !opts.skipWasm3 && existsSync(opts.wasmPath)
      ? new WebAssembly.Module(readFileSync(opts.wasmPath))
      : null;

  console.log('=== bloodywasm x blooddoom.wasm E1M1 Inception Parity Test ===');
  console.log(`  guest:  ${blooddoomPath} (${blooddoomBytes.length} bytes, 0 imports)`);
  console.log(`  wad:    ${opts.wadPath ? `${opts.wadPath} (${wadBytes.length} bytes)` : 'built-in E1M1 IWAD'}`);
  console.log(`  native: ${opts.v8Only ? 'skipped (--v8-only)' : opts.nativeBin}`);
  console.log(`  wasm^3: ${bloodywasmMod ? opts.wasmPath : 'skipped'}`);
  console.log('');

  let nativePassed = 0;
  let nativeFailed = 0;
  let wasm3Checked = 0;
  let wasm3Passed = 0;
  let wasm3Failed = 0;

  for (let idx = 0; idx < INCEPTION_CASES.length; idx++) {
    const c = INCEPTION_CASES[idx];
    const v8 = runBlooddoomV8(blooddoomBytes, c, wadBytes);
    if (v8.nonZeroRgbPixels === 0 || v8.frameHash === '0') {
      console.error(`  [FAIL] ${c.name}: V8 rendered blank framebuffer!`);
      process.exit(1);
    }

    if (opts.v8Only) {
      console.log(
        `  [V8]   ${c.name.padEnd(22)} ${v8.width}x${v8.height} (${v8.nonZeroRgbPixels} non-zero px) sha256=${v8.sha256.slice(0, 16)}... frame_hash=${v8.frameHash} (${v8.elapsedMs.toFixed(1)}ms)`,
      );
      continue;
    }

    const { req: sessionReq, indices } = buildBlooddoomSessionRequest(
      blooddoomHex,
      c,
      wadBytes,
      opts.maxSteps,
    );
    const nat = runNativeSession(opts.nativeBin, sessionReq, indices, opts.timeoutMs);

    const natExact =
      nat.ok &&
      nat.sha256 === v8.sha256 &&
      nat.statusRaw === v8.statusRaw &&
      nat.byteLength === FB_BYTES &&
      nat.nonZeroRgbPixels > 0;

    if (natExact) {
      nativePassed++;
      console.log(
        `  [PASS] ${c.name.padEnd(22)} V8=${v8.elapsedMs.toFixed(1)}ms  Native=${nat.elapsedMs.toFixed(1)}ms  steps=${nat.steps}`,
      );
      console.log(
        `         ${nat.width}x${nat.height} RGBA (${nat.nonZeroRgbPixels}/${FB_W * FB_H} lit px) sha256=${nat.sha256} frame_hash=${nat.frameHash}`,
      );
    } else {
      nativeFailed++;
      console.error(`  [FAIL] ${c.name} (Native)`);
      if (!nat.ok) {
        console.error(`         Native error: ${nat.error}`);
      } else {
        console.error(`         V8     sha256=${v8.sha256} status=${v8.statusRaw}`);
        console.error(`         Native sha256=${nat.sha256} status=${nat.statusRaw}`);
      }
    }

    const runWasm3 = bloodywasmMod && (opts.allWasm3 || idx === 0);
    if (runWasm3) {
      wasm3Checked++;
      const w3 = runWasmInWasmInWasm(bloodywasmMod, sessionReq, indices);
      const w3Exact =
        w3.ok &&
        w3.sha256 === v8.sha256 &&
        w3.statusRaw === v8.statusRaw &&
        w3.byteLength === FB_BYTES &&
        w3.nonZeroRgbPixels > 0;

      if (w3Exact) {
        wasm3Passed++;
        console.log(
          `  [PASS] ${c.name.padEnd(22)} WASM^3=${w3.elapsedMs.toFixed(1)}ms  steps=${w3.steps}  hostMem=${w3.hostMemMiB}MiB (V8 == Native == Wasm^3 sha256=${w3.sha256.slice(0, 16)}...)`,
        );
      } else {
        wasm3Failed++;
        console.error(`  [FAIL] ${c.name} (WASM^3, ${w3.elapsedMs.toFixed(1)}ms)`);
        if (!w3.ok) {
          console.error(`         Wasm^3 error: ${w3.error}`);
        } else {
          console.error(`         V8     sha256=${v8.sha256} status=${v8.statusRaw}`);
          console.error(`         Wasm^3 sha256=${w3.sha256} status=${w3.statusRaw}`);
        }
      }
    }
  }

  if (opts.v8Only) return;

  console.log('\n--- blooddoom E1M1 Inception Summary ---');
  console.log(`  V8 == Native (bloodywasm -> blooddoom.wasm):           ${nativePassed}/${INCEPTION_CASES.length}`);
  if (wasm3Checked > 0) {
    console.log(
      `  V8 == Wasm^3 (V8 -> bloodywasm.wasm -> blooddoom.wasm): ${wasm3Passed}/${wasm3Checked}`,
    );
  }

  if (nativeFailed > 0 || wasm3Failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
