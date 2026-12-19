# WasmLens — WebAssembly Module Inspector

A zero-dependency TypeScript CLI and library for inspecting `.wasm` binaries:
strict section parsing, import/export tables, instruction-level disassembly
with byte offsets, and structural validation with CI-friendly exit codes.
No `wasm-objdump` install required — if Node runs, WasmLens runs.

## Why

When a build emits a `.wasm` file, the questions are always the same: what
does it import, what does it export, how big is the code section, why won't
it instantiate? The usual answers need the WABT toolchain installed. WasmLens
answers them from a single dependency-free package, and its parser is strict
enough to point at the exact byte where a malformed module goes wrong.

## Usage

```bash
npm install
npm run build

node dist/src/cli.js demo                 # build + inspect the built-in demo module
node dist/src/cli.js demo out.wasm        # also write it to disk
node dist/src/cli.js info     app.wasm    # summary: types, imports, exports, sizes
node dist/src/cli.js sections app.wasm    # section table with offsets
node dist/src/cli.js imports  app.wasm
node dist/src/cli.js exports  app.wasm
node dist/src/cli.js disasm   app.wasm    # every defined function, indented
node dist/src/cli.js disasm   app.wasm 3  # just defined function 3
node dist/src/cli.js check    app.wasm    # structural validation; exit 1 on errors
```

Every read command accepts `--json` for machine-readable output.

Example — `wasmlens demo`:

```
module $wasmlens-demo: 172 bytes, wasm version 1
types:      (i32, i32) -> (i32)  (i32) -> (i32)
imports:    (none)
functions:  2 (2 defined)
tables:     0  memories: 1  globals: 1
exports:    memory (memory 0), counter (global 0), add (function 0), fib (function 1)
data:       1 segment(s), 14 bytes
code:       21 instructions across 2 bodies

func 1 $fib (i32) -> (i32)
  local.get 0  ;; @…
  i32.const 2
  i32.lt_s
  if (result i32)
    local.get 0
  else
    …
    call 1 $fib
```

The demo module is assembled byte by byte by the included encoder
(`src/builder.ts`) — and it is a real module: the test suite instantiates it
in Node's WebAssembly engine, calls `add(20, 22) === 42`, `fib(10) === 55`,
and reads the greeting out of its exported memory.

## What it parses

- Header, all 14 section kinds, canonical section ordering (including the
  `datacount` section's slot between `element` and `code`), custom sections,
  and the `name` section (module + function names feed the disassembly).
- Function types, imports of every kind (function/table/memory/global/tag),
  tables, memories (incl. shared and memory64 limits), globals with their
  initializer expressions, exports, the start function, element segments
  (kinds 0–7), data segments (active/passive/multi-memory), and code bodies
  with expanded locals.
- Instructions: control flow (`block`/`loop`/`if`/`br_table`), calls,
  locals/globals, table ops, all load/store forms with `offset=`/`align=`
  (incl. the multi-memory memarg flag), numeric ops, `ref.*`, the `0xfc`
  misc prefix (saturating truncation, `memory.init/copy/fill`, table ops),
  and `0xfd` SIMD immediate shapes (lane ops, `v128.const`, shuffle).
- Strict LEB128: padded encodings are accepted, overflow bits and overlong
  encodings are rejected, signed constants decode to exact `BigInt`s.

## Validation scope

`check` is a **structural** validator: section order and duplication,
function/code and datacount/data count agreement, index bounds for exports,
calls, `ref.func`, globals, element/data segment targets, start-function
existence and signature, duplicate export names, and limits sanity
(`min ≤ max`, shared memories need a maximum). It deliberately does not
re-implement the spec's full type-checking algorithm — `WebAssembly.validate()`
already does that, and the tests cross-check the demo module against it.

## Design decisions

1. **Errors carry byte offsets.** Every `WasmError` names the offset where
   parsing failed, so a corrupt module points at its own problem instead of
   failing with a generic "invalid".
2. **Parse strict, validate separately.** Malformed bytes throw during
   parsing; well-formed-but-wrong modules (bad counts, dangling indices)
   parse fine and are reported as a list by `validateModule`, so `info`
   still works on a module that `check` rejects.
3. **An encoder ships with the decoder.** `src/builder.ts` assembles modules
   from sections, which powers the demo and lets tests craft precisely
   malformed inputs (out-of-order sections, dangling exports) instead of
   committing binary fixtures.
4. **BigInt where the format is 64-bit.** Memory/table limits and `i64`
   constants never pass through lossy `number` conversion.

## Library use

```ts
import { parseModule, validateModule, disassemble } from "typescript-wasmlens";

const mod = parseModule(new Uint8Array(await readFile("app.wasm")));
const issues = validateModule(mod);
console.log(disassemble(mod, 0).join("\n"));
```

## Tests

```bash
npm test   # tsc build + node:test
```

18 tests covering the demo module end to end (including live instantiation),
every import kind, element/data segment forms, LEB128 padding/overflow/signed
extremes, memarg/select/`br_table`/`ref` decoding, and each validation rule.

## Tech stack

TypeScript (strict, NodeNext ESM), Node ≥ 22.6, zero runtime dependencies.
Dev dependencies: `typescript`, `@types/node`.

## License

MIT
