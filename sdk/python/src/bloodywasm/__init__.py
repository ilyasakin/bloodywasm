"""Python SDK for bloodywasm — pure-Blood zero-import WebAssembly 1.0 + WASI runtime over Wasmtime."""

from __future__ import annotations

import importlib.resources
import json
import struct
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Mapping, Sequence

import wasmtime

__all__ = [
    "BloodyWasmRuntime",
    "RunResult",
    "Val",
    "ValidationResult",
    "WasmVal",
    "run",
    "validate",
]
__version__ = "1.0.0"

_DEFAULT_OUT_CAP = 64 * 1024

_SHARED_ENGINE: wasmtime.Engine | None = None
_SHARED_MODULE: wasmtime.Module | None = None


@dataclass(frozen=True)
class WasmVal:
    """Lossless typed WebAssembly value passed to or returned from BloodyWasmRuntime."""

    kind: str
    value: Any
    raw: str
    bits: int | None = None


class Val:
    """Lossless constructors for WebAssembly values (`i32`, `i64`, `f32`, `f64`, `v128`)."""

    @staticmethod
    def i32(n: int) -> dict[str, str]:
        v = ((int(n) + 0x80000000) & 0xFFFFFFFF) - 0x80000000
        return {"kind": "i32", "value": str(v)}

    @staticmethod
    def i64(n: int) -> dict[str, str]:
        v = ((int(n) + (1 << 63)) & ((1 << 64) - 1)) - (1 << 63)
        return {"kind": "i64", "value": str(v)}

    @staticmethod
    def f32(n: float) -> dict[str, str]:
        bits = struct.unpack("<I", struct.pack("<f", float(n)))[0]
        return {"kind": "f32", "value": str(bits)}

    @staticmethod
    def f32_bits(bits: int) -> dict[str, str]:
        return {"kind": "f32", "value": str(int(bits) & 0xFFFFFFFF)}

    @staticmethod
    def f64(n: float) -> dict[str, str]:
        bits = struct.unpack("<Q", struct.pack("<d", float(n)))[0]
        return {"kind": "f64", "value": str(bits)}

    @staticmethod
    def f64_bits(bits: int) -> dict[str, str]:
        return {"kind": "f64", "value": str(int(bits) & ((1 << 64) - 1))}

    @staticmethod
    def v128(lo: int, hi: int) -> dict[str, str]:
        mask = (1 << 64) - 1
        return {"kind": "v128", "value": f"{int(lo) & mask}:{int(hi) & mask}"}


@dataclass(frozen=True)
class ValidationResult:
    """Result of decoding or statically validating a WebAssembly binary."""

    ok: bool
    trap_kind: str = ""
    error: str = ""


@dataclass(frozen=True)
class RunResult:
    """Result of executing an exported WebAssembly function in BloodyWasmRuntime."""

    ok: bool
    results: list[WasmVal] = field(default_factory=list)
    trap_kind: str = ""
    error: str = ""
    steps: int = 0
    wasi_exited: bool = False
    exit_code: int = 0
    stdout: bytes = b""
    stdout_text: str = ""
    stderr: bytes = b""
    stderr_text: str = ""


def _locate_bundled_wasm_bytes() -> bytes:
    try:
        pkg_wasm = importlib.resources.files(__name__).joinpath("bloodywasm.wasm")
        if pkg_wasm.is_file():
            return pkg_wasm.read_bytes()
    except Exception:
        pass

    here = Path(__file__).resolve()
    for parent in here.parents:
        for rel in (("web", "bloodywasm.wasm"), ("dist", "bloodywasm.wasm")):
            candidate = parent.joinpath(*rel)
            if candidate.is_file():
                return candidate.read_bytes()

    raise FileNotFoundError(
        "Could not locate bloodywasm.wasm (expected bundled in package or repo web/dist directory)."
    )


def _compile_verified_module(engine: wasmtime.Engine, wasm_bytes: bytes) -> wasmtime.Module:
    module = wasmtime.Module(engine, wasm_bytes)
    if len(module.imports) != 0:
        raise RuntimeError(
            f"bloodywasm.wasm security invariant violated: expected 0 imports, got {len(module.imports)}"
        )
    return module


def _get_shared_engine_and_module() -> tuple[wasmtime.Engine, wasmtime.Module]:
    global _SHARED_ENGINE, _SHARED_MODULE
    if _SHARED_ENGINE is None or _SHARED_MODULE is None:
        _SHARED_ENGINE = wasmtime.Engine()
        _SHARED_MODULE = _compile_verified_module(_SHARED_ENGINE, _locate_bundled_wasm_bytes())
    return _SHARED_ENGINE, _SHARED_MODULE


def _normalize_wasm_hex(wasm_bytes: bytes | bytearray | memoryview | str) -> str:
    if isinstance(wasm_bytes, str):
        return wasm_bytes
    return bytes(wasm_bytes).hex()


def _normalize_arg(arg: Any) -> dict[str, str]:
    if isinstance(arg, dict) and "kind" in arg and "value" in arg:
        return {"kind": str(arg["kind"]), "value": str(arg["value"])}
    if isinstance(arg, WasmVal):
        return {"kind": arg.kind, "value": arg.raw}
    if isinstance(arg, bool):
        return Val.i32(1 if arg else 0)
    if isinstance(arg, int):
        if -0x80000000 <= arg <= 0xFFFFFFFF:
            return Val.i32(arg)
        return Val.i64(arg)
    raise TypeError(f"Unsupported Wasm argument {arg!r}: wrap floats with Val.f32() / Val.f64()")


def _decode_val(raw: Mapping[str, Any]) -> WasmVal:
    kind = str(raw.get("kind", ""))
    raw_val = str(raw.get("value", ""))
    if kind == "i32":
        return WasmVal(kind="i32", value=int(raw_val), raw=raw_val)
    if kind == "i64":
        return WasmVal(kind="i64", value=int(raw_val), raw=raw_val)
    if kind == "f32":
        bits = int(raw_val) & 0xFFFFFFFF
        f = struct.unpack("<f", struct.pack("<I", bits))[0]
        return WasmVal(kind="f32", value=f, raw=raw_val, bits=bits)
    if kind == "f64":
        bits = int(raw_val) & ((1 << 64) - 1)
        f = struct.unpack("<d", struct.pack("<Q", bits))[0]
        return WasmVal(kind="f64", value=f, raw=raw_val, bits=bits)
    if kind == "v128":
        parts = raw_val.split(":")
        lo = int(parts[0]) if len(parts) > 0 and parts[0] else 0
        hi = int(parts[1]) if len(parts) > 1 and parts[1] else 0
        return WasmVal(kind="v128", value=(lo, hi), raw=raw_val)
    return WasmVal(kind=kind, value=raw_val, raw=raw_val)


def _serialize_wasi(wasi: Mapping[str, Any] | None) -> dict[str, Any] | None:
    if not wasi:
        return None
    out: dict[str, Any] = {"enabled": bool(wasi.get("enabled", True))}
    if "args" in wasi and wasi["args"] is not None:
        out["args"] = [str(a) for a in wasi["args"]]
    if "env" in wasi and wasi["env"] is not None:
        env = wasi["env"]
        if isinstance(env, Mapping):
            out["env"] = [f"{k}={v}" for k, v in env.items()]
        else:
            out["env"] = [str(x) for x in env]
    if "stdin_hex" in wasi:
        out["stdin_hex"] = str(wasi["stdin_hex"])
    elif "stdin" in wasi and wasi["stdin"] is not None:
        stdin_val = wasi["stdin"]
        out["stdin_hex"] = (
            stdin_val.encode("utf-8").hex()
            if isinstance(stdin_val, str)
            else bytes(stdin_val).hex()
        )
    if "preopens" in wasi and wasi["preopens"] is not None:
        out["preopens"] = [str(p) for p in wasi["preopens"]]
    if "files" in wasi and wasi["files"] is not None:
        files_wire = []
        for f in wasi["files"]:
            if "data_hex" in f:
                data_hex = str(f["data_hex"])
            elif "data" in f:
                d = f["data"]
                data_hex = d.encode("utf-8").hex() if isinstance(d, str) else bytes(d).hex()
            elif "content" in f:
                data_hex = str(f["content"]).encode("utf-8").hex()
            else:
                data_hex = ""
            files_wire.append(
                {
                    "path": str(f["path"]),
                    "data_hex": data_hex,
                    "writable": bool(f.get("writable", True)),
                }
            )
        out["files"] = files_wire
    if "clock_realtime_ns" in wasi:
        out["clock_realtime_ns"] = int(wasi["clock_realtime_ns"])
    if "clock_monotonic_ns" in wasi:
        out["clock_monotonic_ns"] = int(wasi["clock_monotonic_ns"])
    if "random_seed" in wasi:
        out["random_seed"] = int(wasi["random_seed"])
    return out


class BloodyWasmRuntime:
    """Deterministic, fuel-metered WebAssembly 1.0 + WASI Preview 1 runtime over Wasmtime."""

    def __init__(self, *, wasm_bytes: bytes | None = None) -> None:
        self._closed = False
        if wasm_bytes is not None:
            engine = wasmtime.Engine()
            module = _compile_verified_module(engine, wasm_bytes)
        else:
            engine, module = _get_shared_engine_and_module()

        self._store = wasmtime.Store(engine)
        instance = wasmtime.Instance(self._store, module, [])
        exports = instance.exports(self._store)

        self._memory: wasmtime.Memory = exports["memory"]  # type: ignore[assignment]
        ctors = exports.get("__wasm_call_ctors")
        if ctors is not None:
            ctors(self._store)  # type: ignore[operator]

        self._blood_alloc = exports["blood_alloc"]
        self._blood_free = exports["blood_free"]
        self._run_json = exports["bloodywasm_run_json"]
        self._abi_version_fn = exports.get("bloodywasm_abi_version")

    def __enter__(self) -> BloodyWasmRuntime:
        return self

    def __exit__(self, exc_type, exc, tb) -> None:
        self.close()

    def _assert_open(self) -> None:
        if self._closed:
            raise RuntimeError("BloodyWasmRuntime is closed")

    @property
    def abi_version(self) -> int:
        self._assert_open()
        if self._abi_version_fn is not None:
            return int(self._abi_version_fn(self._store)) & 0xFFFFFFFF  # type: ignore[operator]
        return 1

    def raw_run_json(self, request: Mapping[str, Any]) -> dict[str, Any]:
        """Send a raw JSON request directly to ``bloodywasm_run_json``."""
        self._assert_open()
        req_bytes = json.dumps(request, separators=(",", ":")).encode("utf-8")
        in_len = len(req_bytes)
        in_ptr = int(self._blood_alloc(self._store, in_len, 16)) & 0xFFFFFFFF if in_len else 0  # type: ignore[operator]
        if in_len and in_ptr == 0:
            raise MemoryError(f"blood_alloc({in_len}) failed for request input")

        out_cap = _DEFAULT_OUT_CAP
        out_ptr = int(self._blood_alloc(self._store, out_cap, 16)) & 0xFFFFFFFF  # type: ignore[operator]
        if out_ptr == 0:
            if in_ptr:
                self._blood_free(self._store, in_ptr, in_len)  # type: ignore[operator]
            raise MemoryError(f"blood_alloc({out_cap}) failed for response buffer")

        try:
            if in_len:
                self._memory.write(self._store, req_bytes, in_ptr)

            n = int(self._run_json(self._store, in_ptr, in_len, out_ptr, out_cap))  # type: ignore[operator]
            if n < 0:
                needed = -n
                self._blood_free(self._store, out_ptr, out_cap)  # type: ignore[operator]
                out_ptr = 0
                out_cap = needed
                out_ptr = int(self._blood_alloc(self._store, out_cap, 16)) & 0xFFFFFFFF  # type: ignore[operator]
                if out_ptr == 0:
                    raise MemoryError(f"blood_alloc({out_cap}) failed for resized response buffer")
                n = int(self._run_json(self._store, in_ptr, in_len, out_ptr, out_cap))  # type: ignore[operator]
                if n < 0:
                    raise RuntimeError(f"bloodywasm_run_json retry still returned {n}")

            resp_bytes = bytes(self._memory.read(self._store, out_ptr, out_ptr + n))
            return json.loads(resp_bytes.decode("utf-8"))
        finally:
            if in_ptr:
                self._blood_free(self._store, in_ptr, in_len)  # type: ignore[operator]
            if out_ptr:
                self._blood_free(self._store, out_ptr, out_cap)  # type: ignore[operator]

    def decode(
        self, wasm_bytes: bytes | bytearray | memoryview | str, *, strict_wasm1: bool = False
    ) -> ValidationResult:
        """Check whether ``wasm_bytes`` decodes as a valid Wasm binary."""
        raw = self.raw_run_json(
            {
                "wasm_hex": _normalize_wasm_hex(wasm_bytes),
                "mode": "decode",
                "strict_wasm1": bool(strict_wasm1),
            }
        )
        return ValidationResult(
            ok=bool(raw.get("ok", False)),
            trap_kind=str(raw.get("trap_kind", "")),
            error=str(raw.get("error", "")),
        )

    def validate(
        self, wasm_bytes: bytes | bytearray | memoryview | str, *, strict_wasm1: bool = False
    ) -> ValidationResult:
        """Decode and statically validate ``wasm_bytes``."""
        raw = self.raw_run_json(
            {
                "wasm_hex": _normalize_wasm_hex(wasm_bytes),
                "mode": "validate",
                "strict_wasm1": bool(strict_wasm1),
            }
        )
        return ValidationResult(
            ok=bool(raw.get("ok", False)),
            trap_kind=str(raw.get("trap_kind", "")),
            error=str(raw.get("error", "")),
        )

    def run(
        self,
        wasm_bytes: bytes | bytearray | memoryview | str,
        export_name: str,
        args: Sequence[Any] = (),
        *,
        max_steps: int | None = None,
        strict_wasm1: bool = False,
        wasi: Mapping[str, Any] | None = None,
    ) -> RunResult:
        """Decode, validate, instantiate, and invoke an exported Wasm function."""
        req: dict[str, Any] = {
            "wasm_hex": _normalize_wasm_hex(wasm_bytes),
            "mode": "run",
            "strict_wasm1": bool(strict_wasm1),
            "export": export_name,
            "args": [_normalize_arg(a) for a in args],
        }
        if max_steps is not None:
            req["max_steps"] = int(max_steps)
        wasi_cfg = _serialize_wasi(wasi)
        if wasi_cfg is not None:
            req["wasi"] = wasi_cfg

        raw = self.raw_run_json(req)
        decoded_results = [_decode_val(r) for r in raw.get("results", [])]

        stdout_bytes = b""
        stdout_text = ""
        if isinstance(raw.get("stdout_hex"), str):
            hex_str = raw["stdout_hex"]
            stdout_bytes = bytes.fromhex(hex_str) if hex_str else b""
            stdout_text = stdout_bytes.decode("utf-8", errors="replace")
        elif isinstance(raw.get("stdout"), str):
            stdout_text = raw["stdout"]
            stdout_bytes = stdout_text.encode("utf-8")

        stderr_bytes = b""
        stderr_text = ""
        if isinstance(raw.get("stderr_hex"), str):
            hex_str = raw["stderr_hex"]
            stderr_bytes = bytes.fromhex(hex_str) if hex_str else b""
            stderr_text = stderr_bytes.decode("utf-8", errors="replace")
        elif isinstance(raw.get("stderr"), str):
            stderr_text = raw["stderr"]
            stderr_bytes = stderr_text.encode("utf-8")

        return RunResult(
            ok=bool(raw.get("ok", False)),
            results=decoded_results,
            trap_kind=str(raw.get("trap_kind", "")),
            error=str(raw.get("error", "")),
            steps=int(raw.get("steps", 0)),
            wasi_exited=bool(raw.get("wasi_exited", False)),
            exit_code=int(raw.get("exit_code", 0)),
            stdout=stdout_bytes,
            stdout_text=stdout_text,
            stderr=stderr_bytes,
            stderr_text=stderr_text,
        )

    def close(self) -> None:
        self._closed = True


def validate(
    wasm_bytes: bytes | bytearray | memoryview | str, *, strict_wasm1: bool = False
) -> ValidationResult:
    """Convenience one-shot Wasm binary validator."""
    with BloodyWasmRuntime() as rt:
        return rt.validate(wasm_bytes, strict_wasm1=strict_wasm1)


def run(
    wasm_bytes: bytes | bytearray | memoryview | str,
    export_name: str,
    args: Sequence[Any] = (),
    *,
    max_steps: int | None = None,
    strict_wasm1: bool = False,
    wasi: Mapping[str, Any] | None = None,
) -> RunResult:
    """Convenience one-shot Wasm module runner."""
    with BloodyWasmRuntime() as rt:
        return rt.run(
            wasm_bytes,
            export_name,
            args,
            max_steps=max_steps,
            strict_wasm1=strict_wasm1,
            wasi=wasi,
        )
