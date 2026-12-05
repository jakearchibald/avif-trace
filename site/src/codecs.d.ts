declare module '*/codecs/aom/trace.js' {
  const createTraceModule: (options?: {
    wasmBinary?: ArrayBufferLike | Uint8Array;
    locateFile?: (path: string) => string;
  }) => Promise<unknown>;
  export default createTraceModule;
}
declare module '*/codecs/aom/trace.wasm?url' {
  const url: string;
  export default url;
}
