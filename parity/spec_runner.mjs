#!/usr/bin/env node
/**
 * Official WebAssembly/spec Core Test Suite Runner for bloodywasm.
 *
 * Runs converted WebAssembly/spec test/core/*.wast suites (via parity/fetch_spec.sh)
 * against:
 *   - Native bloodywasm (dist/bloodywasm --json-stdio)
 *   - Optional Wasm-in-Wasm parity (--parity / --wasm: dist/bloodywasm.wasm inside V8)
 *
 * Usage:
 *   node parity/spec_runner.mjs                     # run full suite against Native
 *   node parity/spec_runner.mjs --parity            # also assert Native == Wasm-in-Wasm
 *   node parity/spec_runner.mjs --filter i32,f32    # filter spec files by substring
 *   node parity/spec_runner.mjs --markdown          # print Markdown scoreboard table
 *   node parity/spec_runner.mjs --write-scoreboard [README.md]
 *   node parity/spec_runner.mjs --json-report out.json
 *   node parity/spec_runner.mjs --failures 30       # print up to N failure diagnostics
 *   node parity/spec_runner.mjs --jobs 8            # parallel native workers
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const rootDir = resolve(__dirname, '..');
const nativeBin = join(rootDir, 'dist', 'bloodywasm');
const wasmPath = join(rootDir, 'dist', 'bloodywasm.wasm');
const specJsonDir = join(__dirname, 'spec', 'json');
const fetchScript = join(__dirname, 'fetch_spec.sh');

const SCOREBOARD_START = '<!-- SPEC_SCOREBOARD_START -->';
const SCOREBOARD_END = '<!-- SPEC_SCOREBOARD_END -->';

function parseArgs(argv) {
  const opts = {
    parity: false,
    filters: [],
    autoFetch: true,
    markdown: false,
    writeScoreboard: null,
    jsonReport: null,
    maxFailures: 25,
    verbose: false,
    strictWasm1: true,
    maxSteps: 5_000_000,
    timeoutMs: 15_000,
    jobs: Math.min(8, Math.max(1, cpus().length)),
    failOnError: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--parity' || a === '--wasm') opts.parity = true;
    else if (a === '--no-auto-fetch') opts.autoFetch = false;
    else if (a === '--markdown') opts.markdown = true;
    else if (a === '--verbose' || a === '-v') opts.verbose = true;
    else if (a === '--strict-wasm1') opts.strictWasm1 = true;
    else if (a === '--no-strict-wasm1') opts.strictWasm1 = false;
    else if (a === '--fail-on-error') opts.failOnError = true;
    else if (a === '--filter' || a === '--file') {
      const val = argv[++i] || '';
      for (const part of val.split(',')) {
        if (part.trim()) opts.filters.push(part.trim());
      }
    } else if (a === '--write-scoreboard') {
      const next = argv[i + 1];
      if (next && !next.startsWith('-')) {
        opts.writeScoreboard = resolve(process.cwd(), argv[++i]);
      } else {
        opts.writeScoreboard = join(rootDir, 'README.md');
      }
    } else if (a === '--json-report') {
      opts.jsonReport = resolve(process.cwd(), argv[++i]);
    } else if (a === '--failures') {
      opts.maxFailures = Number(argv[++i] ?? 25);
    } else if (a === '--max-steps') {
      opts.maxSteps = Number(argv[++i] ?? 5_000_000);
    } else if (a === '--timeout') {
      opts.timeoutMs = Number(argv[++i] ?? 15_000);
    } else if (a === '--jobs' || a === '-j') {
      opts.jobs = Math.max(1, Number(argv[++i] ?? 4));
    } else if (a === '-h' || a === '--help') {
      console.log(`Usage: node parity/spec_runner.mjs [options]
  --parity, --wasm              Compare Native == Wasm-in-Wasm on every spec request
  --filter <a,b,...>            Only run spec files matching substring(s)
  --markdown                    Print Markdown scoreboard table to stdout
  --write-scoreboard [path]     Update scoreboard block in README.md (or path)
  --json-report <path>          Write JSON summary report
  --failures <N>                Show up to N failure details (default: 25)
  --max-steps <N>               Fuel budget per session (default: 5000000)
  --timeout <ms>                Per-process timeout in ms (default: 15000)
  --jobs <N>                    Parallel native workers (default: min(8, CPUs))
  --no-strict-wasm1             Allow post-Wasm-1.0 opcodes during decode/validate
  --no-auto-fetch               Do not auto-run parity/fetch_spec.sh if cache missing
  --fail-on-error               Exit with code 1 if any test fails`);
      process.exit(0);
    } else {
      console.error(`Unknown argument: ${a}`);
      process.exit(2);
    }
  }
  return opts;
}

function ensureSpecJson(autoFetch) {
  const hasJson =
    existsSync(specJsonDir) &&
    readdirSync(specJsonDir).some((f) => f.endsWith('.json') && f !== '_meta.json');
  if (hasJson) return;
  if (!autoFetch) {
    console.error(`Missing spec JSON fixtures in ${specJsonDir}. Run ./parity/fetch_spec.sh first.`);
    process.exit(1);
  }
  console.log('Spec JSON fixtures not found — running parity/fetch_spec.sh ...');
  const res = spawnSync(fetchScript, [], { stdio: 'inherit' });
  if (res.status !== 0) {
    console.error('parity/fetch_spec.sh failed.');
    process.exit(res.status || 1);
  }
}

function toHex(buf) {
  return Buffer.from(buf).toString('hex');
}

function runNativeAsync(req, timeoutMs) {
  return new Promise((resolvePromise) => {
    const child = spawn(nativeBin, ['--json-stdio'], {
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const outChunks = [];
    const errChunks = [];
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (d) => outChunks.push(d));
    child.stderr.on('data', (d) => errChunks.push(d));
    child.on('error', (err) => {
      clearTimeout(timer);
      resolvePromise({
        ok: false,
        trap_kind: 'runner_error',
        error: `spawn error: ${err.message}`,
      });
    });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (timedOut) {
        resolvePromise({
          ok: false,
          trap_kind: 'runner_timeout',
          error: `process timed out after ${timeoutMs}ms`,
        });
        return;
      }
      const stdout = Buffer.concat(outChunks).toString('utf8').trim();
      const stderr = Buffer.concat(errChunks).toString('utf8').trim();
      if (code !== 0) {
        resolvePromise({
          ok: false,
          trap_kind: 'runner_crash',
          error: `native exited code=${code} signal=${signal || ''} stderr=${stderr.slice(0, 300)}`,
        });
        return;
      }
      try {
        resolvePromise(JSON.parse(stdout));
      } catch (err) {
        resolvePromise({
          ok: false,
          trap_kind: 'runner_bad_json',
          error: `invalid JSON from native: ${err.message} (raw=${stdout.slice(0, 200)})`,
        });
      }
    });

    child.stdin.end(JSON.stringify(req));
  });
}

function runNativeSync(req, timeoutMs) {
  const res = spawnSync(nativeBin, ['--json-stdio'], {
    input: JSON.stringify(req),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: timeoutMs,
  });
  if (res.error) {
    return { ok: false, trap_kind: 'runner_error', error: res.error.message };
  }
  if (res.status !== 0) {
    return {
      ok: false,
      trap_kind: 'runner_crash',
      error: `native exited ${res.status}: ${(res.stderr || '').slice(0, 300)}`,
    };
  }
  try {
    return JSON.parse(res.stdout);
  } catch (err) {
    return { ok: false, trap_kind: 'runner_bad_json', error: err.message };
  }
}

class WasmInWasmSession {
  constructor(compiledModule) {
    this.compiledModule = compiledModule;
    this.enc = new TextEncoder();
    this.dec = new TextDecoder();
    this.reset();
  }

  reset() {
    const inst = new WebAssembly.Instance(this.compiledModule, {});
    this.e = inst.exports;
    if (typeof this.e.__wasm_call_ctors === 'function') {
      this.e.__wasm_call_ctors();
    }
  }

  run(req) {
    const reqBytes = this.enc.encode(JSON.stringify(req));
    const inPtr = this.e.blood_alloc(reqBytes.length, 16) >>> 0;
    let outCap = 512 * 1024;
    let outPtr = this.e.blood_alloc(outCap, 16) >>> 0;
    try {
      new Uint8Array(this.e.memory.buffer, inPtr, reqBytes.length).set(reqBytes);
      let n = Number(this.e.bloodywasm_run_json(inPtr, reqBytes.length, outPtr, outCap));
      if (n < 0) {
        this.e.blood_free(outPtr, outCap);
        outCap = -n + 4096;
        outPtr = this.e.blood_alloc(outCap, 16) >>> 0;
        new Uint8Array(this.e.memory.buffer, inPtr, reqBytes.length).set(reqBytes);
        n = Number(this.e.bloodywasm_run_json(inPtr, reqBytes.length, outPtr, outCap));
      }
      const raw = this.dec.decode(new Uint8Array(this.e.memory.buffer, outPtr, n));
      return JSON.parse(raw);
    } catch (err) {
      // Re-instantiate cleanly if the guest trapped inside wasm32
      this.reset();
      return { ok: false, trap_kind: 'wasm_host_error', error: err.message };
    } finally {
      try {
        this.e.blood_free(inPtr, reqBytes.length);
        this.e.blood_free(outPtr, outCap);
      } catch {
        this.reset();
      }
    }
  }
}

/**
 * Probe whether dist/bloodywasm supports the v2 API (mode: decode/validate/session)
 * or only the legacy v1 single-call API.
 */
function probeApiVersion(timeoutMs) {
  const emptyModHex = '0061736d01000000';
  const decRes = runNativeSync(
    { wasm_hex: emptyModHex, mode: 'decode', export: '', args: [] },
    timeoutMs,
  );
  if (decRes.ok !== true) return { hasV2Api: false, hasScriptApi: false };
  const scriptRes = runNativeSync(
    { mode: 'script', actions: [] },
    timeoutMs,
  );
  return { hasV2Api: true, hasScriptApi: scriptRes.ok === true };
}

/**
 * Inspect a binary module using V8 WebAssembly.Module.imports to see whether it
 * requires any non-spectest (i.e. cross-module `register`) imports.
 */
function getNonSpectestImports(wasmBytes) {
  try {
    const mod = new WebAssembly.Module(wasmBytes);
    const imps = WebAssembly.Module.imports(mod);
    return imps.filter((imp) => imp.module !== 'spectest');
  } catch {
    return [];
  }
}

function normalizeArgToJsonVal(arg) {
  const t = arg.type;
  const raw = String(arg.value);
  if (t === 'i32') {
    return { kind: 'i32', value: BigInt.asIntN(32, BigInt(raw)).toString() };
  }
  if (t === 'i64') {
    return { kind: 'i64', value: BigInt.asIntN(64, BigInt(raw)).toString() };
  }
  if (t === 'f32') {
    return { kind: 'f32', value: BigInt.asUintN(32, BigInt(raw)).toString() };
  }
  if (t === 'f64') {
    return { kind: 'f64', value: BigInt.asUintN(64, BigInt(raw)).toString() };
  }
  return { kind: t, value: raw };
}

/**
 * Spec-exact bit-level matching for Wasm 1.0 assert_return values,
 * including i32, i64, f32, f64, nan:canonical, and nan:arithmetic.
 */
function matchExpectedVal(actual, expected) {
  if (!actual || actual.kind !== expected.type) {
    return {
      ok: false,
      detail: `type mismatch: got ${actual ? actual.kind : 'none'}, want ${expected.type}`,
    };
  }
  const t = expected.type;
  if (t === 'i32') {
    const got = BigInt.asUintN(32, BigInt(actual.value));
    const want = BigInt.asUintN(32, BigInt(expected.value));
    if (got !== want) {
      return {
        ok: false,
        detail: `i32 got ${actual.value} (u32=${got}), want u32=${want} (i32=${BigInt.asIntN(32, want)})`,
      };
    }
    return { ok: true };
  }
  if (t === 'i64') {
    const got = BigInt.asUintN(64, BigInt(actual.value));
    const want = BigInt.asUintN(64, BigInt(expected.value));
    if (got !== want) {
      return {
        ok: false,
        detail: `i64 got ${actual.value} (u64=${got}), want u64=${want} (i64=${BigInt.asIntN(64, want)})`,
      };
    }
    return { ok: true };
  }
  if (t === 'f32') {
    const got = Number(BigInt.asUintN(32, BigInt(actual.value))) >>> 0;
    const expStr = String(expected.value);
    if (expStr === 'nan:canonical') {
      // Canonical f32 NaN: quiet NaN with payload 0 (sign bit may be 0 or 1)
      if ((got & 0x7fff_ffff) !== 0x7fc0_0000) {
        return {
          ok: false,
          detail: `f32 got 0x${got.toString(16).padStart(8, '0')}, want nan:canonical`,
        };
      }
      return { ok: true };
    }
    if (expStr === 'nan:arithmetic') {
      // Arithmetic f32 NaN: any quiet NaN (exponent all 1s + MSB mantissa bit set)
      if ((got & 0x7fc0_0000) !== 0x7fc0_0000) {
        return {
          ok: false,
          detail: `f32 got 0x${got.toString(16).padStart(8, '0')}, want nan:arithmetic`,
        };
      }
      return { ok: true };
    }
    const want = Number(BigInt.asUintN(32, BigInt(expStr))) >>> 0;
    if (got !== want) {
      return {
        ok: false,
        detail: `f32 got 0x${got.toString(16).padStart(8, '0')}, want 0x${want.toString(16).padStart(8, '0')}`,
      };
    }
    return { ok: true };
  }
  if (t === 'f64') {
    const got = BigInt.asUintN(64, BigInt(actual.value));
    const expStr = String(expected.value);
    if (expStr === 'nan:canonical') {
      // Canonical f64 NaN: quiet NaN with payload 0 (sign bit may be 0 or 1)
      if ((got & 0x7fff_ffff_ffff_ffffn) !== 0x7ff8_0000_0000_0000n) {
        return {
          ok: false,
          detail: `f64 got 0x${got.toString(16).padStart(16, '0')}, want nan:canonical`,
        };
      }
      return { ok: true };
    }
    if (expStr === 'nan:arithmetic') {
      // Arithmetic f64 NaN: any quiet NaN (exponent all 1s + MSB mantissa bit set)
      if ((got & 0x7ff8_0000_0000_0000n) !== 0x7ff8_0000_0000_0000n) {
        return {
          ok: false,
          detail: `f64 got 0x${got.toString(16).padStart(16, '0')}, want nan:arithmetic`,
        };
      }
      return { ok: true };
    }
    const want = BigInt.asUintN(64, BigInt(expStr));
    if (got !== want) {
      return {
        ok: false,
        detail: `f64 got 0x${got.toString(16).padStart(16, '0')}, want 0x${want.toString(16).padStart(16, '0')}`,
      };
    }
    return { ok: true };
  }
  return { ok: false, detail: `unsupported expected type ${t}` };
}

function matchExpectedList(actualResults, expectedList) {
  const actual = actualResults || [];
  const expected = expectedList || [];
  if (actual.length !== expected.length) {
    return {
      ok: false,
      detail: `arity mismatch: got ${actual.length} values (${JSON.stringify(actual)}), want ${expected.length}`,
    };
  }
  for (let i = 0; i < expected.length; i++) {
    const m = matchExpectedVal(actual[i], expected[i]);
    if (!m.ok) return { ok: false, detail: `result[${i}]: ${m.detail}` };
  }
  return { ok: true };
}

function makeStats() {
  return {
    passed: 0,
    failed: 0,
    skipped: 0,
    skippedText: 0,
    parityChecked: 0,
    parityMatched: 0,
    parityMismatches: 0,
    byKind: new Map(),
  };
}

function bumpKind(stats, kind, outcome) {
  let k = stats.byKind.get(kind);
  if (!k) {
    k = { passed: 0, failed: 0, skipped: 0 };
    stats.byKind.set(kind, k);
  }
  k[outcome]++;
}

function recordOutcome(fileStat, totalStat, kind, outcome, failureInfo, failuresList, maxFailures) {
  fileStat[outcome]++;
  totalStat[outcome]++;
  bumpKind(fileStat, kind, outcome);
  bumpKind(totalStat, kind, outcome);
  if (outcome === 'failed' && failureInfo && failuresList.length < maxFailures) {
    failuresList.push(failureInfo);
  }
}

function buildSessionAction(cmd) {
  const act = cmd.action;
  if (act.type === 'invoke') {
    return {
      op: 'invoke',
      module_name: act.module || '',
      export: act.field,
      args: (act.args || []).map(normalizeArgToJsonVal),
    };
  }
  if (act.type === 'get') {
    return {
      op: 'get_global',
      module_name: act.module || '',
      export: act.field,
      args: [],
    };
  }
  return null;
}

const HARNESS_ERRORS = new Set([
  'bad_request',
  'bad_arg',
  'runner_error',
  'runner_crash',
  'runner_timeout',
  'runner_bad_json',
  'wasm_host_error',
]);

const NON_RUNTIME_TRAPS = new Set([
  ...HARNESS_ERRORS,
  'decode_error',
  'validation_error',
  'invalid',
  'unlinkable',
  'missing_module',
  'unimplemented',
]);

function checkActionOutcome(cmd, res) {
  if (cmd.type === 'action') {
    if (res.ok) return { ok: true };
    return { ok: false, detail: `bare action trapped: ${res.trap_kind}: ${res.error}` };
  }
  if (cmd.type === 'assert_return') {
    if (!res.ok) {
      return { ok: false, detail: `unexpected trap (${res.trap_kind}): ${res.error}` };
    }
    return matchExpectedList(res.results, cmd.expected);
  }
  if (cmd.type === 'assert_trap') {
    if (res.ok) {
      return {
        ok: false,
        detail: `expected trap "${cmd.text || ''}", but returned ${JSON.stringify(res.results)}`,
      };
    }
    if (NON_RUNTIME_TRAPS.has(res.trap_kind)) {
      return {
        ok: false,
        detail: `expected runtime trap "${cmd.text || ''}", got non-runtime error (${res.trap_kind}): ${res.error}`,
      };
    }
    return { ok: true };
  }
  if (cmd.type === 'assert_exhaustion') {
    if (res.ok) {
      return { ok: false, detail: `expected call_stack_exhausted, but succeeded` };
    }
    if (res.trap_kind === 'call_stack_exhausted' || res.trap_kind === 'stack_overflow') {
      return { ok: true };
    }
    return {
      ok: false,
      detail: `expected call_stack_exhausted, got ${res.trap_kind}: ${res.error}`,
    };
  }
  return { ok: false, detail: `unknown action command type ${cmd.type}` };
}

/**
 * Compare Native vs Wasm-in-Wasm response for strict behavioral parity.
 */
function responsesMatch(nativeRes, wasmRes) {
  return JSON.stringify(nativeRes) === JSON.stringify(wasmRes);
}

async function runPool(tasks, concurrency) {
  const results = new Array(tasks.length);
  let nextIdx = 0;
  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= tasks.length) break;
      results[idx] = await tasks[idx]();
    }
  }
  const workers = [];
  const count = Math.min(concurrency, Math.max(1, tasks.length));
  for (let i = 0; i < count; i++) workers.push(worker());
  await Promise.all(workers);
  return results;
}

async function runSpecFile(jsonFile, opts, apiCaps, wasmCompiled, totalStat, failuresList) {
  const { hasV2Api, hasScriptApi } = apiCaps;
  const filePath = join(specJsonDir, jsonFile);
  const specName = jsonFile.replace(/\.json$/, '');
  const data = JSON.parse(readFileSync(filePath, 'utf8'));
  const fileStat = makeStats();
  const wasmRunner = opts.parity && wasmCompiled ? new WasmInWasmSession(wasmCompiled) : null;

  // Helper to run one request against Native (+ Wasm-in-Wasm if --parity)
  const executeReq = async (req, label) => {
    const nativeRes = await runNativeAsync(req, opts.timeoutMs);
    if (wasmRunner) {
      const wasmRes = wasmRunner.run(req);
      fileStat.parityChecked++;
      totalStat.parityChecked++;
      if (responsesMatch(nativeRes, wasmRes)) {
        fileStat.parityMatched++;
        totalStat.parityMatched++;
      } else {
        fileStat.parityMismatches++;
        totalStat.parityMismatches++;
        if (failuresList.length < opts.maxFailures) {
          failuresList.push({
            file: specName,
            line: 0,
            kind: 'parity',
            detail: `Native !== Wasm-in-Wasm on ${label}\n    native: ${JSON.stringify(nativeRes).slice(0, 220)}\n    wasm:   ${JSON.stringify(wasmRes).slice(0, 220)}`,
          });
        }
      }
    }
    return nativeRes;
  };

  // Multi-module files (register, named modules, cross-module actions) run sequentially
  // inside ONE shared Store via mode="script".
  const hasMultiModule = data.commands.some(
    (c) => c.type === 'register' || (c.action && c.action.module) || (c.type === 'module' && c.name),
  );

  if (hasScriptApi && hasMultiModule) {
    // Track which module commands have at least one action targeting them
    const referencedModuleCmds = new Set();
    const namedModuleCmdIdx = new Map();
    let latestModuleCmdIdx = -1;
    for (let i = 0; i < data.commands.length; i++) {
      const cmd = data.commands[i];
      if (cmd.type === 'module' && cmd.module_type === 'binary') {
        latestModuleCmdIdx = i;
        if (cmd.name) namedModuleCmdIdx.set(cmd.name, i);
      } else if (
        cmd.action &&
        (cmd.type === 'action' ||
          cmd.type === 'assert_return' ||
          cmd.type === 'assert_trap' ||
          cmd.type === 'assert_exhaustion')
      ) {
        const targetIdx = cmd.action.module
          ? namedModuleCmdIdx.get(cmd.action.module)
          : latestModuleCmdIdx;
        if (targetIdx != null && targetIdx >= 0) {
          referencedModuleCmds.add(targetIdx);
        }
      }
    }

    const scriptActions = [];
    const scriptEntries = [];

    for (let i = 0; i < data.commands.length; i++) {
      const cmd = data.commands[i];
      if (cmd.type === 'register') {
        scriptActions.push({
          op: 'register',
          as_name: cmd.as,
          module_name: cmd.name || '',
        });
        scriptEntries.push({ cmd, cmdIdx: i });
        continue;
      }
      if (cmd.type === 'module') {
        if (cmd.module_type !== 'binary') {
          fileStat.skippedText++;
          totalStat.skippedText++;
          continue;
        }
        const wasmBytes = readFileSync(join(specJsonDir, cmd.filename));
        scriptActions.push({
          op: 'instantiate',
          wasm_hex: toHex(wasmBytes),
          module_name: cmd.name || '',
        });
        scriptEntries.push({
          cmd,
          cmdIdx: i,
          isBareModule: !referencedModuleCmds.has(i),
        });
        continue;
      }
      if (
        cmd.type === 'action' ||
        cmd.type === 'assert_return' ||
        cmd.type === 'assert_trap' ||
        cmd.type === 'assert_exhaustion'
      ) {
        if (cmd.type === 'assert_trap' && !cmd.action && cmd.filename) {
          const wasmBytes = readFileSync(join(specJsonDir, cmd.filename));
          scriptActions.push({
            op: 'instantiate',
            wasm_hex: toHex(wasmBytes),
            module_name: '',
          });
          scriptEntries.push({ cmd, cmdIdx: i, isModuleTrap: true });
          continue;
        }
        const sa = buildSessionAction(cmd);
        if (!sa) {
          recordOutcome(fileStat, totalStat, cmd.type, 'skipped', null, failuresList, opts.maxFailures);
          continue;
        }
        scriptActions.push(sa);
        scriptEntries.push({ cmd, cmdIdx: i });
        continue;
      }
      if (
        cmd.type === 'assert_malformed' ||
        cmd.type === 'assert_invalid' ||
        cmd.type === 'assert_unlinkable' ||
        cmd.type === 'assert_uninstantiable'
      ) {
        if (cmd.module_type === 'text') {
          fileStat.skippedText++;
          totalStat.skippedText++;
          continue;
        }
        const wasmBytes = readFileSync(join(specJsonDir, cmd.filename));
        const op =
          cmd.type === 'assert_malformed'
            ? 'decode'
            : cmd.type === 'assert_invalid'
              ? 'validate'
              : 'instantiate';
        scriptActions.push({
          op,
          wasm_hex: toHex(wasmBytes),
          module_name: '',
        });
        scriptEntries.push({ cmd, cmdIdx: i });
        continue;
      }
      recordOutcome(fileStat, totalStat, cmd.type, 'skipped', null, failuresList, opts.maxFailures);
    }

    const res = await executeReq(
      {
        mode: 'script',
        strict_wasm1: opts.strictWasm1,
        actions: scriptActions,
        stop_on_trap: false,
        max_steps: opts.maxSteps,
      },
      `${specName} (script, ${scriptActions.length} ops)`,
    );

    if (!res.ok) {
      for (const entry of scriptEntries) {
        const cmd = entry.cmd;
        if (cmd.type === 'register') continue;
        if (cmd.type === 'module' && !entry.isBareModule) continue;
        recordOutcome(
          fileStat,
          totalStat,
          cmd.type,
          'failed',
          {
            file: specName,
            line: cmd.line,
            kind: cmd.type,
            detail: `script failed (${res.trap_kind}): ${res.error}`,
          },
          failuresList,
          opts.maxFailures,
        );
      }
      return { name: specName, stats: fileStat };
    }

    const actionResults = res.action_results || [];
    for (let idx = 0; idx < scriptEntries.length; idx++) {
      const entry = scriptEntries[idx];
      const cmd = entry.cmd;
      const aRes = actionResults[idx];
      if (!aRes) {
        recordOutcome(
          fileStat,
          totalStat,
          cmd.type,
          'failed',
          {
            file: specName,
            line: cmd.line,
            kind: cmd.type,
            detail: `missing action_results[${idx}]`,
          },
          failuresList,
          opts.maxFailures,
        );
        continue;
      }

      if (cmd.type === 'register') {
        if (!aRes.ok) {
          recordOutcome(
            fileStat,
            totalStat,
            'register',
            'failed',
            {
              file: specName,
              line: cmd.line,
              kind: 'register',
              detail: `register "${cmd.as}" failed (${aRes.trap_kind}): ${aRes.error}`,
            },
            failuresList,
            opts.maxFailures,
          );
        }
        continue;
      }

      if (cmd.type === 'module') {
        if (aRes.ok) {
          if (entry.isBareModule) {
            recordOutcome(fileStat, totalStat, 'module', 'passed', null, failuresList, opts.maxFailures);
          }
        } else {
          recordOutcome(
            fileStat,
            totalStat,
            'module',
            'failed',
            {
              file: specName,
              line: cmd.line,
              kind: 'module',
              detail: `${cmd.filename}: instantiation failed (${aRes.trap_kind}): ${aRes.error}`,
            },
            failuresList,
            opts.maxFailures,
          );
        }
        continue;
      }

      if (cmd.type === 'assert_malformed') {
        if (!aRes.ok && !HARNESS_ERRORS.has(aRes.trap_kind)) {
          recordOutcome(fileStat, totalStat, cmd.type, 'passed', null, failuresList, opts.maxFailures);
        } else {
          recordOutcome(
            fileStat,
            totalStat,
            cmd.type,
            'failed',
            {
              file: specName,
              line: cmd.line,
              kind: cmd.type,
              detail: `${cmd.filename}: expected decode error "${cmd.text || ''}", got ${JSON.stringify(aRes).slice(0, 200)}`,
            },
            failuresList,
            opts.maxFailures,
          );
        }
        continue;
      }

      if (cmd.type === 'assert_invalid') {
        if (!aRes.ok && !HARNESS_ERRORS.has(aRes.trap_kind)) {
          recordOutcome(fileStat, totalStat, cmd.type, 'passed', null, failuresList, opts.maxFailures);
        } else {
          recordOutcome(
            fileStat,
            totalStat,
            cmd.type,
            'failed',
            {
              file: specName,
              line: cmd.line,
              kind: cmd.type,
              detail: `${cmd.filename}: expected validation error "${cmd.text || ''}", got ${JSON.stringify(aRes).slice(0, 200)}`,
            },
            failuresList,
            opts.maxFailures,
          );
        }
        continue;
      }

      if (cmd.type === 'assert_unlinkable') {
        if (!aRes.ok && aRes.trap_kind === 'unlinkable') {
          recordOutcome(fileStat, totalStat, cmd.type, 'passed', null, failuresList, opts.maxFailures);
        } else {
          recordOutcome(
            fileStat,
            totalStat,
            cmd.type,
            'failed',
            {
              file: specName,
              line: cmd.line,
              kind: cmd.type,
              detail: `${cmd.filename}: expected unlinkable "${cmd.text || ''}", got ok=${aRes.ok} trap=${aRes.trap_kind} err=${aRes.error}`,
            },
            failuresList,
            opts.maxFailures,
          );
        }
        continue;
      }

      if (cmd.type === 'assert_uninstantiable' || entry.isModuleTrap) {
        if (!aRes.ok && !NON_RUNTIME_TRAPS.has(aRes.trap_kind)) {
          recordOutcome(fileStat, totalStat, cmd.type, 'passed', null, failuresList, opts.maxFailures);
        } else {
          recordOutcome(
            fileStat,
            totalStat,
            cmd.type,
            'failed',
            {
              file: specName,
              line: cmd.line,
              kind: cmd.type,
              detail: `${cmd.filename}: expected instantiation trap "${cmd.text || ''}", got ok=${aRes.ok} trap=${aRes.trap_kind} err=${aRes.error}`,
            },
            failuresList,
            opts.maxFailures,
          );
        }
        continue;
      }

      const chk = checkActionOutcome(cmd, aRes);
      recordOutcome(
        fileStat,
        totalStat,
        cmd.type,
        chk.ok ? 'passed' : 'failed',
        chk.ok
          ? null
          : {
              file: specName,
              line: cmd.line,
              kind: cmd.type,
              detail: `${cmd.action?.module ? cmd.action.module + '.' : ''}${cmd.action?.field || ''}: ${chk.detail}`,
            },
        failuresList,
        opts.maxFailures,
      );
    }

    return { name: specName, stats: fileStat };
  }

  // Single-module files: group per module instance + standalone decode/validate/unlinkable checks
  const moduleGroups = [];
  const namedGroups = new Map();
  let currentGroup = null;
  const standaloneChecks = [];
  let hasRegister = false;

  for (const cmd of data.commands) {
    if (cmd.type === 'register') {
      hasRegister = true;
      continue;
    }

    if (cmd.type === 'module') {
      if (cmd.module_type !== 'binary') {
        fileStat.skippedText++;
        totalStat.skippedText++;
        continue;
      }
      const wasmBytes = readFileSync(join(specJsonDir, cmd.filename));
      const nonSpectest = getNonSpectestImports(wasmBytes);
      const group = {
        line: cmd.line,
        name: cmd.name || null,
        filename: cmd.filename,
        wasmHex: toHex(wasmBytes),
        skipReason:
          nonSpectest.length > 0
            ? `cross-module import (${nonSpectest[0].module}.${nonSpectest[0].name})`
            : null,
        items: [],
      };
      moduleGroups.push(group);
      currentGroup = group;
      if (cmd.name) namedGroups.set(cmd.name, group);
      continue;
    }

    if (
      cmd.type === 'action' ||
      cmd.type === 'assert_return' ||
      cmd.type === 'assert_trap' ||
      cmd.type === 'assert_exhaustion'
    ) {
      if (cmd.type === 'assert_trap' && !cmd.action && cmd.filename) {
        standaloneChecks.push(cmd);
        continue;
      }
      const target =
        cmd.action && cmd.action.module ? namedGroups.get(cmd.action.module) : currentGroup;
      if (!target) {
        recordOutcome(
          fileStat,
          totalStat,
          cmd.type,
          'skipped',
          null,
          failuresList,
          opts.maxFailures,
        );
        continue;
      }
      target.items.push(cmd);
      continue;
    }

    if (
      cmd.type === 'assert_malformed' ||
      cmd.type === 'assert_invalid' ||
      cmd.type === 'assert_unlinkable' ||
      cmd.type === 'assert_uninstantiable'
    ) {
      if (cmd.module_type === 'text') {
        fileStat.skippedText++;
        totalStat.skippedText++;
        continue;
      }
      standaloneChecks.push(cmd);
      continue;
    }

    recordOutcome(fileStat, totalStat, cmd.type, 'skipped', null, failuresList, opts.maxFailures);
  }

  // Build tasks for standalone checks
  const tasks = [];

  for (const cmd of standaloneChecks) {
    tasks.push(async () => {
      const wasmBytes = readFileSync(join(specJsonDir, cmd.filename));
      if (!hasV2Api) {
        recordOutcome(
          fileStat,
          totalStat,
          cmd.type,
          'failed',
          {
            file: specName,
            line: cmd.line,
            kind: cmd.type,
            detail: `requires v2 api.blood (mode: decode/validate/session)`,
          },
          failuresList,
          opts.maxFailures,
        );
        return;
      }

      if (cmd.type === 'assert_malformed') {
        const res = await executeReq(
          {
            wasm_hex: toHex(wasmBytes),
            mode: 'decode',
            strict_wasm1: opts.strictWasm1,
          },
          `${specName}:${cmd.line} (${cmd.filename})`,
        );
        if (!res.ok && !HARNESS_ERRORS.has(res.trap_kind)) {
          recordOutcome(fileStat, totalStat, cmd.type, 'passed', null, failuresList, opts.maxFailures);
        } else {
          recordOutcome(
            fileStat,
            totalStat,
            cmd.type,
            'failed',
            {
              file: specName,
              line: cmd.line,
              kind: cmd.type,
              detail: `${cmd.filename}: expected decode error "${cmd.text || ''}", got ${JSON.stringify(res).slice(0, 200)}`,
            },
            failuresList,
            opts.maxFailures,
          );
        }
        return;
      }

      if (cmd.type === 'assert_invalid') {
        const res = await executeReq(
          {
            wasm_hex: toHex(wasmBytes),
            mode: 'validate',
            strict_wasm1: opts.strictWasm1,
          },
          `${specName}:${cmd.line} (${cmd.filename})`,
        );
        if (!res.ok && !HARNESS_ERRORS.has(res.trap_kind)) {
          recordOutcome(fileStat, totalStat, cmd.type, 'passed', null, failuresList, opts.maxFailures);
        } else {
          recordOutcome(
            fileStat,
            totalStat,
            cmd.type,
            'failed',
            {
              file: specName,
              line: cmd.line,
              kind: cmd.type,
              detail: `${cmd.filename}: expected validation error "${cmd.text || ''}", got ${JSON.stringify(res).slice(0, 200)}`,
            },
            failuresList,
            opts.maxFailures,
          );
        }
        return;
      }

      if (cmd.type === 'assert_unlinkable') {
        // If this file uses `register`, some unlinkable checks expect a registered module to exist
        // with incompatible signature; still run them since missing/mismatched imports yield unlinkable.
        const res = await executeReq(
          {
            wasm_hex: toHex(wasmBytes),
            mode: 'session',
            strict_wasm1: opts.strictWasm1,
            actions: [],
            max_steps: opts.maxSteps,
          },
          `${specName}:${cmd.line} (${cmd.filename})`,
        );
        if (!res.ok && res.trap_kind === 'unlinkable') {
          recordOutcome(fileStat, totalStat, cmd.type, 'passed', null, failuresList, opts.maxFailures);
        } else {
          recordOutcome(
            fileStat,
            totalStat,
            cmd.type,
            'failed',
            {
              file: specName,
              line: cmd.line,
              kind: cmd.type,
              detail: `${cmd.filename}: expected unlinkable "${cmd.text || ''}", got ok=${res.ok} trap=${res.trap_kind} err=${res.error}`,
            },
            failuresList,
            opts.maxFailures,
          );
        }
        return;
      }

      if (cmd.type === 'assert_uninstantiable' || cmd.type === 'assert_trap') {
        const nonSpectest = getNonSpectestImports(wasmBytes);
        if (nonSpectest.length > 0 && hasRegister) {
          recordOutcome(fileStat, totalStat, cmd.type, 'skipped', null, failuresList, opts.maxFailures);
          return;
        }
        const res = await executeReq(
          {
            wasm_hex: toHex(wasmBytes),
            mode: 'session',
            strict_wasm1: opts.strictWasm1,
            actions: [],
            max_steps: opts.maxSteps,
          },
          `${specName}:${cmd.line} (${cmd.filename})`,
        );
        if (!res.ok && !NON_RUNTIME_TRAPS.has(res.trap_kind)) {
          recordOutcome(fileStat, totalStat, cmd.type, 'passed', null, failuresList, opts.maxFailures);
        } else {
          recordOutcome(
            fileStat,
            totalStat,
            cmd.type,
            'failed',
            {
              file: specName,
              line: cmd.line,
              kind: cmd.type,
              detail: `${cmd.filename}: expected instantiation trap "${cmd.text || ''}", got ok=${res.ok} trap=${res.trap_kind} err=${res.error}`,
            },
            failuresList,
            opts.maxFailures,
          );
        }
      }
    });
  }

  // Build tasks for module groups
  for (const group of moduleGroups) {
    tasks.push(async () => {
      if (group.skipReason) {
        if (group.items.length === 0) {
          recordOutcome(fileStat, totalStat, 'module', 'skipped', null, failuresList, opts.maxFailures);
        } else {
          for (const item of group.items) {
            recordOutcome(fileStat, totalStat, item.type, 'skipped', null, failuresList, opts.maxFailures);
          }
        }
        return;
      }

      // Legacy v1 baseline fallback (single-call RunRequest per action)
      if (!hasV2Api) {
        if (group.items.length === 0) {
          // Cannot verify bare module instantiate in v1 without an export
          recordOutcome(fileStat, totalStat, 'module', 'skipped', null, failuresList, opts.maxFailures);
          return;
        }
        for (const item of group.items) {
          if (!item.action || item.action.type !== 'invoke') {
            recordOutcome(
              fileStat,
              totalStat,
              item.type,
              'failed',
              {
                file: specName,
                line: item.line,
                kind: item.type,
                detail: `v1 baseline does not support ${item.action ? item.action.type : 'action'}`,
              },
              failuresList,
              opts.maxFailures,
            );
            continue;
          }
          const req = {
            wasm_hex: group.wasmHex,
            export: item.action.field,
            args: (item.action.args || []).map(normalizeArgToJsonVal),
            max_steps: opts.maxSteps,
          };
          const res = await executeReq(req, `${specName}:${item.line} (${item.action.field})`);
          const chk = checkActionOutcome(item, res);
          recordOutcome(
            fileStat,
            totalStat,
            item.type,
            chk.ok ? 'passed' : 'failed',
            chk.ok
              ? null
              : {
                  file: specName,
                  line: item.line,
                  kind: item.type,
                  detail: `${group.filename} ${item.action.field}(): ${chk.detail}`,
                },
            failuresList,
            opts.maxFailures,
          );
        }
        return;
      }

      // v2 API: single stateful session per module instance!
      const sessionActions = [];
      const activeItems = [];
      for (const item of group.items) {
        const sa = buildSessionAction(item);
        if (!sa) {
          recordOutcome(fileStat, totalStat, item.type, 'skipped', null, failuresList, opts.maxFailures);
          continue;
        }
        sessionActions.push(sa);
        activeItems.push(item);
      }

      const req = {
        wasm_hex: group.wasmHex,
        mode: 'session',
        strict_wasm1: opts.strictWasm1,
        actions: sessionActions,
        stop_on_trap: false,
        max_steps: opts.maxSteps,
      };
      const res = await executeReq(req, `${specName}:${group.line} (${group.filename})`);

      // Bare module with no actions -> counts as 1 module instantiation test
      if (activeItems.length === 0) {
        if (res.ok) {
          recordOutcome(fileStat, totalStat, 'module', 'passed', null, failuresList, opts.maxFailures);
        } else {
          recordOutcome(
            fileStat,
            totalStat,
            'module',
            'failed',
            {
              file: specName,
              line: group.line,
              kind: 'module',
              detail: `${group.filename}: instantiation failed (${res.trap_kind}): ${res.error}`,
            },
            failuresList,
            opts.maxFailures,
          );
        }
        return;
      }

      // If module itself failed to decode/validate/instantiate, every action in this group fails
      if (!res.ok) {
        for (const item of activeItems) {
          recordOutcome(
            fileStat,
            totalStat,
            item.type,
            'failed',
            {
              file: specName,
              line: item.line,
              kind: item.type,
              detail: `${group.filename} failed to instantiate (${res.trap_kind}): ${res.error}`,
            },
            failuresList,
            opts.maxFailures,
          );
        }
        return;
      }

      const actionResults = res.action_results || [];
      for (let i = 0; i < activeItems.length; i++) {
        const item = activeItems[i];
        const aRes = actionResults[i];
        if (!aRes) {
          recordOutcome(
            fileStat,
            totalStat,
            item.type,
            'failed',
            {
              file: specName,
              line: item.line,
              kind: item.type,
              detail: `${group.filename}: missing action_results[${i}]`,
            },
            failuresList,
            opts.maxFailures,
          );
          continue;
        }
        const chk = checkActionOutcome(item, aRes);
        recordOutcome(
          fileStat,
          totalStat,
          item.type,
          chk.ok ? 'passed' : 'failed',
          chk.ok
            ? null
            : {
                file: specName,
                line: item.line,
                kind: item.type,
                detail: `${group.filename} ${item.action.field}: ${chk.detail}`,
              },
          failuresList,
          opts.maxFailures,
        );
      }
    });
  }

  // Note: Wasm-in-Wasm parity runs synchronously inside executeReq, so concurrency=1 when parity enabled
  const concurrency = wasmRunner ? 1 : opts.jobs;
  await runPool(tasks, concurrency);

  return { name: specName, stats: fileStat };
}

function pct(pass, total) {
  if (total === 0) return '100.0%';
  return `${((pass / total) * 100).toFixed(1)}%`;
}

function renderMarkdownScoreboard(meta, totalStat, fileResults, opts, durationMs) {
  const executed = totalStat.passed + totalStat.failed;
  const specLabel = meta
    ? `\`WebAssembly/spec\` (\`${meta.spec_ref}\` @ \`${(meta.spec_commit || '').slice(0, 10)}\`)`
    : '`WebAssembly/spec`';
  const lines = [];
  lines.push(`### Official ${specLabel} Core Test Suite`);
  lines.push('');
  lines.push(
    `**Overall Binary Conformance:** **${totalStat.passed} / ${executed} (${pct(totalStat.passed, executed)})** across **${fileResults.length} spec files** (${totalStat.failed} failed, ${totalStat.skipped} skipped cross-module/register, ${totalStat.skippedText} WAT text-syntax skipped, ${(durationMs / 1000).toFixed(2)}s).`,
  );
  if (opts.parity) {
    lines.push(
      `**Wasm-in-Wasm Parity (Native == \`dist/bloodywasm.wasm\`):** **${totalStat.parityMatched} / ${totalStat.parityChecked} (${pct(totalStat.parityMatched, totalStat.parityChecked)})**`,
    );
  }
  lines.push('');
  lines.push('| Assertion Kind | Passed | Failed | Skipped | Pass % |');
  lines.push('|---|---:|---:|---:|---:|');
  const kindOrder = [
    'assert_return',
    'assert_trap',
    'assert_exhaustion',
    'assert_invalid',
    'assert_malformed',
    'assert_unlinkable',
    'assert_uninstantiable',
    'action',
    'module',
  ];
  for (const k of kindOrder) {
    const st = totalStat.byKind.get(k);
    if (!st) continue;
    const tot = st.passed + st.failed;
    lines.push(`| \`${k}\` | ${st.passed} | ${st.failed} | ${st.skipped} | ${pct(st.passed, tot)} |`);
  }
  lines.push('');
  lines.push('<details>');
  lines.push(`<summary>Per-file breakdown (${fileResults.length} files)</summary>`);
  lines.push('');
  lines.push('| Spec File | Passed | Failed | Skipped | Pass % |');
  lines.push('|---|---:|---:|---:|---:|');
  for (const fr of fileResults) {
    const st = fr.stats;
    const tot = st.passed + st.failed;
    lines.push(
      `| \`${fr.name}.wast\` | ${st.passed} | ${st.failed} | ${st.skipped} | ${tot === 0 ? '—' : pct(st.passed, tot)} |`,
    );
  }
  lines.push('');
  lines.push('</details>');
  return lines.join('\n');
}

function updateScoreboardFile(targetPath, markdownBlock) {
  const wrapped = `${SCOREBOARD_START}\n${markdownBlock}\n${SCOREBOARD_END}`;
  let content = existsSync(targetPath) ? readFileSync(targetPath, 'utf8') : '';
  const startIdx = content.indexOf(SCOREBOARD_START);
  const endIdx = content.indexOf(SCOREBOARD_END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    content =
      content.slice(0, startIdx) +
      wrapped +
      content.slice(endIdx + SCOREBOARD_END.length);
  } else {
    const sep = content.endsWith('\n') ? '\n' : '\n\n';
    content = `${content}${sep}## Spec Conformance Scoreboard\n\n${wrapped}\n`;
  }
  writeFileSync(targetPath, content);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!existsSync(nativeBin)) {
    console.error(`Missing ${nativeBin}; run ./scripts/build.sh first.`);
    process.exit(1);
  }
  if (opts.parity && !existsSync(wasmPath)) {
    console.error(`Missing ${wasmPath}; run ./scripts/build.sh first.`);
    process.exit(1);
  }

  ensureSpecJson(opts.autoFetch);

  const metaPath = join(specJsonDir, '_meta.json');
  const meta = existsSync(metaPath) ? JSON.parse(readFileSync(metaPath, 'utf8')) : null;
  const apiCaps = probeApiVersion(opts.timeoutMs);
  if (!apiCaps.hasV2Api) {
    console.warn(
      'NOTE: dist/bloodywasm is on baseline v1 API (no mode: decode/validate/session yet); running in legacy fallback mode.',
    );
  }

  let jsonFiles = readdirSync(specJsonDir)
    .filter((f) => f.endsWith('.json') && f !== '_meta.json')
    .sort();
  if (opts.filters.length > 0) {
    jsonFiles = jsonFiles.filter((f) =>
      opts.filters.some((flt) => f.toLowerCase().includes(flt.toLowerCase())),
    );
  }
  if (jsonFiles.length === 0) {
    console.error('No spec JSON files matched.');
    process.exit(1);
  }

  const wasmCompiled = opts.parity ? new WebAssembly.Module(readFileSync(wasmPath)) : null;
  const totalStat = makeStats();
  const failuresList = [];
  const fileResults = [];
  const t0 = performance.now();

  for (const jf of jsonFiles) {
    const fr = await runSpecFile(jf, opts, apiCaps, wasmCompiled, totalStat, failuresList);
    fileResults.push(fr);
    if (opts.verbose) {
      const s = fr.stats;
      const tot = s.passed + s.failed;
      console.log(
        `  ${fr.name.padEnd(28)} ${String(s.passed).padStart(5)}/${String(tot).padEnd(5)} (${tot === 0 ? '  —  ' : pct(s.passed, tot).padStart(6)})  skip=${s.skipped}`,
      );
    }
  }

  const durationMs = performance.now() - t0;
  const executed = totalStat.passed + totalStat.failed;

  if (opts.markdown) {
    console.log(renderMarkdownScoreboard(meta, totalStat, fileResults, opts, durationMs));
  } else {
    console.log(
      `\n=== bloodywasm Official WebAssembly/spec Core Suite (${meta ? meta.spec_ref : 'local'}) ===`,
    );
    for (const fr of fileResults) {
      const s = fr.stats;
      const tot = s.passed + s.failed;
      const status = tot === 0 ? 'N/A ' : s.failed === 0 ? 'PASS' : 'FAIL';
      console.log(
        `  [${status}] ${fr.name.padEnd(28)} ${String(s.passed).padStart(5)}/${String(tot).padEnd(5)} (${tot === 0 ? '  —  ' : pct(s.passed, tot).padStart(6)})${s.skipped ? `  skip=${s.skipped}` : ''}`,
      );
    }
    console.log('\n--- Breakdown by Assertion Kind ---');
    for (const [k, st] of totalStat.byKind.entries()) {
      const tot = st.passed + st.failed;
      console.log(
        `  ${k.padEnd(22)} ${String(st.passed).padStart(5)}/${String(tot).padEnd(5)} (${pct(st.passed, tot).padStart(6)})${st.skipped ? `  skip=${st.skipped}` : ''}`,
      );
    }
    console.log('\n--- Overall Summary ---');
    console.log(
      `  TOTAL        ${totalStat.passed}/${executed} passed (${pct(totalStat.passed, executed)}), ${totalStat.failed} failed`,
    );
    console.log(
      `  SKIPPED      ${totalStat.skipped} cross-module/register, ${totalStat.skippedText} WAT text-format`,
    );
    const execFiles = fileResults.filter((f) => f.stats.passed + f.stats.failed > 0);
    console.log(
      `  FILES        ${execFiles.filter((f) => f.stats.failed === 0).length}/${execFiles.length} executed files 100% passing (${fileResults.length} total)`,
    );
    if (opts.parity) {
      console.log(
        `  WASM-IN-WASM ${totalStat.parityMatched}/${totalStat.parityChecked} matched (${totalStat.parityMismatches} mismatches)`,
      );
    }
    const apiLabel = apiCaps.hasScriptApi ? 'v3-script' : apiCaps.hasV2Api ? 'v2' : 'v1-legacy';
    console.log(`  ELAPSED      ${(durationMs / 1000).toFixed(2)}s (API=${apiLabel})`);

    if (failuresList.length > 0) {
      console.log(`\n--- First ${failuresList.length} Failure(s) ---`);
      for (const fl of failuresList) {
        console.log(`  ${fl.file}:${fl.line} [${fl.kind}] ${fl.detail}`);
      }
    }
  }

  if (opts.writeScoreboard) {
    const md = renderMarkdownScoreboard(meta, totalStat, fileResults, opts, durationMs);
    updateScoreboardFile(opts.writeScoreboard, md);
    console.error(`Wrote spec scoreboard -> ${opts.writeScoreboard}`);
  }

  if (opts.jsonReport) {
    const apiLabel = apiCaps.hasScriptApi ? 'v3-script' : apiCaps.hasV2Api ? 'v2' : 'v1-legacy';
    const report = {
      meta,
      api_version: apiLabel,
      elapsed_ms: Math.round(durationMs),
      total: {
        passed: totalStat.passed,
        failed: totalStat.failed,
        skipped: totalStat.skipped,
        skipped_text: totalStat.skippedText,
        pass_pct: executed === 0 ? 100 : Number(((totalStat.passed / executed) * 100).toFixed(2)),
        parity_checked: totalStat.parityChecked,
        parity_matched: totalStat.parityMatched,
        parity_mismatches: totalStat.parityMismatches,
        by_kind: Object.fromEntries(totalStat.byKind),
      },
      files: fileResults.map((fr) => ({
        name: fr.name,
        passed: fr.stats.passed,
        failed: fr.stats.failed,
        skipped: fr.stats.skipped,
        skipped_text: fr.stats.skippedText,
      })),
      sample_failures: failuresList,
    };
    writeFileSync(opts.jsonReport, JSON.stringify(report, null, 2) + '\n');
    console.error(`Wrote JSON report -> ${opts.jsonReport}`);
  }

  if ((opts.failOnError && totalStat.failed > 0) || totalStat.parityMismatches > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
