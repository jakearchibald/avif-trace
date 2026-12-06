/**
 * The WebGPU renderer. It draws, in order: the page and ghost (the browser's
 * own decode), the decoded frames as of the current step, then overlays.
 *
 * Decoded planes are uploaded as integer textures, as-is, so the shader sees
 * exactly what the decoder produced; colour conversion happens in the shader.
 * Textures and overlay buffers are created lazily and cached per file.
 */
import { B, F, STAGE, T, V, W } from '../decode/trace-layout.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';
import type { Plane } from '../decode/trace.ts';
import type { OverlayId, Patch, PlaneView } from '../state.ts';
import { StepKind } from '../timeline.ts';
import { canvasSpaceFor, type ColourInfo, colourInfo, gamutMatrix, isHdr, sourceGamut, yuvToRgb } from './colour.ts';
import { buildOverlay, InstanceList, Kind, rgba } from './overlays.ts';
import { type Affine, type FrameDraw, framesAt, geometry, invert } from './scene.ts';
import shaderSource from './shaders.wgsl?raw';

export interface ViewState {
  step: number;
  view: PlaneView;
  zoom: number;
  pan: { x: number; y: number };
  ghostOpacity: number;
  overlays: ReadonlySet<OverlayId>;
  /** Extra highlight rects, in decoded coordinates. */
  highlight?: [number, number, number, number][];
  /** Extra shapes (e.g. prediction sources), in decoded coordinates, with RGBA colours. Lines go from r[0,1] to r[2,3]. */
  marks?: Mark[];
  /** Pixels to show in place of part of the reconstruction (see Patch). */
  patch?: Patch | null;
}

export interface Mark {
  r: [number, number, number, number];
  colour: number;
  /** Fill (default), outline or line; widths are in CSS pixels. */
  kind?: 'fill' | 'outline' | 'line';
  width?: number;
}

const MARK_KINDS = { fill: Kind.Fill, outline: Kind.Outline, line: Kind.Line };

const VIEW_CODES: Record<string, number> = { rgb: 0, pred: 4, residual: 5, diff: 6, palette: 7, 'pred-palette': 8 };
const PLANE_BITS: Record<string, number> = { y: 1, u: 2, v: 4 };

/** The shader's view code, and for the planes view (1), which planes are shown. */
function viewCode(view: PlaneView): [number, number] {
  if (view in VIEW_CODES) return [VIEW_CODES[view], 0];
  return [1, view.split('-').reduce((m, p) => m | PLANE_BITS[p], 0)];
}

const GLOBALS_BYTES = 272;
const DRAW_BYTES = 96;

function splitShader(src: string) {
  const frameAt = src.indexOf('// --- A decoded frame.');
  const overlayAt = src.indexOf('// --- Overlays');
  const common = src.slice(0, frameAt);
  return {
    frame: common + src.slice(frameAt, overlayAt),
    overlay: common + src.slice(overlayAt),
  };
}

export async function requestDevice(): Promise<GPUDevice> {
  if (!navigator.gpu) throw new Error('This browser doesn’t support WebGPU.');
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('No WebGPU adapter is available.');
  return adapter.requestDevice({
    requiredLimits: {
      // Big images: the default 8192 isn't enough for some grids.
      maxTextureDimension2D: adapter.limits.maxTextureDimension2D,
      maxBufferSize: adapter.limits.maxBufferSize,
      maxStorageBufferBindingSize: adapter.limits.maxStorageBufferBindingSize,
    },
  });
}

interface FileResources {
  res: TraceResult;
  colour: ColourInfo;
  textures: Map<string, { planes: GPUTexture[]; size: [number, number] }>;
  orders: Map<string, GPUTexture[]>;
  overlays: Map<string, { buffer: GPUBuffer; count: number; group: GPUBindGroup } | null>;
  drawBuffers: GPUBuffer[];
  bindGroups: Map<string, GPUBindGroup>;
}

export class Renderer {
  readonly device: GPUDevice;
  readonly canvas: HTMLCanvasElement;
  private context: GPUCanvasContext;
  private format: GPUTextureFormat = 'rgba16float';
  private globals: GPUBuffer;
  private globalsLayout: GPUBindGroupLayout;
  private frameLayout: GPUBindGroupLayout;
  private overlayLayout: GPUBindGroupLayout;
  private patchLayout: GPUBindGroupLayout;
  private patchState: { patch: Patch | null; texture: GPUTexture | null; group: GPUBindGroup } | null = null;
  private background: GPURenderPipeline;
  private frame: GPURenderPipeline;
  private overlay: GPURenderPipeline;
  private sampler: GPUSampler;
  private ghostTexture: GPUTexture;
  private globalsGroup!: GPUBindGroup;
  private dummy: { u: GPUTexture; u16: GPUTexture; order: GPUTexture };
  private file: FileResources | null = null;
  private highlightBuffer: GPUBuffer | null = null;
  private highlightParams: GPUBuffer;
  private canvasSpace: PredefinedColorSpace = 'srgb';
  private hdr = false;
  lost: Promise<GPUDeviceLostInfo>;

  constructor(device: GPUDevice, canvas: HTMLCanvasElement) {
    this.device = device;
    this.canvas = canvas;
    this.lost = device.lost;
    const ctx = canvas.getContext('webgpu');
    if (!ctx) throw new Error('Couldn’t create a WebGPU canvas context.');
    this.context = ctx;
    this.configure();

    const { frame, overlay } = splitShader(shaderSource);
    const frameModule = device.createShaderModule({ code: frame, label: 'frame' });
    const overlayModule = device.createShaderModule({ code: overlay, label: 'overlay' });

    const F = GPUShaderStage.FRAGMENT;
    const VF = GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT;
    this.globalsLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: VF, buffer: { type: 'uniform' } },
        { binding: 1, visibility: F, texture: { sampleType: 'float' } },
        { binding: 2, visibility: F, sampler: {} },
      ],
    });
    this.frameLayout = device.createBindGroupLayout({
      entries: [
        ...Array.from({ length: 10 }, (_, i) => ({ binding: i, visibility: F, texture: { sampleType: 'uint' as const } })),
        { binding: 10, visibility: F, buffer: { type: 'uniform' } },
        { binding: 11, visibility: F, texture: { sampleType: 'uint' as const } },
      ],
    });
    this.patchLayout = device.createBindGroupLayout({
      entries: [{ binding: 0, visibility: F, texture: { sampleType: 'uint' } }],
    });
    this.overlayLayout = device.createBindGroupLayout({
      entries: [
        { binding: 0, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
        { binding: 1, visibility: GPUShaderStage.VERTEX, buffer: { type: 'uniform' } },
      ],
    });
    const premultiplied: GPUBlendState = {
      color: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
      alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha' },
    };
    const target = (blend?: GPUBlendState): GPUColorTargetState[] => [{ format: this.format, blend }];
    this.background = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.globalsLayout] }),
      vertex: { module: frameModule, entryPoint: 'vs_fullscreen' },
      fragment: { module: frameModule, entryPoint: 'fs_background', targets: target() },
    });
    this.frame = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.globalsLayout, this.frameLayout, this.patchLayout] }),
      vertex: { module: frameModule, entryPoint: 'vs_fullscreen' },
      fragment: { module: frameModule, entryPoint: 'fs_frame', targets: target() },
    });
    this.overlay = device.createRenderPipeline({
      layout: device.createPipelineLayout({ bindGroupLayouts: [this.globalsLayout, this.overlayLayout] }),
      vertex: { module: overlayModule, entryPoint: 'vs_overlay' },
      fragment: { module: overlayModule, entryPoint: 'fs_overlay', targets: target(premultiplied) },
    });

    this.globals = device.createBuffer({ size: GLOBALS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.highlightParams = this.paramsBuffer(0, 0xffffffff);
    this.sampler = device.createSampler({ magFilter: 'nearest', minFilter: 'linear' });
    this.ghostTexture = this.blankGhost();
    this.updateGlobalsGroup();
    this.dummy = {
      u: this.uintTexture(1, 1, 'r8uint', new Uint8Array([0])),
      u16: this.uintTexture(1, 1, 'r16uint', new Uint16Array([0, 0])),
      order: this.uintTexture(1, 1, 'rg32uint', new Uint32Array([0, 0])),
    };
  }

  private configure() {
    const config = (format: GPUTextureFormat): GPUCanvasConfiguration => ({
      device: this.device,
      format,
      alphaMode: 'opaque',
      colorSpace: this.canvasSpace,
      toneMapping: { mode: this.hdr && format === 'rgba16float' ? 'extended' : 'standard' },
    });
    try {
      this.context.configure(config(this.format));
    } catch (e) {
      // Firefox doesn't support float canvases yet, so fall back to 8 bits,
      // which loses HDR headroom. This happens in the constructor, before
      // the pipelines (which target this format) are made.
      if (this.format !== 'rgba16float') throw e;
      this.format = navigator.gpu.getPreferredCanvasFormat();
      this.context.configure(config(this.format));
    }
  }

  private paramsBuffer(min: number, max: number) {
    const b = this.device.createBuffer({ size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    this.device.queue.writeBuffer(b, 0, new Uint32Array([min, max, 0, 0]));
    return b;
  }

  private blankGhost() {
    const t = this.device.createTexture({
      size: [1, 1],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    this.device.queue.writeTexture({ texture: t }, new Uint8Array(4), { bytesPerRow: 4 }, [1, 1]);
    return t;
  }

  private updateGlobalsGroup() {
    this.globalsGroup = this.device.createBindGroup({
      layout: this.globalsLayout,
      entries: [
        { binding: 0, resource: { buffer: this.globals } },
        { binding: 1, resource: this.ghostTexture.createView() },
        { binding: 2, resource: this.sampler },
      ],
    });
  }

  private uintTexture(width: number, height: number, format: GPUTextureFormat, data: ArrayBufferView) {
    const t = this.device.createTexture({
      size: [width, height],
      format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    const bpp = format === 'r8uint' ? 1 : format === 'r16uint' ? 2 : 8;
    this.device.queue.writeTexture(
      { texture: t },
      data as GPUAllowSharedBufferSource,
      { bytesPerRow: width * bpp, rowsPerImage: height },
      [width, height],
    );
    return t;
  }

  setGhost(bitmap: ImageBitmap | null) {
    this.ghostTexture.destroy();
    if (!bitmap) {
      this.ghostTexture = this.blankGhost();
    } else {
      this.ghostTexture = this.device.createTexture({
        size: [bitmap.width, bitmap.height],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      this.device.queue.copyExternalImageToTexture({ source: bitmap }, { texture: this.ghostTexture }, [
        bitmap.width,
        bitmap.height,
      ]);
    }
    this.updateGlobalsGroup();
  }

  setResult(res: TraceResult | null) {
    this.disposeFile();
    if (!res) return;
    const colour = colourInfo(res);
    this.file = {
      res,
      colour,
      textures: new Map(),
      orders: new Map(),
      overlays: new Map(),
      drawBuffers: res.timeline.sections.map(() =>
        this.device.createBuffer({ size: DRAW_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST }),
      ),
      bindGroups: new Map(),
    };
    const space = canvasSpaceFor(colour.primaries);
    const hdr = isHdr(colour.transfer);
    if (space !== this.canvasSpace || hdr !== this.hdr) {
      this.canvasSpace = space;
      this.hdr = hdr;
      this.configure();
    }
  }

  get colour() {
    return this.file?.colour ?? null;
  }

  private disposeFile() {
    const f = this.file;
    if (!f) return;
    for (const t of f.textures.values()) t.planes.forEach((p) => p.destroy());
    for (const o of f.orders.values()) o.forEach((p) => p.destroy());
    for (const o of f.overlays.values()) o?.buffer.destroy();
    f.drawBuffers.forEach((b) => b.destroy());
    this.file = null;
  }

  destroy() {
    this.disposeFile();
    this.device.destroy();
  }

  private stagePlanes(image: number, frame: number, stage: number) {
    const f = this.file!;
    const stages = f.res.traces[image].frames[frame].stages;
    // Stages that didn't run fall back to the last one that did.
    let s = stage;
    while (s > 0 && !stages[s]) s = s === STAGE.PRED || s === STAGE.OUTPUT ? STAGE.LR : s - 1;
    const key = `${image}/${frame}/${s}`;
    let t = f.textures.get(key);
    if (!t) {
      const planes = stages[s] ?? stages[STAGE.RECON] ?? [];
      t = {
        planes: planes.map((p: Plane) =>
          this.uintTexture(p.width, p.height, p.data instanceof Uint16Array ? 'r16uint' : 'r8uint', p.data),
        ),
        size: planes[0] ? [planes[0].width, planes[0].height] : [1, 1],
      };
      f.textures.set(key, t);
    }
    return t;
  }

  private orderMaps(image: number, frame: number) {
    const f = this.file!;
    const key = `${image}/${frame}`;
    let o = f.orders.get(key);
    if (!o) {
      const ft = f.res.timeline.sections[image].frames[frame];
      o = ft.cells.map((c, plane) => {
        const data = new Uint32Array(c.cols * c.rows * 2);
        for (let i = 0; i < c.cols * c.rows; i++) {
          data[i * 2] = c.pred[i];
          data[i * 2 + 1] = c.recon[i];
        }
        markPalette(f.res, image, frame, plane, c.cols, c.rows, data);
        return this.uintTexture(Math.max(1, c.cols), Math.max(1, c.rows), 'rg32uint', data);
      });
      f.orders.set(key, o);
    }
    return o;
  }

  private frameGroup(draw: FrameDraw): GPUBindGroup {
    const f = this.file!;
    const key = `${draw.image}/${draw.frame}/${draw.a}/${draw.b}/${draw.mode === 0}/${draw.alpha ? `${draw.alpha.image}/${draw.alpha.stage}` : ''}`;
    let g = f.bindGroups.get(key);
    if (g) return g;
    const a = this.stagePlanes(draw.image, draw.frame, draw.a).planes;
    const b = this.stagePlanes(draw.image, draw.frame, draw.b).planes;
    const orders = draw.mode === 0 ? this.orderMaps(draw.image, draw.frame) : [];
    const alpha = draw.alpha ? this.stagePlanes(draw.alpha.image, draw.alpha.frame, draw.alpha.stage).planes[0] : undefined;
    const recon = this.stagePlanes(draw.image, draw.frame, STAGE.RECON).planes[0];
    const tex = (t: GPUTexture | undefined, fallback: GPUTexture) => (t ?? fallback).createView();
    g = this.device.createBindGroup({
      layout: this.frameLayout,
      entries: [
        ...[0, 1, 2].map((p) => ({ binding: p, resource: tex(a[p] ?? a[0], this.dummy.u) })),
        ...[0, 1, 2].map((p) => ({ binding: 3 + p, resource: tex(b[p] ?? b[0], this.dummy.u) })),
        ...[0, 1, 2].map((p) => ({ binding: 6 + p, resource: tex(orders[p] ?? orders[0], this.dummy.order) })),
        { binding: 9, resource: tex(alpha, this.dummy.u) },
        { binding: 10, resource: { buffer: f.drawBuffers[draw.image] } },
        { binding: 11, resource: tex(recon, this.dummy.u) },
      ],
    });
    f.bindGroups.set(key, g);
    return g;
  }

  private overlayFor(draw: FrameDraw, id: OverlayId) {
    const f = this.file!;
    const key = `${draw.image}/${draw.frame}/${id}`;
    if (f.overlays.has(key)) return f.overlays.get(key)!;
    const ft = draw.ft;
    const list = buildOverlay(f.res, ft, id, {
      offset: draw.offset,
      scale: [draw.size[0] / ft.width, draw.size[1] / ft.height],
    });
    const entry = list.count ? this.instanceGroup(list) : null;
    f.overlays.set(key, entry);
    return entry;
  }

  private instanceGroup(list: InstanceList, params = this.highlightParams) {
    const buffer = this.device.createBuffer({
      size: Math.max(32, list.data.byteLength),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    this.device.queue.writeBuffer(buffer, 0, list.data);
    const group = this.device.createBindGroup({
      layout: this.overlayLayout,
      entries: [
        { binding: 0, resource: { buffer } },
        { binding: 1, resource: { buffer: params } },
      ],
    });
    return { buffer, count: list.count, group };
  }

  private patchGroup(patch: Patch | null) {
    if (this.patchState && this.patchState.patch === patch) return this.patchState.group;
    this.patchState?.texture?.destroy();
    const texture = patch ? this.uintTexture(patch.w, patch.h, 'r16uint', patch.data) : null;
    const group = this.device.createBindGroup({
      layout: this.patchLayout,
      entries: [{ binding: 0, resource: (texture ?? this.dummy.u16).createView() }],
    });
    this.patchState = { patch, texture, group };
    return group;
  }

  /** Canvas pixel size; call when the element resizes. */
  resize(width: number, height: number) {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
    }
  }

  render(state: ViewState) {
    const dpr = window.devicePixelRatio || 1;
    const f = this.file;
    const encoder = this.device.createCommandEncoder();
    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: this.context.getCurrentTexture().createView(),
          loadOp: 'clear',
          storeOp: 'store',
          clearValue: { r: 0.07, g: 0.075, b: 0.09, a: 1 },
        },
      ],
    });
    if (!f) {
      pass.end();
      this.device.queue.submit([encoder.finish()]);
      return;
    }
    const { res } = f;
    const tl = res.timeline;
    const step = Math.min(state.step, tl.count - 1);
    const geo = geometry(res, step);
    const draws = framesAt(res, step, state.view);
    const composeIndex = tl.kind[step] === StepKind.Compose ? tl.ref[step] : -1;
    const opReached = (op: string) => {
      const i = tl.composeOps.indexOf(op as never);
      return i >= 0 && i <= composeIndex;
    };

    // Globals.
    const gBuf = new ArrayBuffer(GLOBALS_BYTES);
    const gf = new Float32Array(gBuf);
    const gu = new Uint32Array(gBuf);
    gf.set([this.canvas.width, this.canvas.height, state.zoom * dpr, state.ghostOpacity], 0);
    gf.set([state.pan.x * dpr, state.pan.y * dpr], 4);
    [gu[7], gu[6]] = viewCode(state.view);
    const setAffine = (at: number, m: Affine) => {
      gf.set([m[0], m[1], m[2], 0], at);
      gf.set([m[3], m[4], m[5], 0], at + 4);
    };
    setAffine(8, invert(geo.decToDisp));
    setAffine(16, geo.decToDisp);
    setAffine(24, geo.decToFinal);
    gf.set(geo.finalSize, 32);
    gf.set(geo.displaySize, 34);
    const yuv = yuvToRgb(f.colour);
    yuv.rows.forEach((row, i) => gf.set(row, 36 + i * 4));
    gf.set(yuv.range, 48);
    const gamutConvert = sourceGamut(f.colour.primaries) !== (this.canvasSpace === 'srgb' ? 'srgb' : 'p3');
    if (gamutConvert) {
      gamutMatrix(f.colour.primaries, this.canvasSpace as 'srgb' | 'display-p3').forEach((row, i) =>
        gf.set(row, 52 + i * 4),
      );
    }
    let flags = 0;
    if (opReached('upsample')) flags |= 1;
    if (opReached('alpha')) flags |= 2;
    if (f.colour.transfer === 16) flags |= 4;
    if (f.colour.transfer === 18) flags |= 8;
    if (gamutConvert) flags |= 16;
    if (yuv.identity) flags |= 32;
    if (yuv.ycgco) flags |= 64;
    gu[64] = flags;
    gu[65] = step;
    gf[66] = dpr;
    gf[67] = 1000;
    this.device.queue.writeBuffer(this.globals, 0, gBuf);

    pass.setPipeline(this.background);
    pass.setBindGroup(0, this.globalsGroup);
    pass.draw(3);

    // Frames.
    pass.setPipeline(this.frame);
    const patch = state.patch && state.patch.step === step ? state.patch : null;
    pass.setBindGroup(2, this.patchGroup(patch));
    for (const draw of draws) {
      const ft = draw.ft;
      const aSize = this.stagePlanes(draw.image, draw.frame, draw.a).size;
      const bSize = this.stagePlanes(draw.image, draw.frame, draw.b).size;
      const alphaSize = draw.alpha
        ? this.stagePlanes(draw.alpha.image, draw.alpha.frame, draw.alpha.stage).size
        : [1, 1];
      const bitDepth = res.traces[draw.image].arrays[V.FRAME][draw.frame * W.FRAME + F.BIT_DEPTH] || 8;
      const alphaDepth = draw.alpha
        ? res.traces[draw.alpha.image].arrays[V.FRAME][draw.alpha.frame * W.FRAME + F.BIT_DEPTH] || 8
        : 8;
      const dBuf = new ArrayBuffer(DRAW_BYTES);
      const df = new Float32Array(dBuf);
      const du = new Uint32Array(dBuf);
      df.set([...draw.offset, ...draw.size, ...aSize, ...bSize, ...alphaSize], 0);
      du[10] = ft.ssX;
      du[11] = ft.ssY;
      du[12] = draw.mode;
      du[13] = ft.planes;
      df[14] = draw.wipeY;
      df[15] = (1 << bitDepth) - 1;
      du[16] = draw.isAlpha ? 1 : 0;
      du[17] = draw.alpha ? 1 : 0;
      df[18] = (1 << alphaDepth) - 1;
      if (patch && patch.image === draw.image && patch.frame === draw.frame && draw.mode === 0) {
        du[19] = patch.plane + 1;
        new Int32Array(dBuf).set([patch.x, patch.y, patch.w, patch.h], 20);
      }
      this.device.queue.writeBuffer(f.drawBuffers[draw.image], 0, dBuf);
      pass.setBindGroup(1, this.frameGroup(draw));
      pass.draw(3);
    }

    // Overlays.
    pass.setPipeline(this.overlay);
    for (const draw of draws) {
      for (const id of state.overlays) {
        const o = this.overlayFor(draw, id);
        if (!o) continue;
        pass.setBindGroup(1, o.group);
        pass.draw(6, o.count);
      }
    }
    const marks = state.marks ?? [];
    const highlights = state.highlight ?? [];
    if (marks.length || highlights.length) {
      const list = new InstanceList(marks.length + highlights.length * 2);
      for (const m of marks) list.push(m.r[0], m.r[1], m.r[2], m.r[3], m.colour, 0, MARK_KINDS[m.kind ?? 'fill'], m.width ?? 1);
      for (const [x0, y0, x1, y1] of highlights) {
        list.push(x0, y0, x1, y1, rgba(0, 0, 0, 0.6), 0, Kind.Outline, 3);
        list.push(x0, y0, x1, y1, rgba(255, 255, 0, 1), 0, Kind.Outline, 1.5);
      }
      this.highlightBuffer?.destroy();
      const h = this.instanceGroup(list);
      this.highlightBuffer = h.buffer;
      pass.setBindGroup(1, h.group);
      pass.draw(6, h.count);
    }
    pass.end();
    this.device.queue.submit([encoder.finish()]);
  }
}

/**
 * Sets the top bit of the prediction step for cells of palette blocks, so the
 * prediction views can tell them apart. Luma and chroma palettes are separate.
 */
function markPalette(res: TraceResult, image: number, frame: number, plane: number, cols: number, rows: number, data: Uint32Array) {
  const trace = res.traces[image];
  const fr = trace.arrays[V.FRAME].subarray(frame * W.FRAME, (frame + 1) * W.FRAME);
  const txbs = trace.arrays[V.TXB];
  const blocks = trace.arrays[V.BLOCK];
  for (let i = fr[V.TXB] / W.TXB; i < fr[F.ENDS + V.TXB] / W.TXB; i++) {
    const o = i * W.TXB;
    if (txbs[o + T.PLANE] !== plane || txbs[o + T.IS_INTER]) continue;
    if (!blocks[txbs[o + T.BLOCK] * W.BLOCK + (plane ? B.PAL_UV : B.PAL_Y)]) continue;
    const x = txbs[o + T.X];
    const y = txbs[o + T.Y];
    const x1 = Math.min(cols, (x + txbs[o + T.W] + 3) >> 2);
    const y1 = Math.min(rows, (y + txbs[o + T.H] + 3) >> 2);
    for (let cy = y >> 2; cy < y1; cy++) for (let cx = x >> 2; cx < x1; cx++) data[(cy * cols + cx) * 2] |= 0x80000000;
  }
}
