/** Short explanations of each stage, for curious web developers. */
import type { ComposeOp, StageKind } from './timeline.ts';

const AV1 = 'https://aomediacodec.github.io/av1-spec/';
const AVIF = 'https://aomediacodec.github.io/av1-avif/';

export interface Explanation {
  title: string;
  paragraphs: string[];
  links: [string, string][];
}

export const STAGE_EXPLANATIONS: Record<StageKind, Explanation> = {
  container: {
    title: 'The container',
    paragraphs: [
      'An AVIF file is a HEIF file: a tree of “boxes”, each with a size and a four-letter type. The boxes describe the image items (the coded images, plus things like Exif data), their properties (size, colour, rotation…), and where their data lives in the file.',
      'None of this is image data yet. It’s the map the decoder uses to find the AV1 data, and to work out what to do with the result. In a small image, it can be a surprising share of the file.',
    ],
    links: [
      ['AVIF specification', AVIF],
      ['HEIF items and properties', `${AVIF}#image-item-and-properties`],
    ],
  },
  headers: {
    title: 'AV1 headers',
    paragraphs: [
      'The item’s data is a sequence of OBUs (open bitstream units). The sequence header gives the profile, bit depth, chroma subsampling and colour config. The frame header gives the quantiser, the loop filter, CDEF and restoration settings, and the tile layout.',
      'Headers are plain bits, read with a simple bit reader, so each field costs a whole number of bits. Everything after them is entropy coded.',
    ],
    links: [
      ['OBU syntax', `${AV1}#obu-syntax`],
      ['Sequence header', `${AV1}#sequence-header-obu-syntax`],
      ['Frame header', `${AV1}#frame-header-obu-syntax`],
    ],
  },
  tiles: {
    title: 'Decoding the tiles',
    paragraphs: [
      'This is where most of the bytes go. The image is split into superblocks (64×64 or 128×128), and each one is recursively partitioned into coding blocks. For each block, the decoder reads how to predict it (a mode), then the residual: the difference between the prediction and the real image, as transform coefficients.',
      'Intra prediction builds each block from already-decoded pixels above and to the left, so blocks are decoded in order and each depends on its neighbours. The prediction is drawn first, then the residual is added to give the reconstruction.',
      'Symbols are read with an arithmetic decoder that adapts as it goes, so a symbol can cost a fraction of a bit when it’s predictable, or many bits when it’s surprising.',
    ],
    links: [
      ['Tile group syntax', `${AV1}#tile-group-obu-syntax`],
      ['Intra prediction', `${AV1}#intra-prediction-process`],
      ['Symbol decoding', `${AV1}#symbol-decoding-process`],
    ],
  },
  'deblock-v': {
    title: 'Deblocking: vertical edges',
    paragraphs: [
      'Coding blocks are predicted and quantised separately, so their edges can show as visible steps. The deblocking filter smooths across transform edges where the step looks like a coding artefact rather than real detail.',
      'Vertical edges are filtered first, across the whole frame, then horizontal edges. The filter length (4, 6, 8 or 14 pixels) depends on the transform sizes either side.',
    ],
    links: [['Loop filter process', `${AV1}#loop-filter-process`]],
  },
  'deblock-h': {
    title: 'Deblocking: horizontal edges',
    paragraphs: [
      'The same filter again, on horizontal edges, using the vertically-filtered image as input.',
      'Try the Filter change view to see what deblocking changed: the changes are small, and mostly along block edges.',
    ],
    links: [['Loop filter process', `${AV1}#loop-filter-process`]],
  },
  cdef: {
    title: 'CDEF',
    paragraphs: [
      'The constrained directional enhancement filter removes ringing around edges. For each 8×8 block, it finds the dominant direction of the content, then filters along that direction (primary) and across it (secondary), without blurring the edge itself.',
      'The encoder picks a strength per 64×64 area, from a small set signalled in the frame header.',
    ],
    links: [['CDEF process', `${AV1}#cdef-process`]],
  },
  superres: {
    title: 'Super-resolution',
    paragraphs: [
      'The frame was coded at a reduced width, and is now upscaled horizontally to its full width. This trades detail for bits, before loop restoration cleans up the result.',
    ],
    links: [['Upscaling process', `${AV1}#upscaling-process`]],
  },
  lr: {
    title: 'Loop restoration',
    paragraphs: [
      'The frame is split into restoration units, and each one can use a Wiener filter or a self-guided filter, with coefficients signalled in the tile data. It’s the last of the in-loop filters, and recovers detail lost to quantisation.',
    ],
    links: [['Loop restoration process', `${AV1}#loop-restoration-process`]],
  },
  grain: {
    title: 'Film grain',
    paragraphs: [
      'Grain is hard to compress, so the encoder can remove it, and send parameters to synthesise similar grain after decoding. The grain is generated from a pseudo-random template and scaled by a function of brightness.',
    ],
    links: [['Film grain synthesis', `${AV1}#film-grain-synthesis-process`]],
  },
  compose: {
    title: 'The final image',
    paragraphs: [
      'The decoded planes are turned into the image the browser shows: chroma is upsampled, YUV is converted to RGB, alpha is applied, and the container’s crop, rotation and mirroring are applied in that order.',
    ],
    links: [
      ['Transformative properties', `${AVIF}#transformative-properties`],
      ['Colour config', `${AV1}#color-config-semantics`],
    ],
  },
};

export const COMPOSE_EXPLANATIONS: Record<ComposeOp, string> = {
  upsample:
    'Chroma (U and V) was stored at reduced resolution. It’s upsampled to the luma size. The AVIF spec doesn’t say how, so browsers differ: this uses bilinear filtering.',
  'yuv-rgb':
    'Y, U and V are converted to RGB using the matrix coefficients and range from the colour info. Before this step, the image is still drawn as RGB so you can see it, but this is the point where the decoder does it.',
  alpha: 'The alpha item is decoded separately, as a monochrome AV1 image, and applied to the colour image.',
  clap: 'The clean aperture property crops the image.',
  irot: 'The image is rotated anti-clockwise, in steps of 90°.',
  imir: 'The image is mirrored.',
};
