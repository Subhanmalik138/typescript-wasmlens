// WasmLens core: a strict, zero-dependency WebAssembly binary parser,
// instruction decoder and structural validator.
//
// Scope note: this is a *structural* validator (section order, counts,
// index bounds, limits, instruction well-formedness). It deliberately does
// not re-implement the full type-checking algorithm from the spec; use
// WebAssembly.validate() for that. Everything here is byte-exact and every
// error carries the offset where parsing failed.

export class WasmError extends Error {
  readonly offset: number;
  constructor(message: string, offset: number) {
    super(`${message} (at byte offset ${offset})`);
    this.name = "WasmError";
    this.offset = offset;
  }
}

export type ValType =
  | "i32" | "i64" | "f32" | "f64" | "v128"
  | "funcref" | "externref" | "exnref" | "anyref" | "eqref" | "i31ref"
  | "arrayref" | "structref" | "nullref" | "nullfuncref" | "nullexternref"
  | "stringref" | string;

const VAL_TYPES: Record<number, string> = {
  0x7f: "i32", 0x7e: "i64", 0x7d: "f32", 0x7c: "f64", 0x7b: "v128",
  0x70: "funcref", 0x6f: "externref", 0x69: "exnref", 0x6e: "anyref",
  0x6d: "eqref", 0x6c: "i31ref", 0x6b: "arrayref", 0x6a: "structref",
  0x71: "nullref", 0x73: "nullfuncref", 0x72: "nullexternref",
  0x67: "stringref",
};

export interface FuncType { params: ValType[]; results: ValType[] }
export interface Limits { min: bigint; max: bigint | null; shared: boolean; memory64: boolean }
export interface TableType { elementType: ValType; limits: Limits }
export interface GlobalType { valType: ValType; mutable: boolean }
export type ImportKind = "function" | "table" | "memory" | "global" | "tag";
export interface Import {
  module: string; name: string; kind: ImportKind;
  typeIndex?: number; table?: TableType; memory?: Limits; global?: GlobalType;
}
export interface Export { name: string; kind: ImportKind; index: number }
export interface Global { type: GlobalType; init: Instruction[] }
export interface ElementSegment {
  kind: number; tableIndex: number; offset: Instruction[] | null;
  elementType: ValType; functionIndices: number[]; expressions: Instruction[][];
}
export interface DataSegment {
  kind: number; memoryIndex: number; offset: Instruction[] | null; bytes: Uint8Array;
}
export interface CodeBody {
  size: number; locals: ValType[]; instructions: Instruction[];
  opcodeHistogram: Record<string, number>; callTargets: number[];
}
export interface SectionInfo {
  id: number; name: string; offset: number; size: number; customName?: string;
}
export interface WasmModule {
  version: number;
  sections: SectionInfo[];
  types: FuncType[];
  imports: Import[];
  functionTypeIndices: number[];
  tables: TableType[];
  memories: Limits[];
  globals: Global[];
  exports: Export[];
  startFunctionIndex: number | null;
  elements: ElementSegment[];
  dataCount: number | null;
  code: CodeBody[];
  data: DataSegment[];
  moduleName: string | null;
  functionNames: Map<number, string>;
  customSections: { name: string; size: number }[];
}

export interface Instruction {
  offset: number;
  opcode: number;
  name: string;
  immediates: (number | bigint | string)[];
  text: string;
}

const SECTION_NAMES = [
  "custom", "type", "import", "function", "table", "memory", "global",
  "export", "start", "element", "code", "data", "datacount", "tag",
];

// Canonical order rank; datacount (12) sits between element (9) and code (10).
const SECTION_RANK: Record<number, number> = {
  1: 1, 2: 2, 3: 3, 4: 4, 5: 5, 6: 6, 7: 7, 8: 8, 9: 9, 12: 10, 10: 11, 11: 12, 13: 6.5,
};

class Reader {
  pos: number;
  constructor(readonly bytes: Uint8Array, pos = 0, readonly end = bytes.length) {
    this.pos = pos;
  }
  get remaining(): number { return this.end - this.pos; }
  byte(): number {
    if (this.pos >= this.end) throw new WasmError("unexpected end of input", this.pos);
    return this.bytes[this.pos++]!;
  }
  peek(): number {
    if (this.pos >= this.end) throw new WasmError("unexpected end of input", this.pos);
    return this.bytes[this.pos]!;
  }
  take(n: number): Uint8Array {
    if (n < 0 || this.pos + n > this.end) {
      throw new WasmError(`unexpected end of input reading ${n} bytes`, this.pos);
    }
    const out = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  /** Unsigned LEB128, at most `maxBytes` long; rejects overflow bits. */
  uleb(maxBytes = 5): bigint {
    const start = this.pos;
    let result = 0n;
    let shift = 0n;
    for (let i = 0; i < maxBytes; i++) {
      const b = this.byte();
      const low = BigInt(b & 0x7f);
      if (i === maxBytes - 1 && maxBytes === 5 && (b & 0x7f) > 0x0f) {
        throw new WasmError("unsigned LEB128 overflows 32 bits", start);
      }
      if (i === maxBytes - 1 && maxBytes === 10 && (b & 0x7f) > 0x01) {
        throw new WasmError("unsigned LEB128 overflows 64 bits", start);
      }
      result |= low << shift;
      shift += 7n;
      if ((b & 0x80) === 0) return result;
    }
    throw new WasmError(`unsigned LEB128 longer than ${maxBytes} bytes`, start);
  }
  u32(): number {
    const v = this.uleb(5);
    return Number(v);
  }
  /** Signed LEB128 decoded to BigInt, at most `maxBytes` long. */
  sleb(maxBytes = 5): bigint {
    const start = this.pos;
    let result = 0n;
    let shift = 0n;
    for (let i = 0; i < maxBytes; i++) {
      const b = this.byte();
      result |= BigInt(b & 0x7f) << shift;
      shift += 7n;
      if ((b & 0x80) === 0) {
        if (b & 0x40) result -= 1n << shift;
        const bits = BigInt(maxBytes === 5 ? 32 : 64);
        if (result < -(1n << (bits - 1n)) || result >= 1n << (bits - 1n)) {
          throw new WasmError(`signed LEB128 overflows ${bits} bits`, start);
        }
        return result;
      }
    }
    throw new WasmError(`signed LEB128 longer than ${maxBytes} bytes`, start);
  }
  name(): string {
    const len = this.u32();
    const start = this.pos;
    const raw = this.take(len);
    try {
      return new TextDecoder("utf-8", { fatal: true }).decode(raw);
    } catch {
      throw new WasmError("name is not valid UTF-8", start);
    }
  }
  vec<T>(read: () => T, what: string): T[] {
    const count = this.u32();
    if (count > this.remaining + 1 && count > 1_000_000) {
      throw new WasmError(`${what} count ${count} exceeds section size`, this.pos);
    }
    const out: T[] = [];
    for (let i = 0; i < count; i++) out.push(read());
    return out;
  }
  valType(): ValType {
    const at = this.pos;
    const b = this.byte();
    const t = VAL_TYPES[b];
    if (t === undefined) throw new WasmError(`unknown value type 0x${b.toString(16)}`, at);
    return t;
  }
  limits(): Limits {
    const at = this.pos;
    const flags = this.u32();
    if (flags > 0x05) throw new WasmError(`invalid limits flags ${flags}`, at);
    const memory64 = (flags & 0x04) !== 0;
    const read = () => (memory64 ? this.uleb(10) : BigInt(this.u32()));
    const min = read();
    const max = (flags & 0x01) !== 0 ? read() : null;
    return { min, max, shared: (flags & 0x02) !== 0, memory64 };
  }
  tableType(): TableType {
    const elementType = this.valType();
    return { elementType, limits: this.limits() };
  }
  globalType(): GlobalType {
    const valType = this.valType();
    const at = this.pos;
    const mut = this.byte();
    if (mut !== 0x00 && mut !== 0x01) throw new WasmError(`invalid mutability byte ${mut}`, at);
    return { valType, mutable: mut === 0x01 };
  }
}

// ---------------------------------------------------------------------------
// Instruction decoding
// ---------------------------------------------------------------------------

const SIMPLE_OPS: Record<number, string> = {
  0x00: "unreachable", 0x01: "nop", 0x05: "else", 0x0b: "end", 0x0f: "return",
  0x1a: "drop", 0x1b: "select", 0xd1: "ref.is_null",
  0x45: "i32.eqz", 0x46: "i32.eq", 0x47: "i32.ne", 0x48: "i32.lt_s",
  0x49: "i32.lt_u", 0x4a: "i32.gt_s", 0x4b: "i32.gt_u", 0x4c: "i32.le_s",
  0x4d: "i32.le_u", 0x4e: "i32.ge_s", 0x4f: "i32.ge_u",
  0x50: "i64.eqz", 0x51: "i64.eq", 0x52: "i64.ne", 0x53: "i64.lt_s",
  0x54: "i64.lt_u", 0x55: "i64.gt_s", 0x56: "i64.gt_u", 0x57: "i64.le_s",
  0x58: "i64.le_u", 0x59: "i64.ge_s", 0x5a: "i64.ge_u",
  0x5b: "f32.eq", 0x5c: "f32.ne", 0x5d: "f32.lt", 0x5e: "f32.gt",
  0x5f: "f32.le", 0x60: "f32.ge",
  0x61: "f64.eq", 0x62: "f64.ne", 0x63: "f64.lt", 0x64: "f64.gt",
  0x65: "f64.le", 0x66: "f64.ge",
  0x67: "i32.clz", 0x68: "i32.ctz", 0x69: "i32.popcnt", 0x6a: "i32.add",
  0x6b: "i32.sub", 0x6c: "i32.mul", 0x6d: "i32.div_s", 0x6e: "i32.div_u",
  0x6f: "i32.rem_s", 0x70: "i32.rem_u", 0x71: "i32.and", 0x72: "i32.or",
  0x73: "i32.xor", 0x74: "i32.shl", 0x75: "i32.shr_s", 0x76: "i32.shr_u",
  0x77: "i32.rotl", 0x78: "i32.rotr",
  0x79: "i64.clz", 0x7a: "i64.ctz", 0x7b: "i64.popcnt", 0x7c: "i64.add",
  0x7d: "i64.sub", 0x7e: "i64.mul", 0x7f: "i64.div_s", 0x80: "i64.div_u",
  0x81: "i64.rem_s", 0x82: "i64.rem_u", 0x83: "i64.and", 0x84: "i64.or",
  0x85: "i64.xor", 0x86: "i64.shl", 0x87: "i64.shr_s", 0x88: "i64.shr_u",
  0x89: "i64.rotl", 0x8a: "i64.rotr",
  0x8b: "f32.abs", 0x8c: "f32.neg", 0x8d: "f32.ceil", 0x8e: "f32.floor",
  0x8f: "f32.trunc", 0x90: "f32.nearest", 0x91: "f32.sqrt", 0x92: "f32.add",
  0x93: "f32.sub", 0x94: "f32.mul", 0x95: "f32.div", 0x96: "f32.min",
  0x97: "f32.max", 0x98: "f32.copysign",
  0x99: "f64.abs", 0x9a: "f64.neg", 0x9b: "f64.ceil", 0x9c: "f64.floor",
  0x9d: "f64.trunc", 0x9e: "f64.nearest", 0x9f: "f64.sqrt", 0xa0: "f64.add",
  0xa1: "f64.sub", 0xa2: "f64.mul", 0xa3: "f64.div", 0xa4: "f64.min",
  0xa5: "f64.max", 0xa6: "f64.copysign",
  0xa7: "i32.wrap_i64", 0xa8: "i32.trunc_f32_s", 0xa9: "i32.trunc_f32_u",
  0xaa: "i32.trunc_f64_s", 0xab: "i32.trunc_f64_u", 0xac: "i64.extend_i32_s",
  0xad: "i64.extend_i32_u", 0xae: "i64.trunc_f32_s", 0xaf: "i64.trunc_f32_u",
  0xb0: "i64.trunc_f64_s", 0xb1: "i64.trunc_f64_u", 0xb2: "f32.convert_i32_s",
  0xb3: "f32.convert_i32_u", 0xb4: "f32.convert_i64_s", 0xb5: "f32.convert_i64_u",
  0xb6: "f32.demote_f64", 0xb7: "f64.convert_i32_s", 0xb8: "f64.convert_i32_u",
  0xb9: "f64.convert_i64_s", 0xba: "f64.convert_i64_u", 0xbb: "f64.promote_f32",
  0xbc: "i32.reinterpret_f32", 0xbd: "i64.reinterpret_f64",
  0xbe: "f32.reinterpret_i32", 0xbf: "f64.reinterpret_i64",
  0xc0: "i32.extend8_s", 0xc1: "i32.extend16_s", 0xc2: "i64.extend8_s",
  0xc3: "i64.extend16_s", 0xc4: "i64.extend32_s",
};

const MEM_OPS: Record<number, string> = {
  0x28: "i32.load", 0x29: "i64.load", 0x2a: "f32.load", 0x2b: "f64.load",
  0x2c: "i32.load8_s", 0x2d: "i32.load8_u", 0x2e: "i32.load16_s",
  0x2f: "i32.load16_u", 0x30: "i64.load8_s", 0x31: "i64.load8_u",
  0x32: "i64.load16_s", 0x33: "i64.load16_u", 0x34: "i64.load32_s",
  0x35: "i64.load32_u", 0x36: "i32.store", 0x37: "i64.store",
  0x38: "f32.store", 0x39: "f64.store", 0x3a: "i32.store8",
  0x3b: "i32.store16", 0x3c: "i64.store8", 0x3d: "i64.store16",
  0x3e: "i64.store32",
};

const FC_OPS: Record<number, string> = {
  0: "i32.trunc_sat_f32_s", 1: "i32.trunc_sat_f32_u", 2: "i32.trunc_sat_f64_s",
  3: "i32.trunc_sat_f64_u", 4: "i64.trunc_sat_f32_s", 5: "i64.trunc_sat_f32_u",
  6: "i64.trunc_sat_f64_s", 7: "i64.trunc_sat_f64_u",
  8: "memory.init", 9: "data.drop", 10: "memory.copy", 11: "memory.fill",
  12: "table.init", 13: "elem.drop", 14: "table.copy", 15: "table.grow",
  16: "table.size", 17: "table.fill",
};

function blockType(r: Reader): string {
  const v = r.sleb(5);
  if (v === -64n) return "";
  if (v < 0n) {
    const t = VAL_TYPES[Number(v & 0x7fn)];
    return t !== undefined ? `(result ${t})` : `(result ?)`;
  }
  return `(type ${v})`;
}

function memArg(r: Reader): { align: number; offset: bigint; memoryIndex: number } {
  const alignFlags = r.u32();
  const memoryIndex = (alignFlags & 0x40) !== 0 ? r.u32() : 0;
  const offset = r.uleb(10);
  return { align: alignFlags & ~0x40, offset, memoryIndex };
}

export function decodeInstruction(r: Reader): Instruction {
  const offset = r.pos;
  const op = r.byte();
  const done = (name: string, immediates: (number | bigint | string)[] = [], suffix = ""): Instruction => ({
    offset, opcode: op, name, immediates,
    text: suffix ? `${name} ${suffix}` : name,
  });

  if (SIMPLE_OPS[op] !== undefined) return done(SIMPLE_OPS[op]!);
  if (op === 0x02 || op === 0x03 || op === 0x04) {
    const name = op === 0x02 ? "block" : op === 0x03 ? "loop" : "if";
    const bt = blockType(r);
    return done(name, bt ? [bt] : [], bt);
  }
  if (op === 0x0c || op === 0x0d) {
    const label = r.u32();
    return done(op === 0x0c ? "br" : "br_if", [label], String(label));
  }
  if (op === 0x0e) {
    const targets = r.vec(() => r.u32(), "br_table target");
    const dflt = r.u32();
    return done("br_table", [...targets, dflt], [...targets, dflt].join(" "));
  }
  if (op === 0x10) {
    const f = r.u32();
    return done("call", [f], String(f));
  }
  if (op === 0x11) {
    const type = r.u32();
    const table = r.u32();
    return done("call_indirect", [type, table], `(type ${type}) (table ${table})`);
  }
  if (op === 0x1c) {
    const types = r.vec(() => r.valType(), "select type");
    return done("select", types, `(result ${types.join(" ")})`);
  }
  const indexOps: Record<number, string> = {
    0x20: "local.get", 0x21: "local.set", 0x22: "local.tee",
    0x23: "global.get", 0x24: "global.set",
    0x25: "table.get", 0x26: "table.set", 0xd2: "ref.func",
  };
  if (indexOps[op] !== undefined) {
    const idx = r.u32();
    return done(indexOps[op]!, [idx], String(idx));
  }
  if (MEM_OPS[op] !== undefined) {
    const { align, offset: off, memoryIndex } = memArg(r);
    const parts = [`offset=${off}`, `align=${2 ** align}`];
    if (memoryIndex !== 0) parts.unshift(`memory=${memoryIndex}`);
    return done(MEM_OPS[op]!, [off, align], parts.join(" "));
  }
  if (op === 0x3f || op === 0x40) {
    const mem = r.u32();
    return done(op === 0x3f ? "memory.size" : "memory.grow", [mem], mem ? String(mem) : "");
  }
  if (op === 0x41) {
    const v = r.sleb(5);
    return done("i32.const", [v], String(v));
  }
  if (op === 0x42) {
    const v = r.sleb(10);
    return done("i64.const", [v], String(v));
  }
  if (op === 0x43) {
    const raw = r.take(4);
    const v = new DataView(raw.buffer, raw.byteOffset, 4).getFloat32(0, true);
    return done("f32.const", [String(v)], String(v));
  }
  if (op === 0x44) {
    const raw = r.take(8);
    const v = new DataView(raw.buffer, raw.byteOffset, 8).getFloat64(0, true);
    return done("f64.const", [String(v)], String(v));
  }
  if (op === 0xd0) {
    const heap = r.sleb(5);
    const name = heap < 0n ? (VAL_TYPES[Number(heap & 0x7fn)] ?? String(heap)) : `type ${heap}`;
    return done("ref.null", [name], name);
  }
  if (op === 0xfc) {
    const sub = r.u32();
    const name = FC_OPS[sub];
    if (name === undefined) throw new WasmError(`unknown 0xfc sub-opcode ${sub}`, offset);
    if (sub <= 7) return done(name);
    if (sub === 8) { const d = r.u32(); const m = r.u32(); return done(name, [d, m], `${d} ${m}`); }
    if (sub === 9 || sub === 13) { const d = r.u32(); return done(name, [d], String(d)); }
    if (sub === 10) { const a = r.u32(); const b = r.u32(); return done(name, [a, b], `${a} ${b}`); }
    if (sub === 11) { const m = r.u32(); return done(name, [m], m ? String(m) : ""); }
    if (sub === 12) { const e = r.u32(); const t = r.u32(); return done(name, [e, t], `${e} ${t}`); }
    if (sub === 14) { const a = r.u32(); const b = r.u32(); return done(name, [a, b], `${a} ${b}`); }
    const t = r.u32();
    return done(name, [t], t ? String(t) : "");
  }
  if (op === 0xfd) {
    // SIMD prefix: decode immediates for the common shapes; names are
    // reported numerically where a full table would bloat the tool.
    const sub = r.u32();
    if (sub <= 11) { // v128 load/store family: memarg
      const { align, offset: off } = memArg(r);
      return done(`simd.${sub}`, [off, align], `offset=${off} align=${2 ** align}`);
    }
    if (sub === 12) { const raw = r.take(16); return done("v128.const", [[...raw].join(",")], [...raw].join(" ")); }
    if (sub === 13) { const lanes = [...r.take(16)]; return done("i8x16.shuffle", lanes, lanes.join(" ")); }
    if (sub >= 84 && sub <= 91) { // v128 load/store lane: memarg + lane
      const { align, offset: off } = memArg(r);
      const lane = r.byte();
      return done(`simd.${sub}`, [off, lane], `offset=${off} lane=${lane}`);
    }
    if (sub === 92 || sub === 93) { // load32_zero / load64_zero: memarg only
      const { align, offset: off } = memArg(r);
      return done(`simd.${sub}`, [off, align], `offset=${off} align=${2 ** align}`);
    }
    if (sub >= 21 && sub <= 34) { // extract/replace lane
      const lane = r.byte();
      return done(`simd.${sub}`, [lane], `lane=${lane}`);
    }
    return done(`simd.${sub}`);
  }
  throw new WasmError(`unknown opcode 0x${op.toString(16).padStart(2, "0")}`, offset);
}

/** Decode a constant expression: instructions up to and including `end`. */
function constExpr(r: Reader): Instruction[] {
  const out: Instruction[] = [];
  for (;;) {
    const ins = decodeInstruction(r);
    out.push(ins);
    if (ins.name === "end") return out;
    if (out.length > 64) throw new WasmError("constant expression too long", ins.offset);
  }
}

// ---------------------------------------------------------------------------
// Module parsing
// ---------------------------------------------------------------------------

function parseNameSection(r: Reader, mod: WasmModule): void {
  while (r.remaining > 0) {
    const subId = r.byte();
    const size = r.u32();
    const subEnd = r.pos + size;
    if (subEnd > r.end) throw new WasmError("name subsection overruns section", r.pos);
    const sub = new Reader(r.bytes, r.pos, subEnd);
    if (subId === 0) {
      mod.moduleName = sub.name();
    } else if (subId === 1) {
      const count = sub.u32();
      for (let i = 0; i < count; i++) {
        const idx = sub.u32();
        mod.functionNames.set(idx, sub.name());
      }
    }
    r.pos = subEnd;
  }
}

export function parseModule(bytes: Uint8Array): WasmModule {
  if (bytes.length < 8) throw new WasmError("file too short for wasm header", 0);
  if (bytes[0] !== 0x00 || bytes[1] !== 0x61 || bytes[2] !== 0x73 || bytes[3] !== 0x6d) {
    throw new WasmError("bad magic number, not a WebAssembly module", 0);
  }
  const version = new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getUint32(4, true);
  if (version !== 1) throw new WasmError(`unsupported wasm version ${version}`, 4);

  const mod: WasmModule = {
    version, sections: [], types: [], imports: [], functionTypeIndices: [],
    tables: [], memories: [], globals: [], exports: [], startFunctionIndex: null,
    elements: [], dataCount: null, code: [], data: [],
    moduleName: null, functionNames: new Map(), customSections: [],
  };

  const r = new Reader(bytes, 8);
  while (r.remaining > 0) {
    const sectionOffset = r.pos;
    const id = r.byte();
    if (id > 13) throw new WasmError(`unknown section id ${id}`, sectionOffset);
    const size = r.u32();
    const sectionEnd = r.pos + size;
    if (sectionEnd > bytes.length) {
      throw new WasmError(`section ${SECTION_NAMES[id]} size ${size} overruns file`, sectionOffset);
    }
    const s = new Reader(bytes, r.pos, sectionEnd);
    const info: SectionInfo = { id, name: SECTION_NAMES[id]!, offset: sectionOffset, size };

    switch (id) {
      case 0: {
        const customName = s.name();
        info.customName = customName;
        mod.customSections.push({ name: customName, size });
        if (customName === "name") parseNameSection(s, mod);
        break;
      }
      case 1:
        mod.types = s.vec(() => {
          const at = s.pos;
          const form = s.byte();
          if (form !== 0x60) throw new WasmError(`expected func type form 0x60, got 0x${form.toString(16)}`, at);
          const params = s.vec(() => s.valType(), "param");
          const results = s.vec(() => s.valType(), "result");
          return { params, results };
        }, "type");
        break;
      case 2:
        mod.imports = s.vec(() => {
          const module = s.name();
          const name = s.name();
          const at = s.pos;
          const kindByte = s.byte();
          const base = { module, name };
          switch (kindByte) {
            case 0: return { ...base, kind: "function" as const, typeIndex: s.u32() };
            case 1: return { ...base, kind: "table" as const, table: s.tableType() };
            case 2: return { ...base, kind: "memory" as const, memory: s.limits() };
            case 3: return { ...base, kind: "global" as const, global: s.globalType() };
            case 4: {
              s.byte(); // attribute byte
              return { ...base, kind: "tag" as const, typeIndex: s.u32() };
            }
            default: throw new WasmError(`unknown import kind ${kindByte}`, at);
          }
        }, "import");
        break;
      case 3:
        mod.functionTypeIndices = s.vec(() => s.u32(), "function");
        break;
      case 4:
        mod.tables = s.vec(() => s.tableType(), "table");
        break;
      case 5:
        mod.memories = s.vec(() => s.limits(), "memory");
        break;
      case 6:
        mod.globals = s.vec(() => ({ type: s.globalType(), init: constExpr(s) }), "global");
        break;
      case 7: {
        const kinds: ImportKind[] = ["function", "table", "memory", "global", "tag"];
        mod.exports = s.vec(() => {
          const name = s.name();
          const at = s.pos;
          const kindByte = s.byte();
          const kind = kinds[kindByte];
          if (kind === undefined) throw new WasmError(`unknown export kind ${kindByte}`, at);
          return { name, kind, index: s.u32() };
        }, "export");
        break;
      }
      case 8:
        mod.startFunctionIndex = s.u32();
        break;
      case 9:
        mod.elements = s.vec(() => parseElement(s), "element segment");
        break;
      case 10:
        mod.code = s.vec(() => parseCodeBody(s), "code body");
        break;
      case 11:
        mod.data = s.vec(() => {
          const kind = s.u32();
          if (kind === 0) {
            const offset = constExpr(s);
            const bytes = s.take(s.u32());
            return { kind, memoryIndex: 0, offset, bytes: new Uint8Array(bytes) };
          }
          if (kind === 1) {
            const bytes = s.take(s.u32());
            return { kind, memoryIndex: 0, offset: null, bytes: new Uint8Array(bytes) };
          }
          if (kind === 2) {
            const memoryIndex = s.u32();
            const offset = constExpr(s);
            const bytes = s.take(s.u32());
            return { kind, memoryIndex, offset, bytes: new Uint8Array(bytes) };
          }
          throw new WasmError(`unknown data segment kind ${kind}`, s.pos);
        }, "data segment");
        break;
      case 12:
        mod.dataCount = s.u32();
        break;
      case 13:
        // Tag section: count + (attribute, typeidx) pairs; recorded only.
        s.vec(() => { s.byte(); return s.u32(); }, "tag");
        break;
    }
    if (id !== 0 && s.pos !== sectionEnd) {
      throw new WasmError(
        `section ${SECTION_NAMES[id]} has ${sectionEnd - s.pos} trailing byte(s)`, s.pos);
    }
    mod.sections.push(info);
    r.pos = sectionEnd;
  }
  return mod;
}

function parseElement(s: Reader): ElementSegment {
  const kind = s.u32();
  const empty: ElementSegment = {
    kind, tableIndex: 0, offset: null, elementType: "funcref",
    functionIndices: [], expressions: [],
  };
  switch (kind) {
    case 0:
      return { ...empty, offset: constExpr(s), functionIndices: s.vec(() => s.u32(), "element") };
    case 1: {
      const at = s.pos;
      if (s.byte() !== 0x00) throw new WasmError("expected elemkind 0x00", at);
      return { ...empty, functionIndices: s.vec(() => s.u32(), "element") };
    }
    case 2: {
      const tableIndex = s.u32();
      const offset = constExpr(s);
      const at = s.pos;
      if (s.byte() !== 0x00) throw new WasmError("expected elemkind 0x00", at);
      return { ...empty, tableIndex, offset, functionIndices: s.vec(() => s.u32(), "element") };
    }
    case 3: {
      const at = s.pos;
      if (s.byte() !== 0x00) throw new WasmError("expected elemkind 0x00", at);
      return { ...empty, functionIndices: s.vec(() => s.u32(), "element") };
    }
    case 4:
      return { ...empty, offset: constExpr(s), expressions: s.vec(() => constExpr(s), "element expr") };
    case 5:
      return { ...empty, elementType: s.valType(), expressions: s.vec(() => constExpr(s), "element expr") };
    case 6: {
      const tableIndex = s.u32();
      const offset = constExpr(s);
      const elementType = s.valType();
      return { ...empty, tableIndex, offset, elementType, expressions: s.vec(() => constExpr(s), "element expr") };
    }
    case 7:
      return { ...empty, elementType: s.valType(), expressions: s.vec(() => constExpr(s), "element expr") };
    default:
      throw new WasmError(`unknown element segment kind ${kind}`, s.pos);
  }
}

function parseCodeBody(s: Reader): CodeBody {
  const size = s.u32();
  const bodyEnd = s.pos + size;
  if (bodyEnd > s.end) throw new WasmError("code body overruns code section", s.pos);
  const body = new Reader(s.bytes, s.pos, bodyEnd);
  const locals: ValType[] = [];
  const localGroups = body.u32();
  for (let i = 0; i < localGroups; i++) {
    const count = body.u32();
    const type = body.valType();
    if (locals.length + count > 1_000_000) {
      throw new WasmError("declared locals exceed sanity limit", body.pos);
    }
    for (let j = 0; j < count; j++) locals.push(type);
  }
  const instructions: Instruction[] = [];
  const histogram: Record<string, number> = {};
  const callTargets: number[] = [];
  let depth = 0;
  while (body.remaining > 0) {
    const ins = decodeInstruction(body);
    instructions.push(ins);
    histogram[ins.name] = (histogram[ins.name] ?? 0) + 1;
    if (ins.name === "call") callTargets.push(Number(ins.immediates[0]));
    if (ins.name === "block" || ins.name === "loop" || ins.name === "if") depth++;
    if (ins.name === "end") {
      if (depth === 0) {
        if (body.remaining !== 0) {
          throw new WasmError("instructions after function-closing end", ins.offset);
        }
      } else depth--;
    }
  }
  if (instructions.length === 0 || instructions[instructions.length - 1]!.name !== "end") {
    throw new WasmError("function body does not end with end", bodyEnd);
  }
  if (depth !== 0) throw new WasmError("unbalanced blocks in function body", bodyEnd);
  s.pos = bodyEnd;
  return { size, locals, instructions, opcodeHistogram: histogram, callTargets };
}

// ---------------------------------------------------------------------------
// Structural validation
// ---------------------------------------------------------------------------

export interface Issue { severity: "error" | "warning"; message: string }

export function validateModule(mod: WasmModule): Issue[] {
  const issues: Issue[] = [];
  const err = (message: string) => issues.push({ severity: "error", message });
  const warn = (message: string) => issues.push({ severity: "warning", message });

  let lastRank = 0;
  const seen = new Set<number>();
  for (const section of mod.sections) {
    if (section.id === 0) continue;
    if (seen.has(section.id)) err(`duplicate ${section.name} section`);
    seen.add(section.id);
    const rank = SECTION_RANK[section.id] ?? 99;
    if (rank < lastRank) err(`${section.name} section is out of order`);
    lastRank = Math.max(lastRank, rank);
  }

  const imported = (kind: ImportKind) => mod.imports.filter((i) => i.kind === kind).length;
  const counts: Record<ImportKind, number> = {
    function: imported("function") + mod.functionTypeIndices.length,
    table: imported("table") + mod.tables.length,
    memory: imported("memory") + mod.memories.length,
    global: imported("global") + mod.globals.length,
    tag: imported("tag"),
  };

  for (const imp of mod.imports) {
    if ((imp.kind === "function" || imp.kind === "tag") &&
        (imp.typeIndex === undefined || imp.typeIndex >= mod.types.length)) {
      err(`import ${imp.module}.${imp.name} references missing type ${imp.typeIndex}`);
    }
  }
  mod.functionTypeIndices.forEach((typeIndex, i) => {
    if (typeIndex >= mod.types.length) err(`function ${imported("function") + i} references missing type ${typeIndex}`);
  });
  if (mod.code.length !== mod.functionTypeIndices.length) {
    err(`function section declares ${mod.functionTypeIndices.length} function(s) but code section has ${mod.code.length} bod${mod.code.length === 1 ? "y" : "ies"}`);
  }
  if (mod.dataCount !== null && mod.dataCount !== mod.data.length) {
    err(`datacount section says ${mod.dataCount} but data section has ${mod.data.length} segment(s)`);
  }
  const usesMemoryInit = mod.code.some((c) => c.instructions.some((i) => i.name === "memory.init"));
  if (usesMemoryInit && mod.dataCount === null) {
    err("memory.init used without a datacount section");
  }
  for (const exp of mod.exports) {
    if (exp.index >= counts[exp.kind]) {
      err(`export "${exp.name}" references missing ${exp.kind} ${exp.index}`);
    }
  }
  const exportNames = new Set<string>();
  for (const exp of mod.exports) {
    if (exportNames.has(exp.name)) err(`duplicate export name "${exp.name}"`);
    exportNames.add(exp.name);
  }
  if (mod.startFunctionIndex !== null) {
    if (mod.startFunctionIndex >= counts.function) {
      err(`start function ${mod.startFunctionIndex} does not exist`);
    } else {
      const typeIndex = functionTypeIndex(mod, mod.startFunctionIndex);
      const type = typeIndex !== null ? mod.types[typeIndex] : undefined;
      if (type && (type.params.length > 0 || type.results.length > 0)) {
        err("start function must have type [] -> []");
      }
    }
  }
  const checkLimits = (limits: Limits, what: string) => {
    if (limits.max !== null && limits.min > limits.max) {
      err(`${what} has min ${limits.min} greater than max ${limits.max}`);
    }
    if (limits.shared && limits.max === null) err(`${what} is shared but has no maximum`);
  };
  mod.memories.forEach((m, i) => checkLimits(m, `memory ${imported("memory") + i}`));
  mod.tables.forEach((t, i) => checkLimits(t.limits, `table ${imported("table") + i}`));
  for (const imp of mod.imports) {
    if (imp.memory) checkLimits(imp.memory, `imported memory ${imp.module}.${imp.name}`);
    if (imp.table) checkLimits(imp.table.limits, `imported table ${imp.module}.${imp.name}`);
  }
  mod.elements.forEach((el, i) => {
    if ((el.kind === 0 || el.kind === 2 || el.kind === 4 || el.kind === 6) &&
        el.tableIndex >= counts.table) {
      err(`element segment ${i} targets missing table ${el.tableIndex}`);
    }
    for (const f of el.functionIndices) {
      if (f >= counts.function) err(`element segment ${i} references missing function ${f}`);
    }
  });
  mod.data.forEach((d, i) => {
    if (d.kind !== 1 && d.memoryIndex >= counts.memory) {
      err(`data segment ${i} targets missing memory ${d.memoryIndex}`);
    }
  });
  mod.code.forEach((body, i) => {
    for (const target of body.callTargets) {
      if (target >= counts.function) {
        err(`function ${imported("function") + i} calls missing function ${target}`);
      }
    }
    for (const ins of body.instructions) {
      if (ins.name === "ref.func" && Number(ins.immediates[0]) >= counts.function) {
        err(`function ${imported("function") + i} has ref.func to missing function ${ins.immediates[0]}`);
      }
      if (ins.name === "global.get" || ins.name === "global.set") {
        if (Number(ins.immediates[0]) >= counts.global) {
          err(`function ${imported("function") + i} accesses missing global ${ins.immediates[0]}`);
        }
      }
    }
  });
  if (mod.exports.length === 0) warn("module exports nothing");
  if (mod.customSections.some((c) => c.name === "name") && mod.functionNames.size === 0) {
    warn("name section present but contains no function names");
  }
  return issues;
}

export function functionTypeIndex(mod: WasmModule, functionIndex: number): number | null {
  const importedFuncs = mod.imports.filter((i) => i.kind === "function");
  if (functionIndex < importedFuncs.length) return importedFuncs[functionIndex]!.typeIndex ?? null;
  return mod.functionTypeIndices[functionIndex - importedFuncs.length] ?? null;
}

export function formatFuncType(type: FuncType): string {
  return `(${type.params.join(", ")}) -> (${type.results.join(", ")})`;
}

export function summarize(mod: WasmModule, byteLength: number): Record<string, unknown> {
  const imported = (kind: ImportKind) => mod.imports.filter((i) => i.kind === kind).length;
  return {
    bytes: byteLength,
    version: mod.version,
    moduleName: mod.moduleName,
    sections: mod.sections.map((s) => ({
      name: s.name, offset: s.offset, size: s.size,
      ...(s.customName !== undefined ? { customName: s.customName } : {}),
    })),
    types: mod.types.map(formatFuncType),
    imports: mod.imports.map((i) => `${i.module}.${i.name} (${i.kind})`),
    functions: imported("function") + mod.functionTypeIndices.length,
    definedFunctions: mod.functionTypeIndices.length,
    tables: imported("table") + mod.tables.length,
    memories: imported("memory") + mod.memories.length,
    globals: imported("global") + mod.globals.length,
    exports: mod.exports.map((e) => ({ name: e.name, kind: e.kind, index: e.index })),
    startFunctionIndex: mod.startFunctionIndex,
    elementSegments: mod.elements.length,
    dataSegments: mod.data.length,
    dataBytes: mod.data.reduce((n, d) => n + d.bytes.length, 0),
    totalInstructions: mod.code.reduce((n, c) => n + c.instructions.length, 0),
    customSections: mod.customSections,
  };
}

/** Indented disassembly of one defined function body. */
export function disassemble(mod: WasmModule, definedIndex: number): string[] {
  const body = mod.code[definedIndex];
  if (!body) throw new WasmError(`no defined function body ${definedIndex}`, 0);
  const importedFuncs = mod.imports.filter((i) => i.kind === "function").length;
  const funcIndex = importedFuncs + definedIndex;
  const typeIndex = mod.functionTypeIndices[definedIndex];
  const type = typeIndex !== undefined ? mod.types[typeIndex] : undefined;
  const name = mod.functionNames.get(funcIndex);
  const header = `func ${funcIndex}${name ? ` $${name}` : ""}` +
    (type ? ` ${formatFuncType(type)}` : "") +
    (body.locals.length ? ` locals=[${body.locals.join(", ")}]` : "");
  const lines = [header];
  let indent = 1;
  for (const ins of body.instructions) {
    if (ins.name === "end" || ins.name === "else") indent = Math.max(0, indent - 1);
    let text = ins.text;
    if (ins.name === "call") {
      const targetName = mod.functionNames.get(Number(ins.immediates[0]));
      if (targetName) text += ` $${targetName}`;
    }
    lines.push(`${"  ".repeat(indent)}${text}  ;; @${ins.offset}`);
    if (ins.name === "block" || ins.name === "loop" || ins.name === "if" || ins.name === "else") indent++;
  }
  return lines;
}
