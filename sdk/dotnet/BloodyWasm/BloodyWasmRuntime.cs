using System.Text;
using System.Text.Json;
using Wasmtime;

namespace BloodyWasm;

/// <summary>
/// Lossless typed WebAssembly value passed to or returned from <see cref="BloodyWasmRuntime"/>.
/// </summary>
public sealed class WasmVal
{
    public string Kind { get; }
    public string RawValue { get; }

    public WasmVal(string kind, string rawValue)
    {
        Kind = kind ?? throw new ArgumentNullException(nameof(kind));
        RawValue = rawValue ?? throw new ArgumentNullException(nameof(rawValue));
    }

    public static WasmVal I32(int value) => new("i32", value.ToString());
    public static WasmVal I64(long value) => new("i64", value.ToString());
    public static WasmVal F32(float value) => new("f32", ((uint)BitConverter.SingleToInt32Bits(value)).ToString());
    public static WasmVal F32Bits(uint bits) => new("f32", bits.ToString());
    public static WasmVal F64(double value) => new("f64", ((ulong)BitConverter.DoubleToInt64Bits(value)).ToString());
    public static WasmVal F64Bits(ulong bits) => new("f64", bits.ToString());

    public int AsInt32() => int.Parse(RawValue);
    public long AsInt64() => long.Parse(RawValue);
    public uint AsSingleBits() => uint.Parse(RawValue);
    public float AsSingle() => BitConverter.Int32BitsToSingle(unchecked((int)AsSingleBits()));
    public ulong AsDoubleBits() => ulong.Parse(RawValue);
    public double AsDouble() => BitConverter.Int64BitsToDouble(unchecked((long)AsDoubleBits()));

    public override string ToString() => $"{Kind}({RawValue})";
}

/// <summary>
/// Virtual file staged into a WASI Preview 1 guest environment.
/// </summary>
public sealed class WasiFile
{
    public string Path { get; init; } = string.Empty;
    public byte[] Data { get; init; } = Array.Empty<byte>();
    public bool Writable { get; init; } = true;
}

/// <summary>
/// Configuration for deterministic virtual WASI Preview 1 execution inside <c>bloodywasm.wasm</c>.
/// </summary>
public sealed class WasiOptions
{
    public bool Enabled { get; init; } = true;
    public IReadOnlyList<string>? Args { get; init; }
    public IDictionary<string, string>? Env { get; init; }
    public byte[]? Stdin { get; init; }
    public IReadOnlyList<string>? Preopens { get; init; }
    public IReadOnlyList<WasiFile>? Files { get; init; }
    public long? ClockRealtimeNs { get; init; }
    public long? ClockMonotonicNs { get; init; }
    public long? RandomSeed { get; init; }
}

/// <summary>
/// Execution options for <see cref="BloodyWasmRuntime.Run"/>.
/// </summary>
public sealed class RunOptions
{
    /// <summary>Optional deterministic instruction fuel limit (traps with <c>out_of_fuel</c> when exceeded).</summary>
    public long? MaxSteps { get; init; }

    /// <summary>Enforce strict WebAssembly 1.0 decoding and validation rules.</summary>
    public bool StrictWasm1 { get; init; }

    /// <summary>Optional virtual WASI Preview 1 configuration.</summary>
    public WasiOptions? Wasi { get; init; }
}

/// <summary>
/// Result of decoding or validating a WebAssembly binary.
/// </summary>
public sealed class ValidationResult
{
    public bool Ok { get; init; }
    public string TrapKind { get; init; } = string.Empty;
    public string Error { get; init; } = string.Empty;
}

/// <summary>
/// Result of executing an exported WebAssembly function in <see cref="BloodyWasmRuntime"/>.
/// </summary>
public sealed class RunResult
{
    public bool Ok { get; init; }
    public IReadOnlyList<WasmVal> Results { get; init; } = Array.Empty<WasmVal>();
    public string TrapKind { get; init; } = string.Empty;
    public string Error { get; init; } = string.Empty;
    public long Steps { get; init; }
    public bool WasiExited { get; init; }
    public int ExitCode { get; init; }
    public byte[] Stdout { get; init; } = Array.Empty<byte>();
    public string StdoutText { get; init; } = string.Empty;
    public byte[] Stderr { get; init; } = Array.Empty<byte>();
    public string StderrText { get; init; } = string.Empty;
}

/// <summary>
/// Deterministic, fuel-metered WebAssembly 1.0 + WASI Preview 1 runtime backed by zero-import <c>bloodywasm.wasm</c>.
/// </summary>
public sealed class BloodyWasmRuntime : IDisposable
{
    private const int DefaultOutCap = 64 * 1024;
    private static readonly UTF8Encoding Utf8 = new(encoderShouldEmitUTF8Identifier: false, throwOnInvalidBytes: false);

    private static readonly Engine SharedEngine = new();
    private static readonly Lazy<Wasmtime.Module> EmbeddedModule = new(() =>
    {
        var bytes = LoadEmbeddedWasmBytes();
        return CompileVerifiedModule(SharedEngine, bytes);
    });

    private readonly Engine? _ownedEngine;
    private readonly Wasmtime.Module? _ownedModule;
    private readonly Store _store;
    private readonly Memory _memory;
    private readonly Func<int, int, int> _bloodAlloc;
    private readonly Action<int, int> _bloodFree;
    private readonly Func<int, int, int, int, long> _runJson;
    private readonly Func<int>? _abiVersion;
    private bool _disposed;

    /// <summary>
    /// Instantiates a new <see cref="BloodyWasmRuntime"/> from the embedded zero-import <c>bloodywasm.wasm</c>
    /// (or custom <paramref name="wasmBytes"/> if provided).
    /// </summary>
    public BloodyWasmRuntime(byte[]? wasmBytes = null)
    {
        Engine engine;
        Wasmtime.Module module;
        if (wasmBytes is not null)
        {
            _ownedEngine = new Engine();
            _ownedModule = CompileVerifiedModule(_ownedEngine, wasmBytes);
            engine = _ownedEngine;
            module = _ownedModule;
        }
        else
        {
            engine = SharedEngine;
            module = EmbeddedModule.Value;
        }

        _store = new Store(engine);
        using var linker = new Linker(engine);
        var instance = linker.Instantiate(_store, module);

        _memory = instance.GetMemory("memory")
            ?? throw new InvalidOperationException("bloodywasm.wasm missing exported 'memory'.");

        instance.GetAction("__wasm_call_ctors")?.Invoke();

        _bloodAlloc = instance.GetFunction<int, int, int>("blood_alloc")
            ?? throw new InvalidOperationException("bloodywasm.wasm missing export 'blood_alloc'.");
        _bloodFree = instance.GetAction<int, int>("blood_free")
            ?? throw new InvalidOperationException("bloodywasm.wasm missing export 'blood_free'.");
        _runJson = instance.GetFunction<int, int, int, int, long>("bloodywasm_run_json")
            ?? throw new InvalidOperationException("bloodywasm.wasm missing export 'bloodywasm_run_json'.");
        _abiVersion = instance.GetFunction<int>("bloodywasm_abi_version");
    }

    /// <summary>
    /// ABI version reported by <c>bloodywasm_abi_version()</c>.
    /// </summary>
    public uint AbiVersion
    {
        get
        {
            ThrowIfDisposed();
            return _abiVersion is not null ? unchecked((uint)_abiVersion()) : 1u;
        }
    }

    /// <summary>
    /// Checks whether <paramref name="moduleBytes"/> decodes as a valid WebAssembly binary.
    /// </summary>
    public ValidationResult Decode(byte[] moduleBytes, bool strictWasm1 = false)
    {
        ArgumentNullException.ThrowIfNull(moduleBytes);
        var req = SerializeSimpleRequest(moduleBytes, "decode", strictWasm1);
        using var doc = RawRunJson(req);
        return ParseValidationResult(doc.RootElement);
    }

    /// <summary>
    /// Performs full binary decoding and static type/stack validation on <paramref name="moduleBytes"/>.
    /// </summary>
    public ValidationResult Validate(byte[] moduleBytes, bool strictWasm1 = false)
    {
        ArgumentNullException.ThrowIfNull(moduleBytes);
        var req = SerializeSimpleRequest(moduleBytes, "validate", strictWasm1);
        using var doc = RawRunJson(req);
        return ParseValidationResult(doc.RootElement);
    }

    /// <summary>
    /// Decodes, validates, instantiates, and invokes an exported function on <paramref name="moduleBytes"/>.
    /// </summary>
    public RunResult Run(
        byte[] moduleBytes,
        string exportName,
        IEnumerable<WasmVal>? args = null,
        RunOptions? options = null)
    {
        ArgumentNullException.ThrowIfNull(moduleBytes);
        if (string.IsNullOrEmpty(exportName))
            throw new ArgumentException("Export name must not be empty.", nameof(exportName));

        var req = SerializeRunRequest(moduleBytes, exportName, args, options);
        using var doc = RawRunJson(req);
        return ParseRunResult(doc.RootElement);
    }

    /// <summary>
    /// Convenience overload executing an exported function with an optional instruction fuel limit.
    /// </summary>
    public RunResult Run(
        byte[] moduleBytes,
        string exportName,
        IEnumerable<WasmVal>? args,
        long? maxSteps)
        => Run(moduleBytes, exportName, args, maxSteps.HasValue ? new RunOptions { MaxSteps = maxSteps } : null);

    /// <summary>
    /// Sends a raw JSON request directly to <c>bloodywasm_run_json</c>.
    /// </summary>
    public JsonDocument RawRunJson(string requestJson)
    {
        ThrowIfDisposed();
        ArgumentNullException.ThrowIfNull(requestJson);

        var reqBytes = Utf8.GetBytes(requestJson);
        int inLen = reqBytes.Length;
        int inPtr = inLen > 0 ? _bloodAlloc(inLen, 16) : 0;
        if (inLen > 0 && inPtr == 0)
            throw new OutOfMemoryException($"blood_alloc({inLen}) failed for request input.");

        int outCap = DefaultOutCap;
        int outPtr = _bloodAlloc(outCap, 16);
        if (outPtr == 0)
        {
            if (inPtr != 0) _bloodFree(inPtr, inLen);
            throw new OutOfMemoryException($"blood_alloc({outCap}) failed for response buffer.");
        }

        try
        {
            if (inLen > 0)
            {
                reqBytes.AsSpan().CopyTo(_memory.GetSpan(inPtr, inLen));
            }

            long n = _runJson(inPtr, inLen, outPtr, outCap);
            if (n < 0)
            {
                int needed = checked((int)(-n));
                _bloodFree(outPtr, outCap);
                outPtr = 0;
                outCap = needed;
                outPtr = _bloodAlloc(outCap, 16);
                if (outPtr == 0)
                    throw new OutOfMemoryException($"blood_alloc({outCap}) failed for resized response buffer.");

                n = _runJson(inPtr, inLen, outPtr, outCap);
                if (n < 0)
                    throw new InvalidOperationException($"bloodywasm_run_json retry still returned {n}.");
            }

            var respBytes = _memory.GetSpan(outPtr, checked((int)n)).ToArray();
            return JsonDocument.Parse(respBytes);
        }
        finally
        {
            if (inPtr != 0) _bloodFree(inPtr, inLen);
            if (outPtr != 0) _bloodFree(outPtr, outCap);
        }
    }

    public void Dispose()
    {
        if (_disposed) return;
        _disposed = true;
        _store.Dispose();
        _ownedModule?.Dispose();
        _ownedEngine?.Dispose();
    }

    private void ThrowIfDisposed()
    {
        if (_disposed) throw new ObjectDisposedException(nameof(BloodyWasmRuntime));
    }

    private static byte[] LoadEmbeddedWasmBytes()
    {
        var assembly = typeof(BloodyWasmRuntime).Assembly;
        using var stream = assembly.GetManifestResourceStream("BloodyWasm.bloodywasm.wasm")
            ?? throw new InvalidOperationException(
                "Embedded resource 'BloodyWasm.bloodywasm.wasm' was not found. Build web/bloodywasm.wasm before compiling BloodyWasm.");
        using var ms = new MemoryStream();
        stream.CopyTo(ms);
        return ms.ToArray();
    }

    private static Wasmtime.Module CompileVerifiedModule(Engine engine, byte[] wasmBytes)
    {
        var module = Wasmtime.Module.FromBytes(engine, "bloodywasm.wasm", wasmBytes);
        if (module.Imports.Count != 0)
        {
            module.Dispose();
            throw new InvalidOperationException(
                $"bloodywasm.wasm security invariant violated: expected 0 imports, got {module.Imports.Count}.");
        }
        return module;
    }

    private static string SerializeSimpleRequest(byte[] moduleBytes, string mode, bool strictWasm1)
    {
        using var ms = new MemoryStream();
        using (var w = new Utf8JsonWriter(ms))
        {
            w.WriteStartObject();
            w.WriteString("wasm_hex", Convert.ToHexString(moduleBytes).ToLowerInvariant());
            w.WriteString("mode", mode);
            w.WriteBoolean("strict_wasm1", strictWasm1);
            w.WriteEndObject();
        }
        return Utf8.GetString(ms.ToArray());
    }

    private static string SerializeRunRequest(
        byte[] moduleBytes,
        string exportName,
        IEnumerable<WasmVal>? args,
        RunOptions? options)
    {
        using var ms = new MemoryStream();
        using (var w = new Utf8JsonWriter(ms))
        {
            w.WriteStartObject();
            w.WriteString("wasm_hex", Convert.ToHexString(moduleBytes).ToLowerInvariant());
            w.WriteString("mode", "run");
            w.WriteBoolean("strict_wasm1", options?.StrictWasm1 ?? false);
            w.WriteString("export", exportName);

            w.WritePropertyName("args");
            w.WriteStartArray();
            if (args is not null)
            {
                foreach (var arg in args)
                {
                    w.WriteStartObject();
                    w.WriteString("kind", arg.Kind);
                    w.WriteString("value", arg.RawValue);
                    w.WriteEndObject();
                }
            }
            w.WriteEndArray();

            if (options?.MaxSteps is long maxSteps)
            {
                w.WriteNumber("max_steps", maxSteps);
            }

            if (options?.Wasi is WasiOptions wasi)
            {
                w.WritePropertyName("wasi");
                w.WriteStartObject();
                w.WriteBoolean("enabled", wasi.Enabled);
                if (wasi.Args is not null)
                {
                    w.WritePropertyName("args");
                    w.WriteStartArray();
                    foreach (var a in wasi.Args) w.WriteStringValue(a);
                    w.WriteEndArray();
                }
                if (wasi.Env is not null)
                {
                    w.WritePropertyName("env");
                    w.WriteStartArray();
                    foreach (var kv in wasi.Env) w.WriteStringValue($"{kv.Key}={kv.Value}");
                    w.WriteEndArray();
                }
                if (wasi.Stdin is not null)
                {
                    w.WriteString("stdin_hex", Convert.ToHexString(wasi.Stdin).ToLowerInvariant());
                }
                if (wasi.Preopens is not null)
                {
                    w.WritePropertyName("preopens");
                    w.WriteStartArray();
                    foreach (var p in wasi.Preopens) w.WriteStringValue(p);
                    w.WriteEndArray();
                }
                if (wasi.Files is not null)
                {
                    w.WritePropertyName("files");
                    w.WriteStartArray();
                    foreach (var f in wasi.Files)
                    {
                        w.WriteStartObject();
                        w.WriteString("path", f.Path);
                        w.WriteString("data_hex", Convert.ToHexString(f.Data).ToLowerInvariant());
                        w.WriteBoolean("writable", f.Writable);
                        w.WriteEndObject();
                    }
                    w.WriteEndArray();
                }
                if (wasi.ClockRealtimeNs is long rt) w.WriteNumber("clock_realtime_ns", rt);
                if (wasi.ClockMonotonicNs is long mono) w.WriteNumber("clock_monotonic_ns", mono);
                if (wasi.RandomSeed is long seed) w.WriteNumber("random_seed", seed);
                w.WriteEndObject();
            }

            w.WriteEndObject();
        }
        return Utf8.GetString(ms.ToArray());
    }

    private static ValidationResult ParseValidationResult(JsonElement root) => new()
    {
        Ok = root.TryGetProperty("ok", out var ok) && ok.GetBoolean(),
        TrapKind = root.TryGetProperty("trap_kind", out var tk) ? tk.GetString() ?? string.Empty : string.Empty,
        Error = root.TryGetProperty("error", out var err) ? err.GetString() ?? string.Empty : string.Empty,
    };

    private static RunResult ParseRunResult(JsonElement root)
    {
        var results = new List<WasmVal>();
        if (root.TryGetProperty("results", out var resArr) && resArr.ValueKind == JsonValueKind.Array)
        {
            foreach (var item in resArr.EnumerateArray())
            {
                var kind = item.TryGetProperty("kind", out var k) ? k.GetString() ?? string.Empty : string.Empty;
                var val = item.TryGetProperty("value", out var v) ? v.GetString() ?? string.Empty : string.Empty;
                results.Add(new WasmVal(kind, val));
            }
        }

        byte[] stdout = Array.Empty<byte>();
        string stdoutText = string.Empty;
        if (root.TryGetProperty("stdout_hex", out var outHexEl) && outHexEl.ValueKind == JsonValueKind.String)
        {
            var hex = outHexEl.GetString() ?? string.Empty;
            if (hex.Length > 0)
            {
                stdout = Convert.FromHexString(hex);
                stdoutText = Utf8.GetString(stdout);
            }
        }
        else if (root.TryGetProperty("stdout", out var outStrEl) && outStrEl.ValueKind == JsonValueKind.String)
        {
            stdoutText = outStrEl.GetString() ?? string.Empty;
            stdout = Utf8.GetBytes(stdoutText);
        }

        byte[] stderr = Array.Empty<byte>();
        string stderrText = string.Empty;
        if (root.TryGetProperty("stderr_hex", out var errHexEl) && errHexEl.ValueKind == JsonValueKind.String)
        {
            var hex = errHexEl.GetString() ?? string.Empty;
            if (hex.Length > 0)
            {
                stderr = Convert.FromHexString(hex);
                stderrText = Utf8.GetString(stderr);
            }
        }
        else if (root.TryGetProperty("stderr", out var errStrEl) && errStrEl.ValueKind == JsonValueKind.String)
        {
            stderrText = errStrEl.GetString() ?? string.Empty;
            stderr = Utf8.GetBytes(stderrText);
        }

        return new RunResult
        {
            Ok = root.TryGetProperty("ok", out var ok) && ok.GetBoolean(),
            Results = results,
            TrapKind = root.TryGetProperty("trap_kind", out var tk) ? tk.GetString() ?? string.Empty : string.Empty,
            Error = root.TryGetProperty("error", out var err) ? err.GetString() ?? string.Empty : string.Empty,
            Steps = root.TryGetProperty("steps", out var st) && st.TryGetInt64(out var s) ? s : 0,
            WasiExited = root.TryGetProperty("wasi_exited", out var we) && we.GetBoolean(),
            ExitCode = root.TryGetProperty("exit_code", out var ec) && ec.TryGetInt32(out var code) ? code : 0,
            Stdout = stdout,
            StdoutText = stdoutText,
            Stderr = stderr,
            StderrText = stderrText,
        };
    }
}
