import asc from 'assemblyscript/asc';
import binaryen from 'binaryen';
import { ENTITY_SCRIPT_SDK } from '../../engine/src/scripting/EntityScriptSDK.generated.ts';
import {
  ENTITY_FUEL,
  INSTANCE_POLICY_SECTION,
  MAX_SCRIPT_SOURCE_BYTES,
  MEMORY_PAGES_SECTION,
  getRequestedInitialMemoryPages,
} from '../../engine/src/scripting/EntityScriptModule.ts';

function toBase64(bytes: Uint8Array): string {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    const triple = (a << 16) | (b << 8) | c;
    out += alphabet[(triple >> 18) & 63];
    out += alphabet[(triple >> 12) & 63];
    out += i + 1 < bytes.length ? alphabet[(triple >> 6) & 63] : '=';
    out += i + 2 < bytes.length ? alphabet[triple & 63] : '=';
  }
  return out;
}

/** Instrument the final optimized WASM so optimization cannot erase budget checks. */
function meter(binary: Uint8Array, b: any): Uint8Array {
  const m = b.readBinary(binary);
  m.setFeatures(
    b.Features.MVP
      | b.Features.BulkMemory
      | b.Features.BulkMemoryOpt
      | b.Features.NontrappingFPToInt
      | b.Features.SignExt,
  );
  try {
    const memory = m.getMemoryInfo();
    if (
      memory.module !== 'env'
      || memory.base !== 'memory'
      || memory.shared
      || memory.is64
      || memory.initial < 1
      || memory.initial > 64
      || memory.max !== 64
    ) {
      throw new Error('Invalid entity WASM memory import');
    }
    m.addCustomSection(MEMORY_PAGES_SECTION, Uint8Array.of(memory.initial));
    m.addFunctionImport('__entityBudget', 'entity', 'budget', b.none, b.none);
    m.addGlobal('__entityFuel', b.i32, true, m.i32.const(ENTITY_FUEL));
    const keys: Record<number, string[]> = {
      [b.BlockId]: ['children'],
      [b.IfId]: ['condition', 'ifTrue', 'ifFalse'],
      [b.LoopId]: ['body'],
      [b.BreakId]: ['condition', 'value'],
      [b.SwitchId]: ['condition', 'value'],
      [b.CallId]: ['operands'],
      [b.CallIndirectId]: ['target', 'operands'],
      [b.LocalSetId]: ['value'],
      [b.GlobalSetId]: ['value'],
      [b.LoadId]: ['ptr'],
      [b.StoreId]: ['ptr', 'value'],
      [b.UnaryId]: ['value'],
      [b.BinaryId]: ['left', 'right'],
      [b.SelectId]: ['condition', 'ifTrue', 'ifFalse'],
      [b.DropId]: ['value'],
      [b.ReturnId]: ['value'],
      [b.MemoryGrowId]: ['delta'],
      [b.MemoryCopyId]: ['dest', 'source', 'size'],
      [b.MemoryFillId]: ['dest', 'value', 'size'],
      [b.MemoryInitId]: ['dest', 'offset', 'size'],
    };
    const leaves = new Set([
      b.ConstId,
      b.LocalGetId,
      b.GlobalGetId,
      b.NopId,
      b.UnreachableId,
      b.MemorySizeId,
      b.DataDropId,
    ]);
    const checkpoint = () => m.call('__entityMeter', [], b.none);
    let resettable = m.getNumTables() === 0;
    const visit = (ref: number) => {
      if (!ref) return;
      const id = b._BinaryenExpressionGetId(ref);
      if (id === b.MemoryInitId || id === b.DataDropId) resettable = false;
      if (leaves.has(id)) return;
      const info = b.getExpressionInfo(ref);
      const fields = keys[info.id];
      if (!fields) throw new Error(`Unsupported WASM instruction in sandbox: ${info.id}`);
      for (const key of fields) {
        const value = info[key];
        if (Array.isArray(value)) value.forEach(visit);
        else if (value) visit(value);
      }
      if (info.id === b.LoopId) {
        b._BinaryenLoopSetBody(
          ref,
          m.block(null, [checkpoint(), info.body], b.getExpressionType(info.body)),
        );
      }
    };
    const count = m.getNumFunctions();
    for (let i = 0; i < count; i++) {
      const fn = m.getFunctionByIndex(i);
      const info = b.getFunctionInfo(fn);
      if (!info.body) continue;
      visit(info.body);
      b._BinaryenFunctionSetBody(
        fn,
        m.block(null, [checkpoint(), info.body], b.getExpressionType(info.body)),
      );
    }
    m.addFunction(
      '__entityMeter',
      b.none,
      b.none,
      [],
      m.block(null, [
        m.global.set('__entityFuel', m.i32.sub(m.global.get('__entityFuel', b.i32), m.i32.const(1))),
        m.if(
          m.i32.or(
            m.i32.lt_s(m.global.get('__entityFuel', b.i32), m.i32.const(0)),
            m.i32.eqz(m.i32.and(m.global.get('__entityFuel', b.i32), m.i32.const(255))),
          ),
          m.call('__entityBudget', [], b.none),
        ),
      ]),
    );
    m.addFunction('__setFuel', b.i32, b.none, [], m.global.set('__entityFuel', m.local.get(0, b.i32)));
    m.addFunctionExport('__setFuel', '__setFuel');
    m.addFunction('__fuel', b.none, b.i32, [], m.global.get('__entityFuel', b.i32));
    m.addFunctionExport('__fuel', '__fuel');
    const start = m.getStart();
    m.addFunction(
      '__initialize',
      b.none,
      b.none,
      [],
      start ? m.call(b.getFunctionInfo(start).name, [], b.none) : m.nop(),
    );
    m.addFunctionExport('__initialize', '__initialize');
    m.setStart(0);
    const resets = [];
    for (let i = 0; i < m.getNumGlobals(); i++) {
      const global = b.getGlobalInfo(m.getGlobalByIndex(i));
      if (!global.mutable) continue;
      if (
        !global.init
        || b.getExpressionInfo(global.init).id !== b.ConstId
        || ![b.i32, b.i64, b.f32, b.f64].includes(global.type)
      ) {
        resettable = false;
        continue;
      }
      resets.push(m.global.set(global.name, m.copyExpression(global.init)));
    }
    if (resettable) {
      m.addFunction('__resetGlobals', b.none, b.none, [], m.block(null, resets));
      m.addFunctionExport('__resetGlobals', '__resetGlobals');
    }
    m.addCustomSection(INSTANCE_POLICY_SECTION, Uint8Array.of(1, resettable ? 3 : 1));
    if (!m.validate()) throw new Error('Invalid metered entity WASM');
    return m.emitBinary();
  } finally {
    m.dispose();
  }
}

async function compileEntityWasmBase64(source: string): Promise<string> {
  if (new TextEncoder().encode(source).length > MAX_SCRIPT_SOURCE_BYTES) {
    throw new Error('AssemblyScript source exceeds 64 KiB');
  }
  const program =
    "import { Component, Context, Value, State, Api, Body, Input, World, Messages, Voxels, MicroVoxels, Constraints, Selection, CommandResults, Blocks } from './sdk';\n"
    + 'export function __tick(selfHandle: i32, ctxHandle: i32): void {\n'
    + 'const self = new Component(selfHandle);\n'
    + 'const ctx = new Context(ctxHandle);\n'
    + `${source}\n}`;
  const files: Record<string, string> = { 'entity.ts': program, 'sdk.ts': ENTITY_SCRIPT_SDK };
  let bytes: Uint8Array | null = null;
  const errors = asc.createMemoryStream();
  const output = await asc.main(
    [
      'entity.ts',
      '--outFile',
      'entity.wasm',
      '--runtime',
      'stub',
      '--exportRuntime',
      '--importMemory',
      '--initialMemory',
      String(getRequestedInitialMemoryPages(source)),
      '--maximumMemory',
      '64',
      '--stackSize',
      '16384',
      '--optimizeLevel',
      '2',
      '--shrinkLevel',
      '0',
      '--disable',
      'simd,threads,exception-handling,tail-calls',
    ],
    {
      readFile: (name: string) => files[name] ?? null,
      listFiles: () => [],
      writeFile: (name: string, data: Uint8Array) => {
        if (name === 'entity.wasm' && data instanceof Uint8Array) bytes = data;
      },
      stderr: errors,
    },
  );
  if (output.error || !bytes) {
    throw new Error(errors.toString().trim() || 'AssemblyScript compilation failed');
  }
  const wasm = meter(bytes, binaryen);
  return toBase64(wasm);
}

(globalThis as any).compileEntityWasmJson = async (source: string): Promise<string> => {
  try {
    const wasmBase64 = await compileEntityWasmBase64(source);
    return JSON.stringify({ ok: true, wasmBase64 });
  } catch (error: any) {
    return JSON.stringify({
      ok: false,
      error: String(error?.message || error || 'AssemblyScript compilation failed'),
    });
  }
};
