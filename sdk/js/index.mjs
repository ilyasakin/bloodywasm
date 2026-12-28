/**
 * bloodywasm JavaScript / TypeScript ESM SDK
 *
 * Zero-dependency wrapper around `dist/bloodywasm.wasm` (a zero-import
 * pure-Blood WebAssembly runtime). Works in Node 20+/24+, browsers, Deno, and Bun.
 */

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

// Reusable 8-byte scratch buffer for lossless IEEE-754 bit conversions.
const floatBuf = new ArrayBuffer(8);
const floatView = new DataView(floatBuf);

/**
 * Error thrown when bloodywasm fails to load, decode, validate, or execute.
 */
export class BloodyWasmError extends Error {
  /**
   * @param {string} message
   * @param {{ trapKind?: string, steps?: number }} [details]
   */
  constructor(message, details = {}) {
    super(message);
    this.name = 'BloodyWasmError';
    this.trapKind = details.trapKind ?? '';
    this.steps = details.steps ?? 0;
  }
}

/**
 * Error thrown when a Wasm guest traps during instantiation or execution.
 */
export class BloodyWasmTrapError extends BloodyWasmError {
  /**
   * @param {string} trapKind
   * @param {string} message
   * @param {number} [steps]
   */
  constructor(trapKind, message, steps = 0) {
    super(message || `Wasm trap: ${trapKind}`, { trapKind, steps });
    this.name = 'BloodyWasmTrapError';
  }
}

/**
 * Convert a JS number to its IEEE-754 binary32 unsigned 32-bit bit pattern.
 * @param {number} n
 * @returns {number}
 */
export function f32ToBits(n) {
  floatView.setFloat32(0, n, true);
  return floatView.getUint32(0, true);
}

/**
 * Convert an unsigned 32-bit IEEE-754 bit pattern to a JS number (f32).
 * @param {number | bigint} bits
 * @returns {number}
 */
export function bitsToF32(bits) {
  floatView.setUint32(0, Number(bits) >>> 0, true);
  return floatView.getFloat32(0, true);
}

/**
 * Convert a JS number to its IEEE-754 binary64 unsigned 64-bit bit pattern.
 * @param {number} n
 * @returns {bigint}
 */
export function f64ToBits(n) {
  floatView.setFloat64(0, n, true);
  return floatView.getBigUint64(0, true);
}

/**
 * Convert an unsigned 64-bit IEEE-754 bit pattern to a JS number (f64).
 * @param {bigint | number | string} bits
 * @returns {number}
 */
export function bitsToF64(bits) {
  floatView.setBigUint64(0, BigInt.asUintN(64, BigInt(bits)), true);
  return floatView.getFloat64(0, true);
}

/**
 * Decode a raw JSON value `{ kind, value }` returned by bloodywasm into a typed JS object.
 * @param {{ kind: string, value: string }} raw
 */
export function decodeVal(raw) {
  if (raw.kind === 'i32') {
    return { kind: 'i32', value: Number(raw.value) | 0, raw: raw.value };
  }
  if (raw.kind === 'i64') {
    return { kind: 'i64', value: BigInt(raw.value), raw: raw.value };
  }
  if (raw.kind === 'f32') {
    const bits = Number(raw.value) >>> 0;
    return { kind: 'f32', value: bitsToF32(bits), bits, raw: raw.value };
  }
  if (raw.kind === 'f64') {
    const bits = BigInt.asUintN(64, BigInt(raw.value));
    return { kind: 'f64', value: bitsToF64(bits), bits, raw: raw.value };
  }
  if (raw.kind === 'v128') {
    const [loStr, hiStr] = String(raw.value).split(':');
    const lo = BigInt.asUintN(64, BigInt(loStr ?? '0'));
    const hi = BigInt.asUintN(64, BigInt(hiStr ?? '0'));
    return { kind: 'v128', value: [lo, hi], lo, hi, raw: raw.value };
  }
  return { kind: raw.kind, value: raw.value, raw: raw.value };
}

/**
 * Lossless Wasm value constructors & helpers.
 */
export const Val = Object.freeze({
  /**
   * Construct a 32-bit integer Wasm value (`i32`).
   * @param {number | bigint} n
   */
  i32(n) {
    const v = typeof n === 'bigint' ? Number(BigInt.asIntN(32, n)) : Number(n) | 0;
    return { kind: 'i32', value: String(v) };
  },

  /**
   * Construct a 64-bit integer Wasm value (`i64`).
   * @param {bigint | number | string} n
   */
  i64(n) {
    const v = BigInt.asIntN(64, BigInt(n));
    return { kind: 'i64', value: v.toString() };
  },

  /**
   * Construct a 32-bit IEEE-754 float Wasm value (`f32`) from a JS number.
   * @param {number} n
   */
  f32(n) {
    return { kind: 'f32', value: String(f32ToBits(n)) };
  },

  /**
   * Construct a 32-bit IEEE-754 float Wasm value (`f32`) from exact raw bits.
   * @param {number | bigint} u32
   */
  f32Bits(u32) {
    return { kind: 'f32', value: String(Number(u32) >>> 0) };
  },

  /**
   * Construct a 64-bit IEEE-754 float Wasm value (`f64`) from a JS number.
   * @param {number} n
   */
  f64(n) {
    return { kind: 'f64', value: f64ToBits(n).toString() };
  },

  /**
   * Construct a 64-bit IEEE-754 float Wasm value (`f64`) from exact raw bits.
   * @param {bigint | number | string} u64
   */
  f64Bits(u64) {
    return { kind: 'f64', value: BigInt.asUintN(64, BigInt(u64)).toString() };
  },

  /**
   * Construct a 128-bit SIMD vector Wasm value (`v128`) from two unsigned 64-bit lanes.
   * @param {bigint | number | string} lo
   * @param {bigint | number | string} hi
   */
  v128(lo, hi) {
    const loU = BigInt.asUintN(64, BigInt(lo));
    const hiU = BigInt.asUintN(64, BigInt(hi));
    return { kind: 'v128', value: `${loU}:${hiU}` };
  },

  f32ToBits,
  bitsToF32,
  f64ToBits,
  bitsToF64,
  decode: decodeVal,
});

/**
 * Convert bytes to lowercase hex string.
 * @param {Uint8Array | ArrayBuffer | ArrayBufferView} input
 * @returns {string}
 */
export function bytesToHex(input) {
  let bytes;
  if (input instanceof Uint8Array) {
    bytes = input;
  } else if (input instanceof ArrayBuffer) {
    bytes = new Uint8Array(input);
  } else if (ArrayBuffer.isView(input)) {
    bytes = new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  } else {
    throw new TypeError('Expected Uint8Array, ArrayBuffer, or ArrayBufferView');
  }
  const hex = new Array(bytes.length);
  for (let i = 0; i < bytes.length; i++) {
    hex[i] = bytes[i].toString(16).padStart(2, '0');
  }
  return hex.join('');
}

/**
 * Convert a hex string to Uint8Array.
 * @param {string} hex
 * @returns {Uint8Array}
 */
export function hexToBytes(hex) {
  if (typeof hex !== 'string' || (hex.length & 1) !== 0) {
    throw new TypeError('Expected even-length hex string');
  }
  const out = new Uint8Array(hex.length >>> 1);
  for (let i = 0; i < out.length; i++) {
    const byte = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) {
      throw new TypeError(`Invalid hex byte at offset ${i * 2}`);
    }
    out[i] = byte;
  }
  return out;
}

/**
 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | string} wasmBytes
 * @returns {string}
 */
function normalizeWasmHex(wasmBytes) {
  if (typeof wasmBytes === 'string') return wasmBytes;
  return bytesToHex(wasmBytes);
}

/**
 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | string} data
 * @returns {string}
 */
function normalizeDataHex(data) {
  if (typeof data === 'string') return bytesToHex(textEncoder.encode(data));
  return bytesToHex(data);
}

/**
 * Normalize a single Wasm argument to `{ kind, value }`.
 * Accepts `Val.*` objects, `bigint` (as `i64`), or 32-bit integer `number` (as `i32`).
 * @param {unknown} arg
 * @returns {{ kind: string, value: string }}
 */
function normalizeArg(arg) {
  if (arg && typeof arg === 'object' && typeof arg.kind === 'string' && typeof arg.value === 'string') {
    return { kind: arg.kind, value: arg.value };
  }
  if (typeof arg === 'bigint') {
    return Val.i64(arg);
  }
  if (typeof arg === 'number') {
    if (Number.isInteger(arg) && arg >= -2147483648 && arg <= 4294967295) {
      return Val.i32(arg);
    }
    throw new TypeError(
      `Ambiguous numeric argument ${arg}: wrap floats with Val.f32(n) / Val.f64(n) and 64-bit ints with Val.i64(n)`
    );
  }
  throw new TypeError(`Unsupported Wasm argument: ${String(arg)}`);
}

/**
 * @param {Array<unknown>} [args]
 */
function normalizeArgs(args) {
  if (!args || args.length === 0) return [];
  return args.map(normalizeArg);
}

/**
 * Serialize ergonomic JS WASI options to the `api.blood` snake_case JSON schema.
 * @param {Record<string, any> | undefined} wasi
 */
function serializeWasiConfig(wasi) {
  if (!wasi) return undefined;
  const out = {
    enabled: wasi.enabled ?? true,
  };
  if (Array.isArray(wasi.args)) {
    out.args = wasi.args.map(String);
  }
  if (Array.isArray(wasi.env)) {
    out.env = wasi.env.map(String);
  } else if (wasi.env && typeof wasi.env === 'object') {
    out.env = Object.entries(wasi.env).map(([k, v]) => `${k}=${v}`);
  }
  if (typeof wasi.stdinHex === 'string') {
    out.stdin_hex = wasi.stdinHex;
  } else if (typeof wasi.stdin_hex === 'string') {
    out.stdin_hex = wasi.stdin_hex;
  } else if (wasi.stdin !== undefined) {
    out.stdin_hex = normalizeDataHex(wasi.stdin);
  }
  if (Array.isArray(wasi.preopens)) {
    out.preopens = wasi.preopens.map(String);
  }
  if (Array.isArray(wasi.files)) {
    out.files = wasi.files.map((f) => {
      let data_hex = '';
      if (typeof f.dataHex === 'string') data_hex = f.dataHex;
      else if (typeof f.data_hex === 'string') data_hex = f.data_hex;
      else if (f.data !== undefined) data_hex = normalizeDataHex(f.data);
      else if (typeof f.content === 'string') data_hex = bytesToHex(textEncoder.encode(f.content));
      return {
        path: String(f.path),
        data_hex,
        writable: f.writable ?? true,
      };
    });
  }
  const rt = wasi.clockRealtimeNs ?? wasi.clock_realtime_ns;
  if (rt !== undefined) out.clock_realtime_ns = Number(rt);
  const mono = wasi.clockMonotonicNs ?? wasi.clock_monotonic_ns;
  if (mono !== undefined) out.clock_monotonic_ns = Number(mono);
  const seed = wasi.randomSeed ?? wasi.random_seed;
  if (seed !== undefined) out.random_seed = Number(seed);
  return out;
}

/**
 * Extract optional WASI output fields from a raw `RunResponse`.
 * @param {Record<string, any>} raw
 * @param {boolean} includeWasi
 */
function extractWasiOutputs(raw, includeWasi) {
  const hasWasiData =
    includeWasi ||
    raw.wasi_exited === true ||
    (typeof raw.stdout_hex === 'string' && raw.stdout_hex.length > 0) ||
    (typeof raw.stderr_hex === 'string' && raw.stderr_hex.length > 0) ||
    (typeof raw.stdout === 'string' && raw.stdout.length > 0) ||
    (typeof raw.stderr === 'string' && raw.stderr.length > 0) ||
    (Array.isArray(raw.vfs_files) && raw.vfs_files.length > 0);

  if (!hasWasiData) return {};

  const out = {};

  if (typeof raw.stdout_hex === 'string') {
    const bytes = raw.stdout_hex.length > 0 ? hexToBytes(raw.stdout_hex) : new Uint8Array(0);
    out.stdout = bytes;
    out.stdoutText = textDecoder.decode(bytes);
  } else if (typeof raw.stdout === 'string') {
    out.stdoutText = raw.stdout;
    out.stdout = textEncoder.encode(raw.stdout);
  } else if (includeWasi) {
    out.stdout = new Uint8Array(0);
    out.stdoutText = '';
  }

  if (typeof raw.stderr_hex === 'string') {
    const bytes = raw.stderr_hex.length > 0 ? hexToBytes(raw.stderr_hex) : new Uint8Array(0);
    out.stderr = bytes;
    out.stderrText = textDecoder.decode(bytes);
  } else if (typeof raw.stderr === 'string') {
    out.stderrText = raw.stderr;
    out.stderr = textEncoder.encode(raw.stderr);
  } else if (includeWasi) {
    out.stderr = new Uint8Array(0);
    out.stderrText = '';
  }

  if (typeof raw.wasi_exited === 'boolean') {
    out.wasiExited = raw.wasi_exited;
  }
  if (typeof raw.exit_code === 'number') {
    out.exitCode = raw.exit_code;
  } else if (includeWasi) {
    out.exitCode = 0;
  }

  if (Array.isArray(raw.vfs_files)) {
    out.vfsFiles = raw.vfs_files.map((f) => {
      const hex = typeof f.data_hex === 'string' ? f.data_hex : '';
      const data = hex.length > 0
        ? hexToBytes(hex)
        : (typeof f.content === 'string' ? textEncoder.encode(f.content) : new Uint8Array(0));
      return {
        path: String(f.path),
        data,
        dataHex: hex || bytesToHex(data),
        text: textDecoder.decode(data),
      };
    });
  } else if (includeWasi) {
    out.vfsFiles = [];
  }

  return out;
}

/**
 * Normalize a session action from JS camelCase or wire snake_case into `SessionAction`.
 * @param {Record<string, any>} act
 */
function serializeSessionAction(act) {
  const out = { op: act.op };
  if (act.export !== undefined) out.export = String(act.export);
  if (act.moduleName !== undefined) out.module_name = String(act.moduleName);
  else if (act.module_name !== undefined) out.module_name = String(act.module_name);
  if (act.args !== undefined) out.args = normalizeArgs(act.args);
  if (act.addr !== undefined) out.addr = Number(act.addr) >>> 0;
  if (act.addrFromStep !== undefined) out.addr_from_step = Number(act.addrFromStep) | 0;
  else if (act.addr_from_step !== undefined) out.addr_from_step = Number(act.addr_from_step) | 0;
  if (act.addrFromIdx !== undefined) out.addr_from_idx = Number(act.addrFromIdx) >>> 0;
  else if (act.addr_from_idx !== undefined) out.addr_from_idx = Number(act.addr_from_idx) >>> 0;
  if (act.dataHex !== undefined) out.data_hex = String(act.dataHex);
  else if (act.data_hex !== undefined) out.data_hex = String(act.data_hex);
  else if (act.data !== undefined) out.data_hex = normalizeDataHex(act.data);
  if (act.len !== undefined) out.len = Number(act.len) >>> 0;
  if (act.lenFromStep !== undefined) out.len_from_step = Number(act.lenFromStep) | 0;
  else if (act.len_from_step !== undefined) out.len_from_step = Number(act.len_from_step) | 0;
  if (act.lenFromIdx !== undefined) out.len_from_idx = Number(act.lenFromIdx) >>> 0;
  else if (act.len_from_idx !== undefined) out.len_from_idx = Number(act.len_from_idx) >>> 0;
  if (act.wasmHex !== undefined) out.wasm_hex = String(act.wasmHex);
  else if (act.wasm_hex !== undefined) out.wasm_hex = String(act.wasm_hex);
  else if (act.wasm !== undefined) out.wasm_hex = normalizeWasmHex(act.wasm);
  return out;
}

/**
 * Decode a raw `ActionResult` returned from `mode: "session"`.
 * @param {Record<string, any>} r
 */
function decodeActionResult(r) {
  const rawResults = Array.isArray(r.results) ? r.results : [];
  const dataHex = typeof r.data_hex === 'string' ? r.data_hex : '';
  return {
    ok: Boolean(r.ok),
    results: rawResults.map(decodeVal),
    rawResults,
    dataHex,
    data: dataHex.length > 0 ? hexToBytes(dataHex) : undefined,
    trapKind: r.trap_kind ?? '',
    error: r.error ?? '',
    steps: Number(r.steps ?? 0),
  };
}

/**
 * Load raw bytes of `bloodywasm.wasm` across Node, browsers, Deno, and Bun.
 * @param {Uint8Array | ArrayBuffer | ArrayBufferView | URL | string | WebAssembly.Module} [source]
 * @returns {Promise<Uint8Array | WebAssembly.Module>}
 */
async function loadWasmSource(source) {
  if (source instanceof WebAssembly.Module) {
    return source;
  }
  if (source instanceof Uint8Array) {
    return source;
  }
  if (source instanceof ArrayBuffer) {
    return new Uint8Array(source);
  }
  if (ArrayBuffer.isView(source)) {
    return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
  }

  const isNode =
    typeof process !== 'undefined' &&
    Boolean(process.versions && process.versions.node);

  if (source === undefined || source === null) {
    const candidates = [
      new URL('./bloodywasm.wasm', import.meta.url),
      new URL('../../dist/bloodywasm.wasm', import.meta.url),
      new URL('../../web/bloodywasm.wasm', import.meta.url),
    ];
    if (isNode) {
      const { existsSync } = await import('node:fs');
      const { readFile } = await import('node:fs/promises');
      const { fileURLToPath } = await import('node:url');
      for (const candidate of candidates) {
        const fsPath = fileURLToPath(candidate);
        if (existsSync(fsPath)) {
          return new Uint8Array(await readFile(fsPath));
        }
      }
      throw new BloodyWasmError(
        `Could not locate bloodywasm.wasm (checked ${candidates.map((u) => fileURLToPath(u)).join(', ')})`
      );
    }
    if (typeof fetch === 'function') {
      const bundledUrl = candidates[0];
      const resp = await fetch(bundledUrl);
      if (!resp.ok) {
        throw new BloodyWasmError(`Failed to fetch ${bundledUrl}: HTTP ${resp.status}`);
      }
      return new Uint8Array(await resp.arrayBuffer());
    }
    throw new BloodyWasmError('Provide bloodywasm.wasm bytes or URL in this runtime');
  }

  if (source instanceof URL) {
    if (source.protocol === 'file:' && isNode) {
      const { readFile } = await import('node:fs/promises');
      const { fileURLToPath } = await import('node:url');
      return new Uint8Array(await readFile(fileURLToPath(source)));
    }
    const resp = await fetch(source);
    if (!resp.ok) {
      throw new BloodyWasmError(`Failed to fetch ${source}: HTTP ${resp.status}`);
    }
    return new Uint8Array(await resp.arrayBuffer());
  }

  if (typeof source === 'string') {
    if (/^(https?|data|blob):/i.test(source)) {
      const resp = await fetch(source);
      if (!resp.ok) {
        throw new BloodyWasmError(`Failed to fetch ${source}: HTTP ${resp.status}`);
      }
      return new Uint8Array(await resp.arrayBuffer());
    }
    if (isNode) {
      const { readFile } = await import('node:fs/promises');
      if (source.startsWith('file://')) {
        const { fileURLToPath } = await import('node:url');
        return new Uint8Array(await readFile(fileURLToPath(source)));
      }
      return new Uint8Array(await readFile(source));
    }
    const resp = await fetch(source);
    if (!resp.ok) {
      throw new BloodyWasmError(`Failed to fetch ${source}: HTTP ${resp.status}`);
    }
    return new Uint8Array(await resp.arrayBuffer());
  }

  throw new TypeError('Unsupported bloodywasm.wasm source type');
}

/**
 * Stateful handle over a validated Wasm guest module.
 *
 * Because `bloodywasm.wasm` exposes a pure stateless JSON boundary, `WasmInstance`
 * maintains a deterministic action log for interactive `call`, `getGlobal`,
 * `writeMemory`, and `readMemory` calls, and also supports single-shot batch
 * execution via `runSession(actions)`.
 */
export class WasmInstance {
  /**
   * @param {BloodyWasm} runtime
   * @param {string} wasmHex
   * @param {{ maxSteps?: number, strictWasm1?: boolean, wasi?: Record<string, any> }} [options]
   */
  constructor(runtime, wasmHex, options = {}) {
    this._runtime = runtime;
    this._wasmHex = wasmHex;
    this._maxSteps = options.maxSteps;
    this._strictWasm1 = Boolean(options.strictWasm1);
    this._wasi = options.wasi;
    /** @type {Array<Record<string, any>>} */
    this._history = [];
    /** @type {{ kind: string, message: string } | null} */
    this.lastTrap = null;
    this.totalSteps = 0;
  }

  /**
   * Build the base `mode: "session"` request payload.
   * @param {Array<Record<string, any>>} actions
   * @param {boolean} stopOnTrap
   */
  _buildSessionReq(actions, stopOnTrap) {
    const req = {
      wasm_hex: this._wasmHex,
      mode: 'session',
      strict_wasm1: this._strictWasm1,
      actions,
      stop_on_trap: stopOnTrap,
    };
    if (this._maxSteps !== undefined) {
      req.max_steps = this._maxSteps;
    }
    const wasi = serializeWasiConfig(this._wasi);
    if (wasi) req.wasi = wasi;
    return req;
  }

  /**
   * Execute a single appended action on top of the current state history.
   * @param {Record<string, any>} action
   * @param {boolean} commit
   */
  _execAction(action, commit) {
    const actions = [...this._history, action];
    const raw = this._runtime.rawRunJson(this._buildSessionReq(actions, false));
    this.totalSteps = Number(raw.steps ?? 0);
    if (!raw.ok) {
      this.lastTrap = { kind: raw.trap_kind ?? 'error', message: raw.error ?? '' };
      throw new BloodyWasmTrapError(this.lastTrap.kind, this.lastTrap.message, this.totalSteps);
    }
    const list = Array.isArray(raw.action_results) ? raw.action_results : [];
    const lastRaw = list[list.length - 1];
    if (!lastRaw) {
      throw new BloodyWasmError('Missing action result from bloodywasm session');
    }
    const decoded = decodeActionResult(lastRaw);
    if (commit) {
      this._history.push(action);
    }
    if (!decoded.ok) {
      this.lastTrap = { kind: decoded.trapKind, message: decoded.error };
    } else {
      this.lastTrap = null;
    }
    return decoded;
  }

  /**
   * Invoke an exported function on this instance.
   * Returns decoded result values (`DecodedVal[]`); throws `BloodyWasmTrapError` on trap.
   * @param {string} exportName
   * @param {...unknown} args
   */
  call(exportName, ...args) {
    const res = this.tryCall(exportName, ...args);
    if (!res.ok) {
      throw new BloodyWasmTrapError(res.trapKind, res.error, res.steps);
    }
    return res.results;
  }

  /**
   * Invoke an exported function without throwing on Wasm trap.
   * @param {string} exportName
   * @param {...unknown} args
   */
  tryCall(exportName, ...args) {
    const action = {
      op: 'invoke',
      export: exportName,
      args: normalizeArgs(args),
    };
    return this._execAction(action, true);
  }

  /**
   * Read the current value of an exported global.
   * @param {string} exportName
   */
  getGlobal(exportName) {
    const action = { op: 'get_global', export: exportName };
    const res = this._execAction(action, false);
    if (!res.ok) {
      throw new BloodyWasmTrapError(res.trapKind, res.error, res.steps);
    }
    return res.results[0];
  }

  /**
   * Write bytes into linear memory 0 at `addr`.
   * @param {number} addr
   * @param {Uint8Array | ArrayBuffer | ArrayBufferView | string} bytes
   */
  writeMemory(addr, bytes) {
    const action = {
      op: 'mem_write_hex',
      addr: Number(addr) >>> 0,
      data_hex: normalizeDataHex(bytes),
    };
    const res = this._execAction(action, true);
    if (!res.ok) {
      throw new BloodyWasmTrapError(res.trapKind, res.error, res.steps);
    }
  }

  /**
   * Read `len` bytes from linear memory 0 starting at `addr`.
   * @param {number} addr
   * @param {number} len
   * @returns {Uint8Array}
   */
  readMemory(addr, len) {
    const action = {
      op: 'mem_read_hex',
      addr: Number(addr) >>> 0,
      len: Number(len) >>> 0,
    };
    const res = this._execAction(action, false);
    if (!res.ok) {
      throw new BloodyWasmTrapError(res.trapKind, res.error, res.steps);
    }
    return res.data ?? new Uint8Array(0);
  }

  /**
   * Execute a batch of session actions in a single bloodywasm call (ideal for
   * high-throughput multi-step workflows and `$step.idx` step references).
   * @param {Array<Record<string, any>>} actions
   * @param {{ stopOnTrap?: boolean, commit?: boolean }} [options]
   */
  runSession(actions, options = {}) {
    const serialized = actions.map(serializeSessionAction);
    const stopOnTrap = Boolean(options.stopOnTrap);
    const combined = options.commit ? [...this._history, ...serialized] : serialized;
    const raw = this._runtime.rawRunJson(this._buildSessionReq(combined, stopOnTrap));
    this.totalSteps = Number(raw.steps ?? 0);

    const allResults = (Array.isArray(raw.action_results) ? raw.action_results : []).map(decodeActionResult);
    const sliceStart = options.commit ? this._history.length : 0;
    const actionResults = allResults.slice(sliceStart);

    if (options.commit && raw.ok) {
      this._history.push(...serialized);
    }

    if (!raw.ok) {
      this.lastTrap = { kind: raw.trap_kind ?? 'error', message: raw.error ?? '' };
    } else {
      let lastFailed = null;
      for (const r of actionResults) {
        if (!r.ok) lastFailed = { kind: r.trapKind, message: r.error };
      }
      this.lastTrap = lastFailed;
    }

    return {
      ok: Boolean(raw.ok),
      actionResults,
      trapKind: raw.trap_kind ?? '',
      error: raw.error ?? '',
      steps: this.totalSteps,
      ...extractWasiOutputs(raw, Boolean(this._wasi)),
    };
  }

  /**
   * Reset accumulated interactive state history back to freshly instantiated state.
   */
  reset() {
    this._history = [];
    this.lastTrap = null;
    this.totalSteps = 0;
  }
}

/**
 * Pure-Blood WebAssembly runtime running inside WebAssembly (`dist/bloodywasm.wasm`).
 */
export class BloodyWasm {
  /**
   * @param {WebAssembly.Instance} instance
   * @param {WebAssembly.Module} module
   */
  constructor(instance, module) {
    this._instance = instance;
    this._module = module;
    this._exports = instance.exports;
    this._defaultOutCap = 64 * 1024;
  }

  /**
   * Load and instantiate `bloodywasm.wasm` (auto-locating `../../dist/bloodywasm.wasm`
   * in Node when `wasmBytesOrUrl` is omitted). Verifies zero Wasm imports.
   * @param {Uint8Array | ArrayBuffer | ArrayBufferView | URL | string | WebAssembly.Module} [wasmBytesOrUrl]
   * @returns {Promise<BloodyWasm>}
   */
  static async load(wasmBytesOrUrl) {
    const loaded = await loadWasmSource(wasmBytesOrUrl);
    const module =
      loaded instanceof WebAssembly.Module ? loaded : await WebAssembly.compile(loaded);

    const imports = WebAssembly.Module.imports(module);
    if (imports.length !== 0) {
      const names = imports.map((i) => `${i.module}.${i.name}`).join(', ');
      throw new BloodyWasmError(
        `bloodywasm.wasm must have 0 imports, found ${imports.length}: ${names}`
      );
    }

    const instance = await WebAssembly.instantiate(module, {});
    const e = instance.exports;
    if (
      !(e.memory instanceof WebAssembly.Memory) ||
      typeof e.blood_alloc !== 'function' ||
      typeof e.blood_free !== 'function' ||
      typeof e.bloodywasm_run_json !== 'function'
    ) {
      throw new BloodyWasmError(
        'bloodywasm.wasm is missing required ABI exports (memory, blood_alloc, blood_free, bloodywasm_run_json)'
      );
    }
    if (typeof e.__wasm_call_ctors === 'function') {
      e.__wasm_call_ctors();
    }
    return new BloodyWasm(instance, module);
  }

  /**
   * ABI version reported by `bloodywasm_abi_version()` (1 for current ABI).
   * @returns {number}
   */
  get abiVersion() {
    if (typeof this._exports.bloodywasm_abi_version === 'function') {
      return Number(this._exports.bloodywasm_abi_version()) >>> 0;
    }
    return 1;
  }

  /**
   * Imports declared by the host `bloodywasm.wasm` module (always empty `[]`).
   */
  get imports() {
    return WebAssembly.Module.imports(this._module);
  }

  /**
   * Send a raw `RunRequest` object directly through `bloodywasm_run_json`,
   * handling linear memory allocation and dynamic output buffer growth.
   * @param {Record<string, any>} request
   * @returns {Record<string, any>}
   */
  rawRunJson(request) {
    const e = this._exports;
    const reqBytes = textEncoder.encode(JSON.stringify(request));
    const inLen = reqBytes.length;
    const inPtr = inLen > 0 ? e.blood_alloc(inLen, 16) >>> 0 : 0;
    if (inLen > 0 && inPtr === 0) {
      throw new BloodyWasmError(`blood_alloc(${inLen}) failed for request input`);
    }

    let outCap = this._defaultOutCap;
    let outPtr = e.blood_alloc(outCap, 16) >>> 0;
    if (outPtr === 0) {
      if (inPtr !== 0) e.blood_free(inPtr, inLen);
      throw new BloodyWasmError(`blood_alloc(${outCap}) failed for response buffer`);
    }

    try {
      if (inLen > 0) {
        new Uint8Array(e.memory.buffer, inPtr, inLen).set(reqBytes);
      }

      let n = Number(e.bloodywasm_run_json(inPtr, inLen, outPtr, outCap));
      if (n < 0) {
        const needed = -n;
        e.blood_free(outPtr, outCap);
        outPtr = 0;
        outCap = needed;
        outPtr = e.blood_alloc(outCap, 16) >>> 0;
        if (outPtr === 0) {
          throw new BloodyWasmError(`blood_alloc(${outCap}) failed for resized response buffer`);
        }
        n = Number(e.bloodywasm_run_json(inPtr, inLen, outPtr, outCap));
        if (n < 0) {
          throw new BloodyWasmError(`bloodywasm_run_json retry still returned ${n}`);
        }
      }

      // Refresh view after Wasm call in case linear memory grew.
      const respBytes = new Uint8Array(e.memory.buffer, outPtr, n);
      return JSON.parse(textDecoder.decode(respBytes));
    } finally {
      if (inPtr !== 0) e.blood_free(inPtr, inLen);
      if (outPtr !== 0) e.blood_free(outPtr, outCap);
    }
  }

  /**
   * Check whether `wasmBytes` decodes cleanly as a valid Wasm binary.
   * @param {Uint8Array | ArrayBuffer | ArrayBufferView | string} wasmBytes
   * @param {{ strictWasm1?: boolean }} [options]
   */
  decode(wasmBytes, options = {}) {
    const raw = this.rawRunJson({
      wasm_hex: normalizeWasmHex(wasmBytes),
      mode: 'decode',
      strict_wasm1: Boolean(options.strictWasm1),
    });
    return {
      ok: Boolean(raw.ok),
      trapKind: raw.trap_kind ?? '',
      error: raw.error ?? '',
    };
  }

  /**
   * Run full binary decoding + static type/stack validation on `wasmBytes`.
   * @param {Uint8Array | ArrayBuffer | ArrayBufferView | string} wasmBytes
   * @param {{ strictWasm1?: boolean }} [options]
   */
  validate(wasmBytes, options = {}) {
    const raw = this.rawRunJson({
      wasm_hex: normalizeWasmHex(wasmBytes),
      mode: 'validate',
      strict_wasm1: Boolean(options.strictWasm1),
    });
    return {
      ok: Boolean(raw.ok),
      trapKind: raw.trap_kind ?? '',
      error: raw.error ?? '',
    };
  }

  /**
   * Decode, validate, instantiate, and invoke a single exported function.
   * @param {Uint8Array | ArrayBuffer | ArrayBufferView | string} wasmBytes
   * @param {string} exportName
   * @param {Array<unknown>} [args]
   * @param {{ maxSteps?: number, strictWasm1?: boolean, wasi?: Record<string, any> }} [options]
   */
  run(wasmBytes, exportName, args = [], options = {}) {
    const req = {
      wasm_hex: normalizeWasmHex(wasmBytes),
      mode: 'run',
      strict_wasm1: Boolean(options.strictWasm1),
      export: exportName,
      args: normalizeArgs(args),
    };
    if (options.maxSteps !== undefined) {
      req.max_steps = options.maxSteps;
    }
    const wasi = serializeWasiConfig(options.wasi);
    if (wasi) req.wasi = wasi;

    const raw = this.rawRunJson(req);
    const rawResults = Array.isArray(raw.results) ? raw.results : [];
    return {
      ok: Boolean(raw.ok),
      results: rawResults.map(decodeVal),
      rawResults,
      trapKind: raw.trap_kind ?? '',
      error: raw.error ?? '',
      steps: Number(raw.steps ?? 0),
      ...extractWasiOutputs(raw, Boolean(options.wasi)),
    };
  }

  /**
   * Validate and instantiate a Wasm module, returning a stateful `WasmInstance`.
   * Throws `BloodyWasmTrapError` if decoding, validation, or `start` execution fails.
   * @param {Uint8Array | ArrayBuffer | ArrayBufferView | string} wasmBytes
   * @param {{ maxSteps?: number, strictWasm1?: boolean, wasi?: Record<string, any> }} [options]
   * @returns {WasmInstance}
   */
  instantiate(wasmBytes, options = {}) {
    const wasmHex = normalizeWasmHex(wasmBytes);
    const inst = new WasmInstance(this, wasmHex, options);
    const probe = this.rawRunJson(inst._buildSessionReq([], true));
    inst.totalSteps = Number(probe.steps ?? 0);
    if (!probe.ok) {
      inst.lastTrap = { kind: probe.trap_kind ?? 'error', message: probe.error ?? '' };
      throw new BloodyWasmTrapError(inst.lastTrap.kind, inst.lastTrap.message, inst.totalSteps);
    }
    return inst;
  }
}

export default BloodyWasm;
