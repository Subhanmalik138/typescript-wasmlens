#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import {
  WasmError, parseModule, validateModule, summarize, disassemble,
  formatFuncType, functionTypeIndex, type WasmModule,
} from "./wasm.js";
import { buildDemoModule } from "./builder.js";

const USAGE = `wasmlens — WebAssembly module inspector

Usage:
  wasmlens info     <file.wasm> [--json]   module summary
  wasmlens sections <file.wasm> [--json]   section table with offsets
  wasmlens imports  <file.wasm> [--json]   imported functions/tables/memories/globals
  wasmlens exports  <file.wasm> [--json]   exported names
  wasmlens disasm   <file.wasm> [func#]    disassemble defined function(s)
  wasmlens check    <file.wasm> [--json]   structural validation (exit 1 on errors)
  wasmlens demo     [out.wasm]             build the demo module and inspect it
`;

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v), 2));
}

function load(path: string): { bytes: Uint8Array; mod: WasmModule } {
  const bytes = new Uint8Array(readFileSync(path));
  return { bytes, mod: parseModule(bytes) };
}

function printInfo(mod: WasmModule, byteLength: number): void {
  const s = summarize(mod, byteLength);
  console.log(`module${mod.moduleName ? ` $${mod.moduleName}` : ""}: ${byteLength} bytes, wasm version ${mod.version}`);
  console.log(`types:      ${mod.types.map(formatFuncType).join("  ") || "(none)"}`);
  console.log(`imports:    ${(s.imports as string[]).join(", ") || "(none)"}`);
  console.log(`functions:  ${s.functions} (${s.definedFunctions} defined)`);
  console.log(`tables:     ${s.tables}  memories: ${s.memories}  globals: ${s.globals}`);
  console.log(`exports:    ${mod.exports.map((e) => `${e.name} (${e.kind} ${e.index})`).join(", ") || "(none)"}`);
  console.log(`data:       ${s.dataSegments} segment(s), ${s.dataBytes} bytes`);
  console.log(`code:       ${s.totalInstructions} instructions across ${mod.code.length} bod${mod.code.length === 1 ? "y" : "ies"}`);
  if (mod.startFunctionIndex !== null) console.log(`start:      function ${mod.startFunctionIndex}`);
}

function main(argv: string[]): number {
  const [command, ...rest] = argv;
  const json = rest.includes("--json");
  const positional = rest.filter((a) => a !== "--json");

  if (command === undefined || command === "--help" || command === "-h") {
    console.log(USAGE);
    return command === undefined ? 2 : 0;
  }

  if (command === "demo") {
    const bytes = buildDemoModule();
    const out = positional[0];
    if (out !== undefined) {
      writeFileSync(out, bytes);
      console.log(`wrote ${bytes.length} bytes to ${out}`);
    }
    const mod = parseModule(bytes);
    printInfo(mod, bytes.length);
    console.log("");
    for (let i = 0; i < mod.code.length; i++) {
      console.log(disassemble(mod, i).join("\n"));
      console.log("");
    }
    const issues = validateModule(mod);
    console.log(issues.length === 0 ? "check: OK" : `check: ${issues.length} issue(s)`);
    return issues.some((i) => i.severity === "error") ? 1 : 0;
  }

  const file = positional[0];
  if (file === undefined) {
    console.error(`wasmlens ${command}: missing <file.wasm>\n\n${USAGE}`);
    return 2;
  }
  const { bytes, mod } = load(file);

  switch (command) {
    case "info":
      if (json) printJson(summarize(mod, bytes.length));
      else printInfo(mod, bytes.length);
      return 0;
    case "sections":
      if (json) {
        printJson(mod.sections);
      } else {
        for (const s of mod.sections) {
          const label = s.customName !== undefined ? `${s.name} "${s.customName}"` : s.name;
          console.log(`${String(s.offset).padStart(8)}  ${label.padEnd(24)} ${s.size} bytes`);
        }
      }
      return 0;
    case "imports":
      if (json) printJson(mod.imports);
      else if (mod.imports.length === 0) console.log("(no imports)");
      else for (const imp of mod.imports) {
        const type = imp.typeIndex !== undefined && mod.types[imp.typeIndex]
          ? ` ${formatFuncType(mod.types[imp.typeIndex]!)}` : "";
        console.log(`${imp.module}.${imp.name}: ${imp.kind}${type}`);
      }
      return 0;
    case "exports":
      if (json) printJson(mod.exports);
      else if (mod.exports.length === 0) console.log("(no exports)");
      else for (const exp of mod.exports) {
        let extra = "";
        if (exp.kind === "function") {
          const ti = functionTypeIndex(mod, exp.index);
          if (ti !== null && mod.types[ti]) extra = ` ${formatFuncType(mod.types[ti]!)}`;
        }
        console.log(`${exp.name}: ${exp.kind} ${exp.index}${extra}`);
      }
      return 0;
    case "disasm": {
      const only = positional[1] !== undefined ? Number(positional[1]) : null;
      if (only !== null && (!Number.isInteger(only) || only < 0)) {
        console.error(`wasmlens disasm: bad function index "${positional[1]}"`);
        return 2;
      }
      const indices = only !== null ? [only] : mod.code.map((_c, i) => i);
      for (const i of indices) {
        console.log(disassemble(mod, i).join("\n"));
        console.log("");
      }
      return 0;
    }
    case "check": {
      const issues = validateModule(mod);
      if (json) printJson({ ok: !issues.some((i) => i.severity === "error"), issues });
      else if (issues.length === 0) console.log("check: OK — no structural issues");
      else for (const issue of issues) console.log(`${issue.severity}: ${issue.message}`);
      return issues.some((i) => i.severity === "error") ? 1 : 0;
    }
    default:
      console.error(`wasmlens: unknown command "${command}"\n\n${USAGE}`);
      return 2;
  }
}

try {
  process.exitCode = main(process.argv.slice(2));
} catch (error) {
  if (error instanceof WasmError) {
    console.error(`wasmlens: ${error.message}`);
    process.exitCode = 1;
  } else if (error instanceof Error && "code" in error) {
    console.error(`wasmlens: ${(error as NodeJS.ErrnoException).message}`);
    process.exitCode = 1;
  } else {
    throw error;
  }
}
