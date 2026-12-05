/** Colour maths for YUV → RGB and display. */
import { siteInfo } from '../decode/names.ts';
import { F, RB, V, W } from '../decode/trace-layout.ts';
import type { TraceResult } from '../decode/trace-protocol.ts';

export interface ColourInfo {
  primaries: number;
  transfer: number;
  matrix: number;
  fullRange: boolean;
  bitDepth: number;
}

/** Kr, Kb for a CICP matrix. Unspecified falls back to BT.601, as libavif does. */
function krkb(matrix: number): [number, number] {
  switch (matrix) {
    case 1:
      return [0.2126, 0.0722];
    case 4:
      return [0.3, 0.11];
    case 5:
    case 6:
      return [0.299, 0.114];
    case 7:
      return [0.212, 0.087];
    case 9:
    case 10:
      return [0.2627, 0.0593];
    default:
      return [0.299, 0.114];
  }
}

/**
 * The YUV → RGB matrix (rows for R, G, B; applied to Y, U, V after range
 * expansion), and the range expansion as [yScale, yOffset, cScale, cOffset]
 * on normalised (0–1) values, giving Y in 0–1 and chroma in −½–½.
 */
export function yuvToRgb(info: ColourInfo): { rows: number[][]; range: number[]; identity: boolean; ycgco: boolean } {
  const max = (1 << info.bitDepth) - 1;
  const shift = 1 << (info.bitDepth - 8);
  // Chroma is centred on zero, so the matrix can apply to it directly.
  const range = info.fullRange
    ? [1, 0, 1, -(1 << (info.bitDepth - 1)) / max]
    : // Limited range: Y in 16–235, chroma in 16–240 around 128 (scaled by bit depth).
      [max / (219 * shift), -16 / 219, max / (224 * shift), -128 / 224];
  if (info.matrix === 0) return { rows: [], range, identity: true, ycgco: false };
  if (info.matrix === 8) return { rows: [], range, identity: false, ycgco: true };
  const [kr, kb] = krkb(info.matrix);
  const kg = 1 - kr - kb;
  const rows = [
    [1, 0, 2 * (1 - kr)],
    [1, (-2 * kb * (1 - kb)) / kg, (-2 * kr * (1 - kr)) / kg],
    [1, 2 * (1 - kb), 0],
  ];
  return { rows, range, identity: false, ycgco: false };
}

/**
 * One pixel to display RGB (0–1, clamped), from normalised (0–1) Y, U, V as
 * stored; pass null chroma for monochrome. For small previews done in JS.
 */
export function pixelRgb(m: ReturnType<typeof yuvToRgb>, y: number, u: number | null, v: number | null): number[] {
  const { rows, range, identity, ycgco } = m;
  let rgb: number[];
  if (u === null || v === null) {
    const Y = y * range[0] + range[1];
    rgb = [Y, Y, Y];
  } else if (identity) {
    rgb = [v, y, u];
  } else {
    const Y = y * range[0] + range[1];
    const U = u * range[2] + range[3];
    const V = v * range[2] + range[3];
    rgb = ycgco ? [Y - U + V, Y + U, Y - U - V] : rows.map((row) => row[0] * Y + row[1] * U + row[2] * V);
  }
  return rgb.map((c) => Math.max(0, Math.min(1, c)));
}

type Mat3 = number[][];

function mul(a: Mat3, b: Mat3): Mat3 {
  return a.map((row) => [0, 1, 2].map((j) => row[0] * b[0][j] + row[1] * b[1][j] + row[2] * b[2][j]));
}

function inv(m: Mat3): Mat3 {
  const [a, b, c] = m[0];
  const [d, e, f] = m[1];
  const [g, h, i] = m[2];
  const A = e * i - f * h;
  const B = -(d * i - f * g);
  const C = d * h - e * g;
  const det = a * A + b * B + c * C;
  return [
    [A / det, -(b * i - c * h) / det, (b * f - c * e) / det],
    [B / det, (a * i - c * g) / det, -(a * f - c * d) / det],
    [C / det, -(a * h - b * g) / det, (a * e - b * d) / det],
  ];
}

/** RGB → XYZ for primaries given as xy chromaticities and a white point. */
function rgbToXyz(p: number[][], w: number[]): Mat3 {
  const xyz = p.map(([x, y]) => [x / y, 1, (1 - x - y) / y]);
  const m = [0, 1, 2].map((r) => [xyz[0][r], xyz[1][r], xyz[2][r]]);
  const W = [w[0] / w[1], 1, (1 - w[0] - w[1]) / w[1]];
  const im = inv(m);
  const s = [0, 1, 2].map((r) => im[r][0] * W[0] + im[r][1] * W[1] + im[r][2] * W[2]);
  return m.map((row) => row.map((v, j) => v * s[j]));
}

const D65 = [0.3127, 0.329];
const PRIMARIES: Record<string, number[][]> = {
  srgb: [
    [0.64, 0.33],
    [0.3, 0.6],
    [0.15, 0.06],
  ],
  p3: [
    [0.68, 0.32],
    [0.265, 0.69],
    [0.15, 0.06],
  ],
  bt2020: [
    [0.708, 0.292],
    [0.17, 0.797],
    [0.131, 0.046],
  ],
};

export type CanvasSpace = 'srgb' | 'display-p3';

export function sourceGamut(primaries: number): 'srgb' | 'p3' | 'bt2020' {
  if (primaries === 9) return 'bt2020';
  if (primaries === 11 || primaries === 12) return 'p3';
  return 'srgb';
}

export function canvasSpaceFor(primaries: number): CanvasSpace {
  return sourceGamut(primaries) === 'srgb' ? 'srgb' : 'display-p3';
}

/** Linear-light conversion from the image's primaries to the canvas's. */
export function gamutMatrix(primaries: number, canvas: CanvasSpace): Mat3 {
  const src = PRIMARIES[sourceGamut(primaries)];
  const dst = PRIMARIES[canvas === 'srgb' ? 'srgb' : 'p3'];
  return mul(inv(rgbToXyz(dst, D65)), rgbToXyz(src, D65));
}

export function isHdr(transfer: number) {
  return transfer === 16 || transfer === 18;
}

/**
 * The colour info used for display: the container's nclx colr if there is
 * one, otherwise the AV1 sequence header's colour config.
 */
export function colourInfoFrom(
  colr: { primaries?: number; transfer?: number; matrix?: number; fullRange?: boolean } | undefined,
  header: Map<string, number>,
  bitDepth: number,
): ColourInfo {
  const pick = (a: number | undefined, b: number | undefined, fallback: number) =>
    a !== undefined && a !== 2 ? a : b !== undefined && b !== 2 ? b : fallback;
  return {
    primaries: pick(colr?.primaries, header.get('color_primaries'), 1),
    transfer: pick(colr?.transfer, header.get('transfer_characteristics'), 13),
    matrix: pick(colr?.matrix, header.get('matrix_coefficients'), 6),
    fullRange: colr?.fullRange ?? header.get('color_range') === 1,
    bitDepth,
  };
}

/** The colour info of a file's colour image. */
export function colourInfo(res: TraceResult): ColourInfo {
  const colourImage = Math.max(0, res.timeline.sections.findIndex((s) => s.coded.role === 'colour'));
  const trace = res.traces[colourImage];
  const header = new Map<string, number>();
  const rb = trace.arrays[V.RB];
  for (let i = 0; i < rb.length; i += W.RB) {
    const info = siteInfo(trace.sites[rb[i + RB.SITE]]);
    if (info.category === 'sequence' && !header.has(info.name)) header.set(info.name, rb[i + RB.VALUE]);
  }
  const bitDepth = trace.arrays[V.FRAME][F.BIT_DEPTH] || 8;
  const colr = res.avif.props.colr;
  const info = colourInfoFrom(colr, header, bitDepth);
  // libaom implies full range for identity (RGB) coding without reading it.
  if (info.matrix === 0 && !colr) info.fullRange = true;
  return info;
}
