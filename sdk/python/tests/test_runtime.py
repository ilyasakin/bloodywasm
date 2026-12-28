import sys
import unittest
from pathlib import Path

_SRC = str(Path(__file__).resolve().parents[1] / "src")
if _SRC not in sys.path:
    sys.path.insert(0, _SRC)

from bloodywasm import BloodyWasmRuntime, Val, run, validate  # noqa: E402


def _uleb(n: int) -> bytes:
    out = bytearray()
    v = n & 0xFFFFFFFF
    while True:
        b = v & 0x7F
        v >>= 7
        if v:
            b |= 0x80
        out.append(b)
        if not v:
            break
    return bytes(out)


def _str_bytes(s: str) -> bytes:
    b = s.encode("utf-8")
    return _uleb(len(b)) + b


def _section(sec_id: int, payload: bytes) -> bytes:
    return bytes([sec_id]) + _uleb(len(payload)) + payload


# Minimal module with add(i32,i32)->i32, mul_i64(i64,i64)->i64, add_f32(f32,f32)->f32,
# div_s(i32,i32)->i32, spin()->()
_NUMERIC_AND_SPIN_WASM = (
    b"\x00asm\x01\x00\x00\x00"
    + _section(
        1,
        bytes(
            [
                4,
                0x60, 2, 0x7F, 0x7F, 1, 0x7F,  # 0: (i32, i32) -> i32
                0x60, 2, 0x7E, 0x7E, 1, 0x7E,  # 1: (i64, i64) -> i64
                0x60, 2, 0x7D, 0x7D, 1, 0x7D,  # 2: (f32, f32) -> f32
                0x60, 0, 0,                    # 3: () -> ()
            ]
        ),
    )
    + _section(3, bytes([5, 0, 0, 1, 2, 3]))
    + _section(
        7,
        bytes([5])
        + _str_bytes("add") + b"\x00\x00"
        + _str_bytes("div_s") + b"\x00\x01"
        + _str_bytes("mul_i64") + b"\x00\x02"
        + _str_bytes("add_f32") + b"\x00\x03"
        + _str_bytes("spin") + b"\x00\x04",
    )
    + _section(
        10,
        bytes([5])
        + bytes([7, 0, 0x20, 0, 0x20, 1, 0x6A, 0x0B])        # add
        + bytes([7, 0, 0x20, 0, 0x20, 1, 0x6D, 0x0B])        # div_s
        + bytes([7, 0, 0x20, 0, 0x20, 1, 0x7E, 0x0B])        # mul_i64
        + bytes([7, 0, 0x20, 0, 0x20, 1, 0x92, 0x0B])        # add_f32
        + bytes([7, 0, 0x03, 0x40, 0x0C, 0, 0x0B, 0x0B]),    # spin
    )
)

_INVALID_WASM = (
    b"\x00asm\x01\x00\x00\x00"
    + _section(1, bytes([1, 0x60, 1, 0x7F, 1, 0x7E]))
    + _section(3, bytes([1, 0]))
    + _section(7, bytes([1]) + _str_bytes("bad") + b"\x00\x00")
    + _section(10, bytes([1, 4, 0, 0x20, 0, 0x0B]))
)


def _build_wasi_guest() -> bytes:
    msg = b"hello from Python WASI^2!\n"
    imp = (
        bytes([2])
        + _str_bytes("wasi_snapshot_preview1") + _str_bytes("fd_write") + b"\x00\x00"
        + _str_bytes("wasi_snapshot_preview1") + _str_bytes("proc_exit") + b"\x00\x01"
    )
    exp = (
        bytes([2])
        + _str_bytes("_start") + b"\x00\x02"
        + _str_bytes("memory") + b"\x02\x00"
    )
    body = bytes([
        0,
        0x41, 1,          # fd = stdout
        0x41, 0,          # iovs_ptr = 0
        0x41, 1,          # iovs_len = 1
        0x41, 0xC0, 0x00, # nwritten_ptr = 64 (sleb32)
        0x10, 0,          # call fd_write
        0x1A,             # drop
        0x41, 7,          # exit_code = 7
        0x10, 1,          # call proc_exit
        0x0B,
    ])
    data = (
        bytes([2])
        + bytes([0, 0x41, 0, 0x0B, 8, 16, 0, 0, 0, len(msg), 0, 0, 0])
        + bytes([0, 0x41, 16, 0x0B]) + _uleb(len(msg)) + msg
    )
    return (
        b"\x00asm\x01\x00\x00\x00"
        + _section(
            1,
            bytes([
                3,
                0x60, 4, 0x7F, 0x7F, 0x7F, 0x7F, 1, 0x7F,
                0x60, 1, 0x7F, 0,
                0x60, 0, 0,
            ]),
        )
        + _section(2, imp)
        + _section(3, bytes([1, 2]))
        + _section(5, bytes([1, 0, 1]))
        + _section(7, exp)
        + _section(10, bytes([1]) + _uleb(len(body)) + body)
        + _section(11, data)
    )


class BloodyWasmPythonSdkTests(unittest.TestCase):
    def test_abi_decode_and_validate(self) -> None:
        with BloodyWasmRuntime() as rt:
            self.assertEqual(rt.abi_version, 1)
            self.assertTrue(rt.decode(_NUMERIC_AND_SPIN_WASM, strict_wasm1=True).ok)
            self.assertTrue(rt.validate(_NUMERIC_AND_SPIN_WASM, strict_wasm1=True).ok)

            bad = rt.decode(b"\xde\xad\xbe\xef", strict_wasm1=True)
            self.assertFalse(bad.ok)
            self.assertEqual(bad.trap_kind, "decode_error")

            invalid = validate(_INVALID_WASM, strict_wasm1=True)
            self.assertFalse(invalid.ok)
            self.assertEqual(invalid.trap_kind, "validation_error")

    def test_numeric_execution(self) -> None:
        with BloodyWasmRuntime() as rt:
            r32 = rt.run(_NUMERIC_AND_SPIN_WASM, "add", [Val.i32(20), Val.i32(22)])
            self.assertTrue(r32.ok)
            self.assertEqual(r32.results[0].kind, "i32")
            self.assertEqual(r32.results[0].value, 42)
            self.assertGreater(r32.steps, 0)

            r64 = rt.run(_NUMERIC_AND_SPIN_WASM, "mul_i64", [Val.i64(1_000_000_000), Val.i64(3_000)])
            self.assertTrue(r64.ok)
            self.assertEqual(r64.results[0].value, 3_000_000_000_000)

            rf32 = rt.run(_NUMERIC_AND_SPIN_WASM, "add_f32", [Val.f32(1.5), Val.f32(2.25)])
            self.assertTrue(rf32.ok)
            self.assertAlmostEqual(rf32.results[0].value, 3.75)

    def test_traps_and_fuel_limit(self) -> None:
        div_zero = run(_NUMERIC_AND_SPIN_WASM, "div_s", [Val.i32(10), Val.i32(0)])
        self.assertFalse(div_zero.ok)
        self.assertEqual(div_zero.trap_kind, "integer_divide_by_zero")

        out_of_fuel = run(_NUMERIC_AND_SPIN_WASM, "spin", max_steps=200)
        self.assertFalse(out_of_fuel.ok)
        self.assertEqual(out_of_fuel.trap_kind, "out_of_fuel")
        self.assertGreaterEqual(out_of_fuel.steps, 200)

    def test_wasi_in_wasm(self) -> None:
        guest = _build_wasi_guest()
        with BloodyWasmRuntime() as rt:
            denied = rt.run(guest, "_start")
            self.assertFalse(denied.ok)
            self.assertEqual(denied.trap_kind, "unlinkable")

            res = rt.run(
                guest,
                "_start",
                wasi={"enabled": True, "args": ["guest.wasm"], "env": {"RUNTIME": "bloodywasm"}},
            )
            self.assertTrue(res.ok)
            self.assertTrue(res.wasi_exited)
            self.assertEqual(res.exit_code, 7)
            self.assertEqual(res.stdout_text, "hello from Python WASI^2!\n")
            self.assertEqual(res.stderr_text, "")
            self.assertGreater(res.steps, 0)

    def test_close_guard(self) -> None:
        rt = BloodyWasmRuntime()
        rt.close()
        with self.assertRaises(RuntimeError):
            rt.run(_NUMERIC_AND_SPIN_WASM, "add", [1, 2])


if __name__ == "__main__":
    unittest.main()
