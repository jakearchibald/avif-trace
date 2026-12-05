// Test helpers: load the wasm decoder and example files in Node.
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import createTraceModule from '../../../codecs/aom/trace.js';
import type { TraceModule } from '../decode/trace.ts';

const root = new URL('../../../', import.meta.url);

let mod: Promise<TraceModule> | undefined;
export function loadModule(): Promise<TraceModule> {
  mod ??= createTraceModule({
    wasmBinary: readFileSync(new URL('codecs/aom/trace.wasm', root)),
  }) as Promise<TraceModule>;
  return mod;
}

export function example(name: string): Uint8Array {
  return new Uint8Array(readFileSync(new URL(`site/public/examples/${name}`, root)));
}

export function rootPath(rel: string): string {
  return fileURLToPath(new URL(rel, root));
}
