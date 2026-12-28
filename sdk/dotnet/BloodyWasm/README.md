# BloodyWasm (.NET SDK)

Pure-Blood (`caps: []`, zero `unsafe`) **WebAssembly 1.0 + WASI Preview 1** runtime with exact per-instruction fuel metering, embedded as a **zero-import WebAssembly** module via `Wasmtime`.

## Install

```sh
dotnet add package BloodyWasm
```

## Quick Start

```csharp
using BloodyWasm;

using var runtime = new BloodyWasmRuntime();

var check = runtime.Validate(guestWasmBytes, strictWasm1: true);
if (!check.Ok) throw new Exception(check.Error);

var res = runtime.Run(
    guestWasmBytes,
    "add",
    new[] { WasmVal.I32(20), WasmVal.I32(22) },
    new RunOptions { MaxSteps = 1_000_000 });

Console.WriteLine($"ok={res.Ok} value={res.Results[0].AsInt32()} steps={res.Steps}");
```
