export type WasmBytesInput = Uint8Array | ArrayBuffer | ArrayBufferView | string;
export type WasmSource = Uint8Array | ArrayBuffer | ArrayBufferView | URL | string | WebAssembly.Module;

export type ValKind = 'i32' | 'i64' | 'f32' | 'f64' | 'v128';

export interface RawJsonVal {
  kind: ValKind | string;
  value: string;
}

export interface DecodedI32Val {
  kind: 'i32';
  value: number;
  raw: string;
}

export interface DecodedI64Val {
  kind: 'i64';
  value: bigint;
  raw: string;
}

export interface DecodedF32Val {
  kind: 'f32';
  value: number;
  bits: number;
  raw: string;
}

export interface DecodedF64Val {
  kind: 'f64';
  value: number;
  bits: bigint;
  raw: string;
}

export interface DecodedV128Val {
  kind: 'v128';
  value: [bigint, bigint];
  lo: bigint;
  hi: bigint;
  raw: string;
}

export type DecodedVal =
  | DecodedI32Val
  | DecodedI64Val
  | DecodedF32Val
  | DecodedF64Val
  | DecodedV128Val;

export type WasmArg = RawJsonVal | number | bigint;

export interface WasiFileInput {
  path: string;
  data?: Uint8Array | ArrayBuffer | ArrayBufferView | string;
  dataHex?: string;
  content?: string;
  writable?: boolean;
}

export interface WasiOptions {
  enabled?: boolean;
  args?: string[];
  env?: string[] | Record<string, string>;
  stdin?: Uint8Array | ArrayBuffer | ArrayBufferView | string;
  stdinHex?: string;
  preopens?: string[];
  files?: WasiFileInput[];
  clockRealtimeNs?: number;
  clockMonotonicNs?: number;
  randomSeed?: number;
}

export interface WasiVfsFileOutput {
  path: string;
  data: Uint8Array;
  dataHex: string;
  text: string;
}

export interface WasiOutputs {
  stdout?: Uint8Array;
  stdoutText?: string;
  stderr?: Uint8Array;
  stderrText?: string;
  wasiExited?: boolean;
  exitCode?: number;
  vfsFiles?: WasiVfsFileOutput[];
}

export interface CheckOptions {
  strictWasm1?: boolean;
}

export interface RunOptions {
  maxSteps?: number;
  strictWasm1?: boolean;
  wasi?: WasiOptions;
}

export interface CheckResult {
  ok: boolean;
  trapKind: string;
  error: string;
}

export interface RunResult extends WasiOutputs {
  ok: boolean;
  results: DecodedVal[];
  rawResults: RawJsonVal[];
  trapKind: string;
  error: string;
  steps: number;
}

export interface TrapInfo {
  kind: string;
  message: string;
}

export interface SessionActionInput {
  op: 'invoke' | 'get_global' | 'mem_write_hex' | 'mem_read_hex' | string;
  export?: string;
  moduleName?: string;
  args?: WasmArg[];
  addr?: number;
  addrFromStep?: number;
  addrFromIdx?: number;
  data?: Uint8Array | ArrayBuffer | ArrayBufferView | string;
  dataHex?: string;
  len?: number;
  lenFromStep?: number;
  lenFromIdx?: number;
  wasm?: WasmBytesInput;
  wasmHex?: string;
}

export interface ActionCallResult {
  ok: boolean;
  results: DecodedVal[];
  rawResults: RawJsonVal[];
  dataHex: string;
  data?: Uint8Array;
  trapKind: string;
  error: string;
  steps: number;
}

export interface SessionRunOptions {
  stopOnTrap?: boolean;
  commit?: boolean;
}

export interface SessionRunResult extends WasiOutputs {
  ok: boolean;
  actionResults: ActionCallResult[];
  trapKind: string;
  error: string;
  steps: number;
}

export class BloodyWasmError extends Error {
  trapKind: string;
  steps: number;
  constructor(message: string, details?: { trapKind?: string; steps?: number });
}

export class BloodyWasmTrapError extends BloodyWasmError {
  constructor(trapKind: string, message: string, steps?: number);
}

export function f32ToBits(n: number): number;
export function bitsToF32(bits: number | bigint): number;
export function f64ToBits(n: number): bigint;
export function bitsToF64(bits: bigint | number | string): number;
export function decodeVal(raw: RawJsonVal): DecodedVal;
export function bytesToHex(input: Uint8Array | ArrayBuffer | ArrayBufferView): string;
export function hexToBytes(hex: string): Uint8Array;

export const Val: Readonly<{
  i32(n: number | bigint): RawJsonVal;
  i64(n: bigint | number | string): RawJsonVal;
  f32(n: number): RawJsonVal;
  f32Bits(u32: number | bigint): RawJsonVal;
  f64(n: number): RawJsonVal;
  f64Bits(u64: bigint | number | string): RawJsonVal;
  v128(lo: bigint | number | string, hi: bigint | number | string): RawJsonVal;
  f32ToBits: typeof f32ToBits;
  bitsToF32: typeof bitsToF32;
  f64ToBits: typeof f64ToBits;
  bitsToF64: typeof bitsToF64;
  decode: typeof decodeVal;
}>;

export class WasmInstance {
  lastTrap: TrapInfo | null;
  totalSteps: number;

  call(exportName: string, ...args: WasmArg[]): DecodedVal[];
  tryCall(exportName: string, ...args: WasmArg[]): ActionCallResult;
  getGlobal(exportName: string): DecodedVal;
  writeMemory(addr: number, bytes: Uint8Array | ArrayBuffer | ArrayBufferView | string): void;
  readMemory(addr: number, len: number): Uint8Array;
  runSession(actions: SessionActionInput[], options?: SessionRunOptions): SessionRunResult;
  reset(): void;
}

export class BloodyWasm {
  readonly abiVersion: number;
  readonly imports: WebAssembly.ModuleImportDescriptor[];

  static load(wasmBytesOrUrl?: WasmSource): Promise<BloodyWasm>;

  rawRunJson(request: Record<string, unknown>): Record<string, unknown>;
  decode(wasmBytes: WasmBytesInput, options?: CheckOptions): CheckResult;
  validate(wasmBytes: WasmBytesInput, options?: CheckOptions): CheckResult;
  run(wasmBytes: WasmBytesInput, exportName: string, args?: WasmArg[], options?: RunOptions): RunResult;
  instantiate(wasmBytes: WasmBytesInput, options?: RunOptions): WasmInstance;
}

export default BloodyWasm;
