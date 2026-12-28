using System.Text;
using BloodyWasm;
using Xunit;

namespace BloodyWasm.Tests;

public class BloodyWasmRuntimeTests
{
    // Minimal Wasm binary with:
    //   0: add(i32, i32) -> i32
    //   1: div_s(i32, i32) -> i32
    //   2: spin() -> ()   (infinite loop for fuel trap test)
    private static readonly byte[] NumericAndSpinModule =
    {
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, // magic + version
        // Type section (id=1): 2 types: (i32,i32)->i32 and ()->()
        0x01, 0x0a, 0x02,
        0x60, 0x02, 0x7f, 0x7f, 0x01, 0x7f,
        0x60, 0x00, 0x00,
        // Function section (id=3): 3 funcs -> type 0, 0, 1
        0x03, 0x04, 0x03, 0x00, 0x00, 0x01,
        // Export section (id=7): "add"->0, "div_s"->1, "spin"->2
        0x07, 0x16, 0x03,
        0x03, (byte)'a', (byte)'d', (byte)'d', 0x00, 0x00,
        0x05, (byte)'d', (byte)'i', (byte)'v', (byte)'_', (byte)'s', 0x00, 0x01,
        0x04, (byte)'s', (byte)'p', (byte)'i', (byte)'n', 0x00, 0x02,
        // Code section (id=10):
        //   func 0: local.get 0, local.get 1, i32.add, end
        //   func 1: local.get 0, local.get 1, i32.div_s, end
        //   func 2: loop void, br 0, end, end
        0x0a, 0x19, 0x03,
        0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6a, 0x0b,
        0x07, 0x00, 0x20, 0x00, 0x20, 0x01, 0x6d, 0x0b,
        0x07, 0x00, 0x03, 0x40, 0x0c, 0x00, 0x0b, 0x0b,
    };

    // Statically invalid Wasm module: returns i32 for declared i64 result
    private static readonly byte[] InvalidModule =
    {
        0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00,
        0x01, 0x06, 0x01, 0x60, 0x01, 0x7f, 0x01, 0x7e,
        0x03, 0x02, 0x01, 0x00,
        0x07, 0x07, 0x01, 0x03, (byte)'b', (byte)'a', (byte)'d', 0x00, 0x00,
        0x0a, 0x06, 0x01, 0x04, 0x00, 0x20, 0x00, 0x0b,
    };

    // Build minimal WASI Preview 1 guest writing "hello WASI\n" to stdout and calling proc_exit(7)
    private static byte[] BuildWasiGuestModule()
    {
        var msg = Encoding.UTF8.GetBytes("hello WASI\n");
        var bytes = new List<byte> { 0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00 };

        void AddSection(byte id, List<byte> payload)
        {
            bytes.Add(id);
            WriteUleb(bytes, (uint)payload.Count);
            bytes.AddRange(payload);
        }

        // Type section: (i32,i32,i32,i32)->i32, (i32)->(), ()->()
        AddSection(1, new List<byte>
        {
            3,
            0x60, 4, 0x7f, 0x7f, 0x7f, 0x7f, 1, 0x7f,
            0x60, 1, 0x7f, 0,
            0x60, 0, 0,
        });

        // Import section: wasi_snapshot_preview1.fd_write (type 0), proc_exit (type 1)
        var imp = new List<byte> { 2 };
        WriteStr(imp, "wasi_snapshot_preview1");
        WriteStr(imp, "fd_write");
        imp.Add(0x00);
        imp.Add(0x00);
        WriteStr(imp, "wasi_snapshot_preview1");
        WriteStr(imp, "proc_exit");
        imp.Add(0x00);
        imp.Add(0x01);
        AddSection(2, imp);

        // Function section: 1 func (_start -> type 2)
        AddSection(3, new List<byte> { 1, 2 });

        // Memory section: 1 page
        AddSection(5, new List<byte> { 1, 0x00, 1 });

        // Export section: _start (func 2), memory (mem 0)
        var exp = new List<byte> { 2 };
        WriteStr(exp, "_start");
        exp.Add(0x00);
        exp.Add(0x02);
        WriteStr(exp, "memory");
        exp.Add(0x02);
        exp.Add(0x00);
        AddSection(7, exp);

        // Code section
        var body = new List<byte>
        {
            0x00,             // 0 locals
            0x41, 0x01,       // fd = 1 (stdout)
            0x41, 0x00,       // iovs_ptr = 0
            0x41, 0x01,       // iovs_len = 1
            0x41, 0x40,       // nwritten_ptr = 64 (0x40 -> sleb32 needs 2 bytes: 0xc0 0x00)
        };
        // Replace 0x40 with proper signed LEB128 for 64 (0xc0, 0x00)
        body.RemoveAt(body.Count - 1);
        body.Add(0xc0);
        body.Add(0x00);
        body.AddRange(new byte[]
        {
            0x10, 0x00,       // call fd_write
            0x1a,             // drop
            0x41, 0x07,       // exit_code = 7
            0x10, 0x01,       // call proc_exit
            0x0b,             // end
        });
        var codeSec = new List<byte> { 1 };
        WriteUleb(codeSec, (uint)body.Count);
        codeSec.AddRange(body);
        AddSection(10, codeSec);

        // Data section: iovec at 0 -> { ptr=16, len=msg.Length }, payload at 16
        var dataSec = new List<byte> { 2 };
        // Segment 0 at offset 0
        dataSec.AddRange(new byte[] { 0x00, 0x41, 0x00, 0x0b, 8, 16, 0, 0, 0, (byte)msg.Length, 0, 0, 0 });
        // Segment 1 at offset 16
        dataSec.AddRange(new byte[] { 0x00, 0x41, 16, 0x0b });
        WriteUleb(dataSec, (uint)msg.Length);
        dataSec.AddRange(msg);
        AddSection(11, dataSec);

        return bytes.ToArray();
    }

    private static void WriteUleb(List<byte> buf, uint v)
    {
        do
        {
            byte b = (byte)(v & 0x7f);
            v >>= 7;
            if (v != 0) b |= 0x80;
            buf.Add(b);
        } while (v != 0);
    }

    private static void WriteStr(List<byte> buf, string s)
    {
        var b = Encoding.UTF8.GetBytes(s);
        WriteUleb(buf, (uint)b.Length);
        buf.AddRange(b);
    }

    [Fact]
    public void AbiVersionAndValidationWork()
    {
        using var runtime = new BloodyWasmRuntime();
        Assert.Equal(1u, runtime.AbiVersion);

        Assert.True(runtime.Decode(NumericAndSpinModule, strictWasm1: true).Ok);
        Assert.True(runtime.Validate(NumericAndSpinModule, strictWasm1: true).Ok);

        var malformed = runtime.Decode(new byte[] { 0xde, 0xad, 0xbe, 0xef }, strictWasm1: true);
        Assert.False(malformed.Ok);
        Assert.Equal("decode_error", malformed.TrapKind);

        var invalid = runtime.Validate(InvalidModule, strictWasm1: true);
        Assert.False(invalid.Ok);
        Assert.Equal("validation_error", invalid.TrapKind);
    }

    [Fact]
    public void AddAndTrapExecutionWork()
    {
        using var runtime = new BloodyWasmRuntime();

        var sum = runtime.Run(NumericAndSpinModule, "add", new[] { WasmVal.I32(20), WasmVal.I32(22) });
        Assert.True(sum.Ok);
        Assert.Single(sum.Results);
        Assert.Equal("i32", sum.Results[0].Kind);
        Assert.Equal(42, sum.Results[0].AsInt32());
        Assert.True(sum.Steps > 0);

        var divZero = runtime.Run(NumericAndSpinModule, "div_s", new[] { WasmVal.I32(10), WasmVal.I32(0) });
        Assert.False(divZero.Ok);
        Assert.Equal("integer_divide_by_zero", divZero.TrapKind);
    }

    [Fact]
    public void FuelLimitTrapsInfiniteLoop()
    {
        using var runtime = new BloodyWasmRuntime();

        var outOfFuel = runtime.Run(NumericAndSpinModule, "spin", Array.Empty<WasmVal>(), maxSteps: 200);
        Assert.False(outOfFuel.Ok);
        Assert.Equal("out_of_fuel", outOfFuel.TrapKind);
        Assert.True(outOfFuel.Steps >= 200);
    }

    [Fact]
    public void WasiGuestCapturesStdoutAndExitCode()
    {
        using var runtime = new BloodyWasmRuntime();
        var wasiGuest = BuildWasiGuestModule();

        var denied = runtime.Run(wasiGuest, "_start");
        Assert.False(denied.Ok);
        Assert.Equal("unlinkable", denied.TrapKind);

        var res = runtime.Run(
            wasiGuest,
            "_start",
            options: new RunOptions
            {
                Wasi = new WasiOptions
                {
                    Enabled = true,
                    Args = new[] { "guest.wasm" },
                    Env = new Dictionary<string, string> { ["RUNTIME"] = "bloodywasm" },
                },
            });
        Assert.True(res.Ok);
        Assert.True(res.WasiExited);
        Assert.Equal(7, res.ExitCode);
        Assert.Equal("hello WASI\n", res.StdoutText);
        Assert.Equal(string.Empty, res.StderrText);
        Assert.True(res.Steps > 0);
    }

    [Fact]
    public void DisposeIsIdempotentAndGuardsSubsequentCalls()
    {
        var runtime = new BloodyWasmRuntime();
        runtime.Dispose();
        runtime.Dispose();
        Assert.Throws<ObjectDisposedException>(() => runtime.Run(NumericAndSpinModule, "add", new[] { WasmVal.I32(1), WasmVal.I32(2) }));
    }
}
