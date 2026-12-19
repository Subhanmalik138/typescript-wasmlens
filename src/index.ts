export {
  WasmError, parseModule, validateModule, summarize, disassemble,
  formatFuncType, functionTypeIndex,
  type WasmModule, type FuncType, type Import, type Export, type Global,
  type ElementSegment, type DataSegment, type CodeBody, type SectionInfo,
  type Instruction, type Issue, type Limits, type TableType, type ValType,
} from "./wasm.js";
export { buildDemoModule, uleb, sleb, wasmName, vec, section, moduleBytes } from "./builder.js";
