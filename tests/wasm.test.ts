import { test } from "node:test";
import assert from "node:assert/strict";
import {
  WasmError, parseModule, validateModule, summarize, disassemble, formatFuncType,
} from "../src/wasm.js";
import { buildDemoModule, uleb, sleb, wasmName, vec, section, moduleBytes } from "../src/builder.js";

const demo = () => parseModule(buildDemoModule());

test("parses the demo module end to end", () => {
  const mod = demo();
  assert.equal(mod.version, 1);
  assert.equal(mod.moduleName, "wasmlens-demo");
  assert.deepEqual(mod.types.map(formatFuncType), ["(i32, i32) -> (i32)", "(i32) -> (i32)"]);
  assert.deepEqual(mod.functionTypeIndices, [0, 1]);
  assert.equal(mod.memories.length, 1);
  assert.equal(mod.memories[0]!.min, 1n);
  assert.equal(mod.memories[0]!.max, null);
  assert.equal(mod.globals[0]!.type.mutable, true);
  assert.deepEqual(
    mod.exports.map((e) => `${e.name}:${e.kind}:${e.index}`),
    ["memory:memory:0", "counter:global:0", "add:function:0", "fib:function:1"],
  );
  assert.equal(new TextDecoder().decode(mod.data[0]!.bytes), "hello wasmlens");
  assert.equal(mod.functionNames.get(0), "add");
  assert.equal(mod.functionNames.get(1), "fib");
  assert.deepEqual(validateModule(mod), []);
});

test("demo module actually runs in the WebAssembly engine", async () => {
  const bytes = buildDemoModule();
  assert.equal(WebAssembly.validate(bytes as BufferSource), true);
  const source = await WebAssembly.instantiate(bytes as BufferSource, {});
  const instance = (source as WebAssembly.WebAssemblyInstantiatedSource).instance;
  const add = instance.exports.add as (a: number, b: number) => number;
  const fib = instance.exports.fib as (n: number) => number;
  assert.equal(add(20, 22), 42);
  assert.equal(add(-5, 5), 0);
  assert.equal(fib(0), 0);
  assert.equal(fib(1), 1);
  assert.equal(fib(10), 55);
  const memory = instance.exports.memory as WebAssembly.Memory;
  const text = new TextDecoder().decode(new Uint8Array(memory.buffer, 0, 14));
  assert.equal(text, "hello wasmlens");
});

test("code bodies decode instructions, histogram and call targets", () => {
  const mod = demo();
  const fib = mod.code[1]!;
  assert.deepEqual(fib.callTargets, [1, 1]);
  assert.equal(fib.opcodeHistogram["call"], 2);
  assert.equal(fib.opcodeHistogram["if"], 1);
  const names = fib.instructions.map((i) => i.name);
  assert.equal(names[names.length - 1], "end");
  const dis = disassemble(mod, 1).join("\n");
  assert.match(dis, /func 1 \$fib \(i32\) -> \(i32\)/);
  assert.match(dis, /call 1 \$fib/);
  assert.match(dis, /i32\.lt_s/);
});

test("summarize reports counts", () => {
  const bytes = buildDemoModule();
  const s = summarize(parseModule(bytes), bytes.length);
  assert.equal(s.functions, 2);
  assert.equal(s.memories, 1);
  assert.equal(s.dataBytes, 14);
  assert.ok((s.totalInstructions as number) > 10);
});

test("rejects bad magic and bad version with offsets", () => {
  assert.throws(() => parseModule(new Uint8Array([0, 1, 2, 3, 1, 0, 0, 0])), WasmError);
  const badVersion = moduleBytes([]);
  badVersion[4] = 2;
  assert.throws(() => parseModule(badVersion), /unsupported wasm version 2/);
  assert.throws(() => parseModule(new Uint8Array([0, 0x61])), /too short/);
});

test("empty module parses but warns it exports nothing", () => {
  const mod = parseModule(moduleBytes([]));
  const issues = validateModule(mod);
  assert.equal(issues.length, 1);
  assert.equal(issues[0]!.severity, "warning");
});

test("section size overrunning the file is an error", () => {
  const bytes = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 50, 0x60]);
  assert.throws(() => parseModule(bytes), /overruns file/);
});

test("trailing bytes inside a section are an error", () => {
  const types = section(1, [...vec([[0x60, 0, 0]]), 0x00]);
  assert.throws(() => parseModule(moduleBytes([types])), /trailing byte/);
});

test("imports of every kind decode with their types", () => {
  const mod = parseModule(moduleBytes([
    section(1, vec([[0x60, 1, 0x7f, 0]])),
    section(2, vec([
      [...wasmName("env"), ...wasmName("log"), 0x00, 0],
      [...wasmName("env"), ...wasmName("table"), 0x01, 0x70, 0x01, 10, 100],
      [...wasmName("env"), ...wasmName("mem"), 0x02, 0x01, 1, 4],
      [...wasmName("env"), ...wasmName("flag"), 0x03, 0x7f, 0x00],
    ])),
    section(7, vec([[...wasmName("log"), 0x00, 0]])),
  ]));
  assert.deepEqual(mod.imports.map((i) => i.kind), ["function", "table", "memory", "global"]);
  assert.equal(mod.imports[1]!.table!.elementType, "funcref");
  assert.equal(mod.imports[1]!.table!.limits.max, 100n);
  assert.equal(mod.imports[2]!.memory!.max, 4n);
  assert.equal(mod.imports[3]!.global!.mutable, false);
  assert.deepEqual(validateModule(mod), []);
});

test("validation catches count, index and order problems", () => {
  const outOfOrder = parseModule(moduleBytes([
    section(3, vec([[0]])), // function before type
    section(1, vec([[0x60, 0, 0]])),
  ]));
  const messages = validateModule(outOfOrder).map((i) => i.message).join("\n");
  assert.match(messages, /out of order/);
  assert.match(messages, /code section has 0/);

  const badExport = parseModule(moduleBytes([
    section(1, vec([[0x60, 0, 0]])),
    section(7, vec([[...wasmName("ghost"), 0x00, 3]])),
  ]));
  assert.match(validateModule(badExport)[0]!.message, /export "ghost" references missing function 3/);

  const dupExport = parseModule(moduleBytes([
    section(5, vec([[0x00, 1]])),
    section(7, vec([
      [...wasmName("m"), 0x02, 0],
      [...wasmName("m"), 0x02, 0],
    ])),
  ]));
  assert.match(validateModule(dupExport).map((i) => i.message).join("\n"), /duplicate export name "m"/);
});

test("validation catches bad limits and datacount mismatch", () => {
  const badLimits = parseModule(moduleBytes([
    section(5, vec([[0x01, 4, 2]])), // min 4 > max 2
    section(12, uleb(2)),
    section(11, vec([[0x01, 1, 0xaa]])), // one passive segment
    section(7, vec([[...wasmName("m"), 0x02, 0]])),
  ]));
  const messages = validateModule(badLimits).map((i) => i.message).join("\n");
  assert.match(messages, /min 4 greater than max 2/);
  assert.match(messages, /datacount section says 2 but data section has 1/);
});

test("call to a missing function is reported", () => {
  const body = [0x00, 0x10, 0x09, 0x0b]; // call 9; end
  const mod = parseModule(moduleBytes([
    section(1, vec([[0x60, 0, 0]])),
    section(3, vec([[0]])),
    section(7, vec([[...wasmName("f"), 0x00, 0]])),
    section(10, vec([[...uleb(body.length), ...body]])),
  ]));
  assert.match(validateModule(mod).map((i) => i.message).join("\n"), /calls missing function 9/);
});

test("start function must exist and take no params", () => {
  const mod = parseModule(moduleBytes([
    section(1, vec([[0x60, 1, 0x7f, 0]])),
    section(3, vec([[0]])),
    section(8, uleb(0)),
    section(10, vec([[2, 0x00, 0x0b]])),
    section(7, vec([[...wasmName("f"), 0x00, 0]])),
  ]));
  // export section after code is also out of order; both should surface
  const messages = validateModule(mod).map((i) => i.message).join("\n");
  assert.match(messages, /start function must have type/);
});

test("LEB128 edge cases: padded, overflow, signed extremes", () => {
  // i32.const -1 padded to 5 bytes, i64.const with a large value
  const body = [
    0x00,
    0x41, 0xff, 0xff, 0xff, 0xff, 0x7f, 0x1a, // i32.const -1 (padded); drop
    0x42, ...sleb(1234567890123456789n), 0x1a, // i64.const big; drop
    0x43, 0x00, 0x00, 0x40, 0x3f, 0x1a, // f32.const 0.75; drop
    0x0b,
  ];
  const mod = parseModule(moduleBytes([
    section(1, vec([[0x60, 0, 0]])),
    section(3, vec([[0]])),
    section(7, vec([[...wasmName("f"), 0x00, 0]])),
    section(10, vec([[...uleb(body.length), ...body]])),
  ]));
  const texts = mod.code[0]!.instructions.map((i) => i.text);
  assert.ok(texts.includes("i32.const -1"));
  assert.ok(texts.includes("i64.const 1234567890123456789"));
  assert.ok(texts.includes("f32.const 0.75"));

  // unsigned LEB128 that overflows 32 bits in a section size
  const overflow = new Uint8Array([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 0xff, 0xff, 0xff, 0xff, 0x7f]);
  assert.throws(() => parseModule(overflow), /overflows 32 bits/);
});

test("memory ops, br_table, select-with-type and ref ops decode", () => {
  const body = [
    0x01, 0x02, 0x7f, // locals: 2 x i32
    0x41, 0x00, 0x28, 0x02, 0x10, 0x21, 0x00, // i32.const 0; i32.load align=4 offset=16; local.set 0
    0x20, 0x00, 0x41, 0x01, 0x20, 0x00, 0x1c, 0x01, 0x7f, 0x1a, // select (result i32); drop
    0x02, 0x40, 0x20, 0x00, 0x0e, 0x02, 0x00, 0x00, 0x00, 0x0b, // block; br_table 0 0 0; end
    0xd0, 0x70, 0xd1, 0x1a, // ref.null func; ref.is_null; drop
    0x3f, 0x00, 0x1a, // memory.size; drop
    0x0b,
  ];
  const mod = parseModule(moduleBytes([
    section(1, vec([[0x60, 0, 0]])),
    section(3, vec([[0]])),
    section(5, vec([[0x00, 1]])),
    section(7, vec([[...wasmName("f"), 0x00, 0]])),
    section(10, vec([[...uleb(body.length), ...body]])),
  ]));
  assert.deepEqual(mod.code[0]!.locals, ["i32", "i32"]);
  const texts = mod.code[0]!.instructions.map((i) => i.text);
  assert.ok(texts.includes("i32.load offset=16 align=4"));
  assert.ok(texts.includes("select (result i32)"));
  assert.ok(texts.includes("br_table 0 0 0"));
  assert.ok(texts.includes("ref.null funcref"));
  assert.deepEqual(validateModule(mod), []);
});

test("element and passive data segments decode", () => {
  const mod = parseModule(moduleBytes([
    section(1, vec([[0x60, 0, 0]])),
    section(3, vec([[0]])),
    section(4, vec([[0x70, 0x00, 8]])), // table funcref min 8
    section(5, vec([[0x00, 1]])),
    section(7, vec([[...wasmName("f"), 0x00, 0]])),
    section(9, vec([[0x00, 0x41, 0x00, 0x0b, 0x01, 0x00]])), // active, offset 0, [func 0]
    section(10, vec([[2, 0x00, 0x0b]])),
    section(11, vec([[0x01, 3, 1, 2, 3]])), // passive data
  ]));
  assert.deepEqual(mod.elements[0]!.functionIndices, [0]);
  assert.equal(mod.data[0]!.kind, 1);
  assert.deepEqual([...mod.data[0]!.bytes], [1, 2, 3]);
  assert.deepEqual(validateModule(mod), []);
});

test("unbalanced blocks and unknown opcodes are parse errors", () => {
  const unbalanced = [0x00, 0x02, 0x40, 0x0b, 0x0b, 0x01]; // extra nop after end
  assert.throws(() => parseModule(moduleBytes([
    section(1, vec([[0x60, 0, 0]])),
    section(3, vec([[0]])),
    section(10, vec([[...uleb(unbalanced.length), ...unbalanced]])),
  ])), /after function-closing end/);

  const unknown = [0x00, 0x06, 0x0b]; // 0x06 is not an opcode
  assert.throws(() => parseModule(moduleBytes([
    section(1, vec([[0x60, 0, 0]])),
    section(3, vec([[0]])),
    section(10, vec([[...uleb(unknown.length), ...unknown]])),
  ])), /unknown opcode 0x06/);
});

test("builder LEB128 round-trips through the parser's constants", () => {
  for (const v of [0, 1, 63, 64, -1, -64, -65, 8192, -8192, 2 ** 30, -(2 ** 30)]) {
    const body = [0x00, 0x41, ...sleb(v), 0x1a, 0x0b];
    const mod = parseModule(moduleBytes([
      section(1, vec([[0x60, 0, 0]])),
      section(3, vec([[0]])),
      section(10, vec([[...uleb(body.length), ...body]])),
    ]));
    assert.equal(mod.code[0]!.instructions[0]!.text, `i32.const ${v}`);
  }
});
