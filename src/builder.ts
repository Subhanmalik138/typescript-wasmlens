// Minimal WebAssembly binary encoder: enough to assemble modules by hand
// for the demo and for tests that need deliberately malformed inputs.

export function uleb(value: number | bigint): number[] {
  let v = BigInt(value);
  if (v < 0n) throw new Error("uleb of negative value");
  const out: number[] = [];
  do {
    let b = Number(v & 0x7fn);
    v >>= 7n;
    if (v !== 0n) b |= 0x80;
    out.push(b);
  } while (v !== 0n);
  return out;
}

export function sleb(value: number | bigint): number[] {
  let v = BigInt(value);
  const out: number[] = [];
  for (;;) {
    let b = Number(v & 0x7fn);
    v >>= 7n; // arithmetic shift keeps the sign
    const signBit = (b & 0x40) !== 0;
    if ((v === 0n && !signBit) || (v === -1n && signBit)) {
      out.push(b);
      return out;
    }
    b |= 0x80;
    out.push(b);
  }
}

export function wasmName(text: string): number[] {
  const encoded = [...new TextEncoder().encode(text)];
  return [...uleb(encoded.length), ...encoded];
}

export function vec(items: number[][]): number[] {
  return [...uleb(items.length), ...items.flat()];
}

export function section(id: number, payload: number[]): number[] {
  return [id, ...uleb(payload.length), ...payload];
}

export function moduleBytes(sections: number[][]): Uint8Array {
  return new Uint8Array([0x00, 0x61, 0x73, 0x6d, 0x01, 0x00, 0x00, 0x00, ...sections.flat()]);
}

const I32 = 0x7f;

/**
 * Demo module, assembled byte by byte:
 *   type 0: (i32, i32) -> i32      type 1: (i32) -> i32
 *   memory "memory": 1 page, data "hello wasmlens" at offset 0
 *   global "counter": mutable i32 = 0
 *   func add(a, b) exported, func fib(n) exported (recursive)
 * It instantiates and runs under any WebAssembly engine.
 */
export function buildDemoModule(): Uint8Array {
  const types = section(1, vec([
    [0x60, 2, I32, I32, 1, I32],
    [0x60, 1, I32, 1, I32],
  ]));
  const functions = section(3, vec([[0], [1]]));
  const memory = section(5, vec([[0x00, 1]])); // limits: min 1 page, no max
  const globals = section(6, vec([
    [I32, 0x01, 0x41, 0x00, 0x0b], // mutable i32, init i32.const 0
  ]));
  const exportsSection = section(7, vec([
    [...wasmName("memory"), 0x02, 0],
    [...wasmName("counter"), 0x03, 0],
    [...wasmName("add"), 0x00, 0],
    [...wasmName("fib"), 0x00, 1],
  ]));
  const addBody = [
    0x00, // no locals
    0x20, 0x00, // local.get 0
    0x20, 0x01, // local.get 1
    0x6a, // i32.add
    0x0b, // end
  ];
  // fib(n) = n < 2 ? n : fib(n-1) + fib(n-2)
  const fibBody = [
    0x00,
    0x20, 0x00, 0x41, 0x02, 0x48, // local.get 0; i32.const 2; i32.lt_s
    0x04, I32, // if (result i32)
    0x20, 0x00, //   local.get 0
    0x05, // else
    0x20, 0x00, 0x41, 0x01, 0x6b, 0x10, 0x01, // fib(n-1)
    0x20, 0x00, 0x41, 0x02, 0x6b, 0x10, 0x01, // fib(n-2)
    0x6a, // i32.add
    0x0b, // end if
    0x0b, // end func
  ];
  const code = section(10, vec([
    [...uleb(addBody.length), ...addBody],
    [...uleb(fibBody.length), ...fibBody],
  ]));
  const greeting = [...new TextEncoder().encode("hello wasmlens")];
  const data = section(11, vec([
    [0x00, 0x41, 0x00, 0x0b, ...uleb(greeting.length), ...greeting],
  ]));
  const nameSection = section(0, [
    ...wasmName("name"),
    0x00, ...uleb(wasmName("wasmlens-demo").length), ...wasmName("wasmlens-demo"),
    0x01, ...uleb(vec([[0, ...wasmName("add")], [1, ...wasmName("fib")]]).length),
    ...vec([[0, ...wasmName("add")], [1, ...wasmName("fib")]]),
  ]);
  return moduleBytes([types, functions, memory, globals, exportsSection, code, data, nameSection]);
}
