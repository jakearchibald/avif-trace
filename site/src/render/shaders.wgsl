// AVIF trace renderer.
//
// Coordinate spaces:
//  - device: canvas pixels.
//  - display: the image as currently shown (after whichever of clap/irot/imir
//    have been applied so far), in pixels.
//  - decoded: the decoded image (grid composed), in luma pixels.
//  - final: the fully transformed image (what the browser shows), in pixels.

struct Globals {
  canvasSize: vec2f,
  viewScale: f32,
  ghostOpacity: f32,
  viewOffset: vec2f,
  planeMask: u32, // for the planes view: 1 Y, 2 U, 4 V
  planeView: u32, // 0 rgb, 1 planes, 4 pred, 5 residual, 6 diff, 7 palette, 8 pred + palette
  dispToDec0: vec4f,
  dispToDec1: vec4f,
  decToDisp0: vec4f,
  decToDisp1: vec4f,
  decToFinal0: vec4f,
  decToFinal1: vec4f,
  finalSize: vec2f,
  displaySize: vec2f,
  yuv0: vec4f,
  yuv1: vec4f,
  yuv2: vec4f,
  yuvRange: vec4f, // yScale, yOffset, cScale, cOffset (on value / max)
  gamut0: vec4f,
  gamut1: vec4f,
  gamut2: vec4f,
  flags: u32, // 1 bilinear chroma, 2 apply alpha, 4 PQ, 8 HLG, 16 gamut convert, 32 identity, 64 YCgCo
  cursor: u32,
  dpr: f32,
  hlgPeak: f32,
}


@group(0) @binding(0) var<uniform> g: Globals;
@group(0) @binding(1) var ghostTex: texture_2d<f32>;
@group(0) @binding(2) var ghostSampler: sampler;


struct VOut {
  @builtin(position) pos: vec4f,
  @location(0) local: vec2f,
  @location(1) @interpolate(flat) colour: vec4f,
  @location(2) @interpolate(flat) rectSize: vec2f,
  @location(3) @interpolate(flat) kind: u32,
  @location(4) @interpolate(flat) width: f32,
}

@vertex
fn vs_fullscreen(@builtin(vertex_index) vi: u32) -> VOut {
  var p = array<vec2f, 3>(vec2f(-1, -1), vec2f(3, -1), vec2f(-1, 3));
  var o: VOut;
  o.pos = vec4f(p[vi], 0, 1);
  return o;
}

fn affine(r0: vec4f, r1: vec4f, p: vec2f) -> vec2f {
  return vec2f(dot(r0.xyz, vec3f(p, 1)), dot(r1.xyz, vec3f(p, 1)));
}

fn deviceToDisplay(frag: vec2f) -> vec2f {
  return (frag - g.viewOffset) / g.viewScale;
}

fn checker(display: vec2f) -> vec3f {
  let c = (floor(display.x / 8) + floor(display.y / 8)) % 2;
  return select(vec3f(0.18), vec3f(0.26), c == 0);
}

const PAGE_BG = vec3f(0.07, 0.075, 0.09);
const IMAGE_BG = vec3f(0.11, 0.115, 0.13);

// sRGB transfer, extended (sign-preserving) for HDR canvases.
fn srgbEncode(c: vec3f) -> vec3f {
  let a = abs(c);
  let lo = a * 12.92;
  let hi = 1.055 * pow(a, vec3f(1 / 2.4)) - 0.055;
  return sign(c) * select(hi, lo, a <= vec3f(0.0031308));
}
fn srgbDecode(c: vec3f) -> vec3f {
  let a = abs(c);
  let lo = a / 12.92;
  let hi = pow((a + 0.055) / 1.055, vec3f(2.4));
  return sign(c) * select(hi, lo, a <= vec3f(0.04045));
}

fn pqEotf(e: vec3f) -> vec3f {
  let m1 = 0.1593017578125;
  let m2 = 78.84375;
  let c1 = 0.8359375;
  let c2 = 18.8515625;
  let c3 = 18.6875;
  let ep = pow(max(e, vec3f(0)), vec3f(1 / m2));
  let l = pow(max(ep - c1, vec3f(0)) / (c2 - c3 * ep), vec3f(1 / m1));
  // Relative to SDR reference white (203 nits).
  return l * (10000.0 / 203.0);
}

fn hlgEotf(e: vec3f) -> vec3f {
  let a = 0.17883277;
  let b = 0.28466892;
  let c = 0.55991073;
  let lo = e * e / 3;
  let hi = (exp((e - c) / a) + b) / 12;
  let s = select(hi, lo, e <= vec3f(0.5));
  // Nominal 1000-nit display, system gamma 1.2.
  let y = dot(s, vec3f(0.2627, 0.678, 0.0593));
  return s * pow(max(y, 1e-6), 0.2) * (g.hlgPeak / 203.0);
}

fn toDisplayRgb(yuv: vec3f) -> vec3f {
  let y = yuv.x * g.yuvRange.x + g.yuvRange.y;
  let u = yuv.y * g.yuvRange.z + g.yuvRange.w;
  let v = yuv.z * g.yuvRange.z + g.yuvRange.w;
  var rgb: vec3f;
  if ((g.flags & 32u) != 0u) {
    // Identity: Y = G, U = B, V = R (no chroma offset).
    rgb = vec3f(yuv.z, yuv.x, yuv.y);
  } else if ((g.flags & 64u) != 0u) {
    let t = y - u;
    rgb = vec3f(t + v, y + u, t - v);
  } else {
    let c = vec3f(y, u, v);
    rgb = vec3f(dot(g.yuv0.xyz, c), dot(g.yuv1.xyz, c), dot(g.yuv2.xyz, c));
  }
  let hdr = (g.flags & 12u) != 0u;
  if (!hdr && (g.flags & 16u) == 0u) {
    return clamp(rgb, vec3f(0), vec3f(1));
  }
  var lin: vec3f;
  if ((g.flags & 4u) != 0u) {
    lin = pqEotf(clamp(rgb, vec3f(0), vec3f(1)));
  } else if ((g.flags & 8u) != 0u) {
    lin = hlgEotf(clamp(rgb, vec3f(0), vec3f(1)));
  } else {
    lin = srgbDecode(clamp(rgb, vec3f(0), vec3f(1)));
  }
  if ((g.flags & 16u) != 0u) {
    lin = vec3f(dot(g.gamut0.xyz, lin), dot(g.gamut1.xyz, lin), dot(g.gamut2.xyz, lin));
  }
  return srgbEncode(lin);
}

// --- Background: page, image area, and the ghost (the browser's decode).

@fragment
fn fs_background(@builtin(position) frag: vec4f) -> @location(0) vec4f {
  let disp = deviceToDisplay(frag.xy);
  if (any(disp < vec2f(0)) || any(disp >= g.displaySize)) {
    return vec4f(PAGE_BG, 1);
  }
  let dec = affine(g.dispToDec0, g.dispToDec1, disp);
  let fin = affine(g.decToFinal0, g.decToFinal1, dec);
  var colour = IMAGE_BG;
  if (all(fin >= vec2f(0)) && all(fin < g.finalSize) && g.ghostOpacity > 0) {
    let gh = textureSampleLevel(ghostTex, ghostSampler, fin / g.finalSize, 0);
    colour = mix(colour, gh.rgb, gh.a * g.ghostOpacity);
  }
  return vec4f(colour, 1);
}

// --- A decoded frame.

struct Draw {
  frameOffset: vec2f,
  frameSize: vec2f,
  aSize: vec2f,
  bSize: vec2f,
  alphaSize: vec2f,
  ss: vec2u,
  mode: u32, // 0 decode (A pred, B recon, order maps), 1 wipe (A before, B after), 2 static B
  planes: u32,
  wipeY: f32,
  maxVal: f32,
  isAlpha: u32,
  hasAlpha: u32,
  alphaMax: f32,
  // A plane (1-based; 0 for none) whose reconstruction is replaced inside
  // patchRect (x, y, w, h in that plane's pixels) by patchTex.
  patchPlane: u32,
  patchRect: vec4i,
}

@group(1) @binding(0) var texA0: texture_2d<u32>;
@group(1) @binding(1) var texA1: texture_2d<u32>;
@group(1) @binding(2) var texA2: texture_2d<u32>;
@group(1) @binding(3) var texB0: texture_2d<u32>;
@group(1) @binding(4) var texB1: texture_2d<u32>;
@group(1) @binding(5) var texB2: texture_2d<u32>;
@group(1) @binding(6) var order0: texture_2d<u32>;
@group(1) @binding(7) var order1: texture_2d<u32>;
@group(1) @binding(8) var order2: texture_2d<u32>;
@group(1) @binding(9) var alphaTex: texture_2d<u32>;
@group(1) @binding(10) var<uniform> d: Draw;
// The unfiltered reconstruction's luma, which the filter change view compares against.
@group(1) @binding(11) var reconY: texture_2d<u32>;
@group(2) @binding(0) var patchTex: texture_2d<u32>;

fn texel(texSet: u32, p: u32, c: vec2i) -> u32 {
  if (texSet == 1u && d.patchPlane == p + 1u) {
    let q = c - d.patchRect.xy;
    if (all(q >= vec2i(0)) && all(q < d.patchRect.zw)) {
      return textureLoad(patchTex, q, 0).r;
    }
  }
  if (texSet == 0u) {
    switch p {
      case 0u: { return textureLoad(texA0, clamp(c, vec2i(0), vec2i(textureDimensions(texA0)) - 1), 0).r; }
      case 1u: { return textureLoad(texA1, clamp(c, vec2i(0), vec2i(textureDimensions(texA1)) - 1), 0).r; }
      default: { return textureLoad(texA2, clamp(c, vec2i(0), vec2i(textureDimensions(texA2)) - 1), 0).r; }
    }
  }
  switch p {
    case 0u: { return textureLoad(texB0, clamp(c, vec2i(0), vec2i(textureDimensions(texB0)) - 1), 0).r; }
    case 1u: { return textureLoad(texB1, clamp(c, vec2i(0), vec2i(textureDimensions(texB1)) - 1), 0).r; }
    default: { return textureLoad(texB2, clamp(c, vec2i(0), vec2i(textureDimensions(texB2)) - 1), 0).r; }
  }
}

fn orderAt(p: u32, c: vec2i) -> vec2u {
  switch p {
    case 0u: { return textureLoad(order0, clamp(c, vec2i(0), vec2i(textureDimensions(order0)) - 1), 0).rg; }
    case 1u: { return textureLoad(order1, clamp(c, vec2i(0), vec2i(textureDimensions(order1)) - 1), 0).rg; }
    default: { return textureLoad(order2, clamp(c, vec2i(0), vec2i(textureDimensions(order2)) - 1), 0).rg; }
  }
}

fn planeScale(p: u32) -> vec2f {
  if (p == 0u) {
    return vec2f(1);
  }
  return vec2f(1.0 / f32(1u << d.ss.x), 1.0 / f32(1u << d.ss.y));
}

// A plane's value (normalised) at a luma position of a texture set, optionally
// bilinearly upsampled.
fn sampleSet(texSet: u32, p: u32, luma: vec2f, bilinear: bool) -> f32 {
  let pp = luma * planeScale(p);
  if (!bilinear || p == 0u) {
    return f32(texel(texSet, p, vec2i(floor(pp)))) / d.maxVal;
  }
  let q = pp - 0.5;
  let i = vec2i(floor(q));
  let f = q - floor(q);
  let a = f32(texel(texSet, p, i));
  let b = f32(texel(texSet, p, i + vec2i(1, 0)));
  let c = f32(texel(texSet, p, i + vec2i(0, 1)));
  let e = f32(texel(texSet, p, i + vec2i(1, 1)));
  return mix(mix(a, b, f.x), mix(c, e, f.x), f.y) / d.maxVal;
}

struct PlaneState {
  a: f32,
  b: f32,
  // Which one is current: 0 none (not decoded yet), 1 A, 2 B.
  which: u32,
  // Whether this pixel's block uses a palette for this plane (decode mode only).
  palette: bool,
}

const PALETTE_BIT = 0x80000000u;

fn planeState(p: u32, local: vec2f, bilinear: bool) -> PlaneState {
  var s: PlaneState;
  let la = local * d.aSize / d.frameSize;
  let lb = local * d.bSize / d.frameSize;
  s.a = sampleSet(0u, p, la, bilinear);
  s.b = sampleSet(1u, p, lb, bilinear);
  if (d.mode == 0u) {
    let cell = vec2i(floor(la * planeScale(p))) >> vec2u(2);
    let o = orderAt(p, cell);
    // The prediction step's top bit marks palette cells.
    s.palette = (o.x & PALETTE_BIT) != 0u;
    let predStep = o.x & ~PALETTE_BIT;
    if (g.cursor < predStep) {
      s.which = 0u;
    } else if (g.cursor < o.y) {
      s.which = 1u;
    } else {
      s.which = 2u;
    }
  } else if (d.mode == 1u) {
    s.which = select(1u, 2u, local.y < d.wipeY);
  } else {
    s.which = 2u;
  }
  return s;
}

fn current(s: PlaneState) -> f32 {
  return select(s.a, s.b, s.which == 2u);
}

// A plane's value in the given view: the prediction views show A for the
// selected kind of block, and `excluded` for the other.
fn predValue(s: PlaneState, view: u32, excluded: f32) -> f32 {
  if (view != 4u && view != 7u && view != 8u) {
    return current(s);
  }
  let shown = view == 8u || (view == 7u) == s.palette;
  return select(excluded, s.a, shown);
}

@fragment
fn fs_frame(@builtin(position) frag: vec4f) -> @location(0) vec4f {
  let disp = deviceToDisplay(frag.xy);
  if (any(disp < vec2f(0)) || any(disp >= g.displaySize)) {
    discard;
  }
  let dec = affine(g.dispToDec0, g.dispToDec1, disp);
  let local = dec - d.frameOffset;
  if (any(local < vec2f(0)) || any(local >= d.frameSize)) {
    discard;
  }
  let bilinear = (g.flags & 1u) != 0u;
  let ys = planeState(0u, local, false);
  if (ys.which == 0u) {
    discard;
  }
  let view = g.planeView;
  if (view == 5u) {
    // Residual: reconstruction − prediction, on luma, around mid grey.
    let shown = select(0.0, ys.b - ys.a, ys.which == 2u);
    return vec4f(vec3f(0.5 + shown), 1);
  }
  if (view == 6u) {
    // Filter change: everything the filters so far have changed, on luma.
    // Nothing has been filtered while the tiles are decoding.
    if (d.mode == 0u) {
      return vec4f(0, 0, 0, 1);
    }
    let size = vec2i(textureDimensions(reconY));
    let rp = vec2i(floor(local * vec2f(size) / d.frameSize));
    let recon = f32(textureLoad(reconY, clamp(rp, vec2i(0), size - 1), 0).r) / d.maxVal;
    // Filters move pixels by only a few levels, so the change is amplified to be visible.
    return vec4f(vec3f(abs(current(ys) - recon) * 8), 1);
  }
  var y = predValue(ys, view, 0.5);
  if (d.isAlpha != 0u) {
    // Alpha is shown as coded: it doesn't go through the colour's range or matrix.
    return vec4f(vec3f(y), 1);
  }
  if (d.planes == 1u) {
    let grey = y * g.yuvRange.x + g.yuvRange.y;
    return vec4f(vec3f(clamp(grey, 0, 1)), 1);
  }
  let us = planeState(1u, local, bilinear);
  let vs = planeState(2u, local, bilinear);
  // Chroma that isn't decoded yet shows as neutral grey.
  let neutral = -g.yuvRange.w / g.yuvRange.z;
  var u = predValue(us, view, neutral);
  var v = predValue(vs, view, neutral);
  if (us.which == 0u) { u = neutral; }
  if (vs.which == 0u) { v = neutral; }
  if (view == 1u) {
    let m = g.planeMask;
    // A single plane is shown as coded, in grey.
    if (m == 1u) {
      return vec4f(vec3f(clamp(y * g.yuvRange.x + g.yuvRange.y, 0, 1)), 1);
    }
    if (m == 2u || m == 4u) {
      let c = select(v, u, m == 2u) * g.yuvRange.z + g.yuvRange.w;
      return vec4f(vec3f(clamp(0.5 + c, 0, 1)), 1);
    }
    // A combination is shown in colour, with the other planes neutral (mid
    // grey luma, zero chroma).
    if ((m & 1u) == 0u) { y = (0.5 - g.yuvRange.y) / g.yuvRange.x; }
    if ((m & 2u) == 0u) { u = neutral; }
    if ((m & 4u) == 0u) { v = neutral; }
  }
  var rgb = toDisplayRgb(vec3f(y, u, v));
  if ((g.flags & 2u) != 0u && d.hasAlpha != 0u) {
    let ap = local * d.alphaSize / d.frameSize;
    let a = f32(textureLoad(alphaTex, clamp(vec2i(floor(ap)), vec2i(0), vec2i(d.alphaSize) - 1), 0).r) / d.alphaMax;
    rgb = mix(checker(disp), rgb, a);
  }
  return vec4f(rgb, 1);
}

// --- Overlays: instanced rects and lines, in decoded coordinates.

struct Inst {
  r: vec4f,
  colour: u32,
  step: u32,
  kind: u32, // 0 fill, 1 outline, 2 line
  width: f32,
}

struct OverlayParams {
  minStep: u32,
  maxStep: u32,
  // Instances whose step is the cursor's are drawn brighter.
  pad: vec2u,
}

@group(1) @binding(0) var<storage, read> insts: array<Inst>;
@group(1) @binding(1) var<uniform> op: OverlayParams;

fn toDevice(dec: vec2f) -> vec2f {
  return affine(g.decToDisp0, g.decToDisp1, dec) * g.viewScale + g.viewOffset;
}

fn toClip(dev: vec2f) -> vec4f {
  return vec4f(dev / g.canvasSize * vec2f(2, -2) + vec2f(-1, 1), 0, 1);
}

fn unpack(c: u32) -> vec4f {
  return vec4f(f32(c & 255u), f32((c >> 8u) & 255u), f32((c >> 16u) & 255u), f32(c >> 24u)) / 255;
}

@vertex
fn vs_overlay(@builtin(vertex_index) vi: u32, @builtin(instance_index) ii: u32) -> VOut {
  var o: VOut;
  let inst = insts[ii];
  if (inst.step > g.cursor || inst.step < op.minStep || inst.step > op.maxStep) {
    o.pos = vec4f(2, 2, 2, 1);
    return o;
  }
  var corners = array<vec2f, 6>(vec2f(0, 0), vec2f(1, 0), vec2f(0, 1), vec2f(0, 1), vec2f(1, 0), vec2f(1, 1));
  let c = corners[vi];
  let w = inst.width * g.dpr;
  o.colour = unpack(inst.colour);
  o.kind = inst.kind;
  o.width = w;
  if (inst.kind == 2u) {
    let p0 = toDevice(inst.r.xy);
    let p1 = toDevice(inst.r.zw);
    var dir = p1 - p0;
    let len = length(dir);
    dir = select(vec2f(1, 0), dir / len, len > 1e-4);
    let n = vec2f(-dir.y, dir.x);
    let p = mix(p0, p1, c.x) + n * (c.y - 0.5) * w;
    o.pos = toClip(p);
    return o;
  }
  let a = toDevice(inst.r.xy);
  let b = toDevice(inst.r.zw);
  let lo = min(a, b);
  let hi = max(a, b);
  let pad = select(0.0, w * 0.5, inst.kind == 1u);
  let size = hi - lo + 2 * pad;
  let p = lo - pad + c * size;
  o.local = c * size;
  o.rectSize = size;
  o.pos = toClip(p);
  return o;
}

@fragment
fn fs_overlay(v: VOut) -> @location(0) vec4f {
  if (v.kind == 1u) {
    let e = min(v.local, v.rectSize - v.local);
    if (min(e.x, e.y) > v.width) {
      discard;
    }
  }
  return vec4f(v.colour.rgb * v.colour.a, v.colour.a);
}
