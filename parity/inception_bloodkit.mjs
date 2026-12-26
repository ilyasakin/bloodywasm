#!/usr/bin/env node
/**
 * bloodkit.wasm Inception Integration Test for bloodywasm!
 *
 * Runs real Bash scripts through ../bloodkit/dist/bloodkit.wasm (a 275 KB pure-Blood
 * virtual Bash + VFS interpreter compiled to Wasm) inside THREE runtimes:
 *   1. Node 24 V8 WebAssembly (certified oracle)
 *   2. bloodywasm Native (dist/bloodywasm --json-stdio) — pure-Blood VM executing bloodkit.wasm!
 *   3. bloodywasm Wasm-in-Wasm-in-Wasm (dist/bloodywasm.wasm inside V8 executing bloodkit.wasm!)
 *
 * Calling convention (ABI of bloodkit.wasm):
 *   0. invoke __wasm_call_ctors()
 *   1. in_ptr  = invoke blood_alloc(req_len, 16)
 *   2. out_ptr = invoke blood_alloc(out_cap, 16)
 *   3. mem_write_hex(addr=$1, data_hex=hex(req_json))
 *   4. n       = invoke bloodkit_run_json($1, req_len, $2, out_cap)
 *   5. mem_read_hex(addr=$2, len=$4) -> JSON response bytes
 *   6. invoke blood_free($1, req_len)
 *   7. invoke blood_free($2, out_cap)
 *
 * Usage:
 *   node parity/inception_bloodkit.mjs
 *   node parity/inception_bloodkit.mjs --all-wasm3      # run all cases in Wasm^3 too
 *   node parity/inception_bloodkit.mjs --skip-wasm3     # skip Wasm^3 probe
 *   node parity/inception_bloodkit.mjs --require-wasm3  # fail exit code if Wasm^3 fails
 *   node parity/inception_bloodkit.mjs --max-steps 200000000
 *   node parity/inception_bloodkit.mjs --bloodkit-wasm /path/to/bloodkit.wasm
 */
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const nativeBin = join(rootDir, 'dist', 'bloodywasm');
const wasmPath = join(rootDir, 'dist', 'bloodywasm.wasm');

function parseArgs(argv) {
  const opts = {
    bloodkitWasm: process.env.BLOODKIT_WASM || null,
    maxSteps: 200_000_000,
    outCap: 65_536,
    allWasm3: false,
    skipWasm3: false,
    requireWasm3: false,
    timeoutMs: 120_000,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--all-wasm3') opts.allWasm3 = true;
    else if (a === '--skip-wasm3') opts.skipWasm3 = true;
    else if (a === '--require-wasm3') opts.requireWasm3 = true;
    else if (a === '--bloodkit-wasm') opts.bloodkitWasm = resolve(process.cwd(), argv[++i]);
    else if (a === '--max-steps') opts.maxSteps = Number(argv[++i]);
    else if (a === '--out-cap') opts.outCap = Number(argv[++i]);
    else if (a === '--timeout') opts.timeoutMs = Number(argv[++i]);
    else if (a === '-h' || a === '--help') {
      console.log(`Usage: node parity/inception_bloodkit.mjs [options]
  --bloodkit-wasm <path>  Path to bloodkit.wasm (default: ../bloodkit/dist/bloodkit.wasm)
  --max-steps <N>         VM fuel budget per run (default: 200000000)
  --out-cap <bytes>       Output buffer size in bloodkit linear memory (default: 65536)
  --all-wasm3             Run all cases (not just case 1) in Wasm-in-Wasm-in-Wasm
  --skip-wasm3            Skip Wasm-in-Wasm-in-Wasm check
  --require-wasm3         Exit non-zero if Wasm-in-Wasm-in-Wasm fails
  --timeout <ms>          Timeout for native run (default: 120000)`);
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
  // When running inside a git worktree, also resolve relative to the main repository root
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
  console.error('Could not locate bloodkit.wasm. Checked:\n  ' + candidates.join('\n  '));
  process.exit(1);
}

const INCEPTION_CASES = [
  {
    name: 'vfs-redirect',
    request: {
      script: 'echo hello > a.txt && echo world >> a.txt && cat < a.txt',
      stdin: '',
      cwd: '/work',
      files: [],
      env: [],
    },
  },
  {
    name: 'pipeline-head-tail-wc',
    request: {
      script: 'head -n 4 notes.txt | tail -n 2 | wc -l',
      stdin: '',
      cwd: '/work',
      files: [
        { path: 'notes.txt', content: 'alpha\nbeta\ngamma\ndelta\nepsilon\n' },
      ],
      env: [],
    },
  },
  {
    name: 'vars-env-test',
    request: {
      script: 'X=42; [ "$X" -gt 10 ] && echo "$GREETING:$X:${MISSING:-ok}"',
      stdin: '',
      cwd: '/work',
      files: [],
      env: [{ key: 'GREETING', value: 'bloodywasm' }],
    },
  },
  {
    name: 'vfs-cp-mv-rm-diff',
    request: {
      script: 'mkdir -p dest && cp src/a.txt dest/copied.txt && mv src/b.txt dest/moved.txt && rm -rf src && ls dest',
      stdin: '',
      cwd: '/work',
      files: [
        { path: 'src/a.txt', content: 'hello from a\n' },
        { path: 'src/b.txt', content: 'hello from b\n' },
      ],
      env: [],
    },
  },
];

function runBloodkitV8(bloodkitBytes, reqObj, outCap) {
  const t0 = performance.now();
  const mod = new WebAssembly.Module(bloodkitBytes);
  const inst = new WebAssembly.Instance(mod, {});
  const e = inst.exports;
  e.__wasm_call_ctors();

  const enc = new TextEncoder();
  const dec = new TextDecoder();
  const reqBytes = enc.encode(JSON.stringify(reqObj));
  const inPtr = e.blood_alloc(reqBytes.length, 16) >>> 0;
  let cap = outCap;
  let outPtr = e.blood_alloc(cap, 16) >>> 0;
  try {
    new Uint8Array(e.memory.buffer, inPtr, reqBytes.length).set(reqBytes);
    let n = Number(e.bloodkit_run_json(inPtr, reqBytes.length, outPtr, cap));
    if (n < 0) {
      e.blood_free(outPtr, cap);
      cap = -n + 1024;
      outPtr = e.blood_alloc(cap, 16) >>> 0;
      new Uint8Array(e.memory.buffer, inPtr, reqBytes.length).set(reqBytes);
      n = Number(e.bloodkit_run_json(inPtr, reqBytes.length, outPtr, cap));
    }
    const raw = dec.decode(new Uint8Array(e.memory.buffer, outPtr, n));
    return {
      raw,
      parsed: JSON.parse(raw),
      elapsedMs: performance.now() - t0,
    };
  } finally {
    e.blood_free(inPtr, reqBytes.length);
    e.blood_free(outPtr, cap);
  }
}

function buildBloodkitSessionRequest(bloodkitHex, reqObj, outCap, maxSteps) {
  const reqBytes = Buffer.from(JSON.stringify(reqObj), 'utf8');
  const reqLen = reqBytes.length;
  return {
    wasm_hex: bloodkitHex,
    mode: 'session',
    strict_wasm1: false,
    stop_on_trap: true,
    max_steps: maxSteps,
    actions: [
      // 0: __wasm_call_ctors()
      { op: 'invoke', export: '__wasm_call_ctors', args: [] },
      // 1: in_ptr = blood_alloc(req_len, 16)
      {
        op: 'invoke',
        export: 'blood_alloc',
        args: [
          { kind: 'i32', value: String(reqLen) },
          { kind: 'i32', value: '16' },
        ],
      },
      // 2: out_ptr = blood_alloc(out_cap, 16)
      {
        op: 'invoke',
        export: 'blood_alloc',
        args: [
          { kind: 'i32', value: String(outCap) },
          { kind: 'i32', value: '16' },
        ],
      },
      // 3: write JSON request bytes into in_ptr ($1)
      {
        op: 'mem_write_hex',
        addr_from_step: 1,
        addr_from_idx: 0,
        data_hex: reqBytes.toString('hex'),
      },
      // 4: n = bloodkit_run_json($1, req_len, $2, out_cap)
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
      // 5: read n ($4) bytes from out_ptr ($2)
      {
        op: 'mem_read_hex',
        addr_from_step: 2,
        addr_from_idx: 0,
        len_from_step: 4,
        len_from_idx: 0,
      },
      // 6: blood_free($1, req_len)
      {
        op: 'invoke',
        export: 'blood_free',
        args: [
          { kind: 'i32', value: '$1' },
          { kind: 'i32', value: String(reqLen) },
        ],
      },
      // 7: blood_free($2, out_cap)
      {
        op: 'invoke',
        export: 'blood_free',
        args: [
          { kind: 'i32', value: '$2' },
          { kind: 'i32', value: String(outCap) },
        ],
      },
    ],
  };
}

function extractSessionOutput(resp) {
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
  if (ar.length < 6) {
    return {
      ok: false,
      error: `expected >= 6 action_results, got ${ar.length}`,
      steps: resp.steps || 0,
    };
  }
  const outLen = Number(ar[4].results?.[0]?.value ?? -1);
  if (outLen < 0) {
    return {
      ok: false,
      error: `bloodkit_run_json returned negative length ${outLen} (outCap too small)`,
      steps: resp.steps || 0,
    };
  }
  const raw = Buffer.from(ar[5].data_hex || '', 'hex').toString('utf8');
  try {
    return {
      ok: true,
      raw,
      parsed: JSON.parse(raw),
      steps: resp.steps || 0,
    };
  } catch (err) {
    return {
      ok: false,
      error: `invalid JSON read from guest memory: ${err.message} (raw=${raw.slice(0, 200)})`,
      steps: resp.steps || 0,
    };
  }
}

function runNativeSession(sessionReq, timeoutMs) {
  const t0 = performance.now();
  const res = spawnSync(nativeBin, ['--json-stdio'], {
    input: JSON.stringify(sessionReq),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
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
    return { ...extractSessionOutput(resp), elapsedMs };
  } catch (err) {
    return { ok: false, error: `bad JSON from native: ${err.message}`, steps: 0, elapsedMs };
  }
}

function runWasmInWasmInWasm(bloodywasmMod, sessionReq) {
  const t0 = performance.now();
  try {
    const inst = new WebAssembly.Instance(bloodywasmMod, {});
    const e = inst.exports;
    if (typeof e.__wasm_call_ctors === 'function') e.__wasm_call_ctors();
    const enc = new TextEncoder();
    const dec = new TextDecoder();
    const reqBytes = enc.encode(JSON.stringify(sessionReq));
    const inPtr = e.blood_alloc(reqBytes.length, 16) >>> 0;
    let outCap = 512 * 1024;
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
        ...extractSessionOutput(resp),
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
      error: `wasm3 trap/error: ${err.message}`,
      steps: 0,
      elapsedMs: performance.now() - t0,
    };
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!existsSync(nativeBin)) {
    console.error(`Missing ${nativeBin}; run ./scripts/build.sh first.`);
    process.exit(1);
  }
  const bloodkitPath = resolveBloodkitWasm(opts.bloodkitWasm);
  const bloodkitBytes = readFileSync(bloodkitPath);
  const bloodkitHex = Buffer.from(bloodkitBytes).toString('hex');
  const bloodywasmMod =
    !opts.skipWasm3 && existsSync(wasmPath)
      ? new WebAssembly.Module(readFileSync(wasmPath))
      : null;

  console.log('=== bloodywasm x bloodkit.wasm Inception Integration Test ===');
  console.log(`  guest:  ${bloodkitPath} (${bloodkitBytes.length} bytes)`);
  console.log(`  native: ${nativeBin}`);
  console.log(`  wasm^3: ${bloodywasmMod ? wasmPath : 'skipped'}`);
  console.log('');

  let nativePassed = 0;
  let nativeFailed = 0;
  let wasm3Checked = 0;
  let wasm3Passed = 0;
  let wasm3Failed = 0;

  for (let idx = 0; idx < INCEPTION_CASES.length; idx++) {
    const c = INCEPTION_CASES[idx];
    const v8 = runBloodkitV8(bloodkitBytes, c.request, opts.outCap);
    const sessionReq = buildBloodkitSessionRequest(
      bloodkitHex,
      c.request,
      opts.outCap,
      opts.maxSteps,
    );
    const nat = runNativeSession(sessionReq, opts.timeoutMs);

    const natExact = nat.ok && nat.raw === v8.raw;
    if (natExact) {
      nativePassed++;
      console.log(
        `  [PASS] ${c.name.padEnd(22)} V8=${v8.elapsedMs.toFixed(1)}ms  Native=${nat.elapsedMs.toFixed(1)}ms  steps=${nat.steps}`,
      );
      console.log(`         stdout=${JSON.stringify(v8.parsed.stdout)} changes=${v8.parsed.changes.length}`);
    } else {
      nativeFailed++;
      console.error(`  [FAIL] ${c.name}`);
      if (!nat.ok) {
        console.error(`         Native error: ${nat.error}`);
      } else {
        console.error(`         V8:     ${v8.raw}`);
        console.error(`         Native: ${nat.raw}`);
      }
    }

    const runWasm3 = bloodywasmMod && (opts.allWasm3 || idx === 0);
    if (runWasm3) {
      wasm3Checked++;
      const w3 = runWasmInWasmInWasm(bloodywasmMod, sessionReq);
      const w3Exact = w3.ok && w3.raw === v8.raw;
      if (w3Exact) {
        wasm3Passed++;
        console.log(
          `  [PASS] ${c.name.padEnd(22)} WASM^3=${w3.elapsedMs.toFixed(1)}ms  steps=${w3.steps}  hostMem=${w3.hostMemMiB}MiB (V8 -> bloodywasm.wasm -> bloodkit.wasm == 100% byte-identical!)`,
        );
      } else {
        wasm3Failed++;
        console.warn(
          `  [WARN] ${c.name.padEnd(22)} WASM^3 failed (${w3.elapsedMs.toFixed(1)}ms): ${w3.ok ? `output mismatch: ${w3.raw}` : w3.error}`,
        );
      }
    }
  }

  console.log('\n--- Inception Summary ---');
  console.log(`  V8 == Native (bloodywasm -> bloodkit.wasm): ${nativePassed}/${INCEPTION_CASES.length}`);
  if (wasm3Checked > 0) {
    console.log(
      `  V8 == Wasm^3 (V8 -> bloodywasm.wasm -> bloodkit.wasm): ${wasm3Passed}/${wasm3Checked}`,
    );
  }

  if (nativeFailed > 0 || (opts.requireWasm3 && wasm3Failed > 0)) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
