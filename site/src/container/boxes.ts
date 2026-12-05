/**
 * ISOBMFF / HEIF box parsing. Every box records its byte range and its fields,
 * so the box tree can be shown alongside the bytes.
 */
import { type Field, FieldReader } from './reader.ts';

export interface Box {
  type: string;
  /** Absolute byte range of the whole box, including its header. */
  start: number;
  end: number;
  headerSize: number;
  fields: Field[];
  children: Box[];
  /** Parsed contents, for boxes the app understands. */
  parsed?: unknown;
  /** Set when the box couldn't be parsed. */
  error?: string;
}

/** Boxes that only contain other boxes (after an optional header). */
const CONTAINERS = new Set([
  'moov',
  'trak',
  'mdia',
  'minf',
  'stbl',
  'dinf',
  'edts',
  'udta',
  'iprp',
  'ipco',
  'grpl',
  'meco',
  'mere',
]);

export interface FullBoxHeader {
  version: number;
  flags: number;
}

function fullBox(r: FieldReader): FullBoxHeader {
  const version = r.u8('version');
  const flags = r.u24('flags', (v) => `0x${v.toString(16).padStart(6, '0')}`);
  return { version, flags };
}

/** Parses the boxes in `bytes` (which start at absolute offset `base`). */
export function parseBoxes(bytes: Uint8Array, base: number, parentType?: string): Box[] {
  const boxes: Box[] = [];
  let pos = 0;
  while (pos + 8 <= bytes.length) {
    const r = new FieldReader(bytes, base);
    r.pos = pos;
    let size = r.u32('size');
    const type = r.fourcc('type');
    if (size === 1) size = r.u64('largesize');
    else if (size === 0) size = bytes.length - pos;
    if (type === 'uuid') r.bytesField('usertype', 16);
    const headerSize = r.pos - pos;
    if (size < headerSize || pos + size > bytes.length) {
      boxes.push({
        type,
        start: base + pos,
        end: base + bytes.length,
        headerSize,
        fields: r.fields,
        children: [],
        error: 'Box size runs past the end of its parent',
      });
      break;
    }
    const content = bytes.subarray(pos + headerSize, pos + size);
    const box: Box = { type, start: base + pos, end: base + pos + size, headerSize, fields: r.fields, children: [] };
    try {
      parseContent(box, content, base + pos + headerSize, parentType);
    } catch (e) {
      box.error = e instanceof Error ? e.message : String(e);
    }
    boxes.push(box);
    pos += size;
  }
  return boxes;
}

function parseContent(box: Box, content: Uint8Array, base: number, parentType?: string) {
  const r = new FieldReader(content, base);
  const done = () => box.fields.push(...r.fields);
  const children = (from: number) => {
    box.children = parseBoxes(content.subarray(from), base + from, box.type);
  };

  if (CONTAINERS.has(box.type)) {
    children(0);
    return;
  }

  // Inside ipco every box is a property; inside iref every box is a reference
  // list; inside iinf every box is an infe.
  if (parentType === 'iref') {
    box.parsed = parseRefs(r, box.type);
    done();
    return;
  }

  const parser = PARSERS[box.type];
  if (parser) {
    box.parsed = parser(r, box, (from) => children(from));
    done();
  }
}

type Parser = (r: FieldReader, box: Box, children: (from: number) => void) => unknown;

export interface IrefEntry {
  type: string;
  from: number;
  to: number[];
}

// The iref version (which sets the item ID size) is passed down by parseIref.
let irefVersion = 0;

function parseRefs(r: FieldReader, type: string): IrefEntry {
  const idSize = irefVersion === 0 ? 16 : 32;
  const from = r.bits('from_item_ID', idSize);
  const count = r.u16('reference_count');
  const to: number[] = [];
  for (let i = 0; i < count; i++) to.push(r.bits(`to_item_ID[${i}]`, idSize));
  return { type, from, to };
}

export interface IlocItem {
  id: number;
  constructionMethod: number;
  dataReferenceIndex: number;
  baseOffset: number;
  extents: { index: number; offset: number; length: number }[];
}

export interface InfeEntry {
  id: number;
  protectionIndex: number;
  type: string;
  name: string;
  contentType?: string;
  hidden: boolean;
}

export interface IpmaEntry {
  id: number;
  associations: { essential: boolean; index: number }[];
}

export interface Av1C {
  seqProfile: number;
  seqLevelIdx0: number;
  seqTier0: number;
  highBitdepth: number;
  twelveBit: number;
  monochrome: number;
  chromaSubsamplingX: number;
  chromaSubsamplingY: number;
  chromaSamplePosition: number;
  configObus: Uint8Array;
}

export interface Colr {
  colourType: string;
  primaries?: number;
  transfer?: number;
  matrix?: number;
  fullRange?: boolean;
  icc?: Uint8Array;
}

export interface Clap {
  widthN: number;
  widthD: number;
  heightN: number;
  heightD: number;
  horizOffN: number;
  horizOffD: number;
  vertOffN: number;
  vertOffD: number;
}

const PARSERS: Record<string, Parser> = {
  ftyp(r) {
    const major = r.fourcc('major_brand');
    const minor = r.u32('minor_version');
    const compatible: string[] = [];
    let i = 0;
    while (r.remaining >= 4) compatible.push(r.fourcc(`compatible_brands[${i++}]`));
    return { major, minor, compatible };
  },
  meta(r, _box, children) {
    // Apple's QuickTime 'meta' has no FullBox header; HEIF's does. Detect by
    // the next four bytes looking like a box type.
    const looksLikeBox = r.remaining >= 8 && /^[a-z]{4}$/.test(String.fromCharCode(...r.bytes.subarray(4, 8)));
    if (!looksLikeBox) fullBox(r);
    children(r.pos);
  },
  hdlr(r) {
    fullBox(r);
    r.u32('pre_defined');
    const handler = r.fourcc('handler_type');
    r.bytesField('reserved', 12);
    const name = r.remaining ? r.cstring('name') : '';
    return { handler, name };
  },
  pitm(r) {
    const { version } = fullBox(r);
    return { id: r.bits('item_ID', version === 0 ? 16 : 32) };
  },
  iloc(r) {
    const { version } = fullBox(r);
    const offsetSize = r.bits('offset_size', 4);
    const lengthSize = r.bits('length_size', 4);
    const baseOffsetSize = r.bits('base_offset_size', 4);
    const indexSize = version === 1 || version === 2 ? r.bits('index_size', 4) : (r.bits('reserved', 4), 0);
    const count = version < 2 ? r.u16('item_count') : r.u32('item_count');
    const items: IlocItem[] = [];
    for (let i = 0; i < count; i++) {
      const id = version < 2 ? r.u16(`[${i}] item_ID`) : r.u32(`[${i}] item_ID`);
      let constructionMethod = 0;
      if (version === 1 || version === 2) {
        r.bits(`[${i}] reserved`, 12);
        constructionMethod = r.bits(`[${i}] construction_method`, 4);
      }
      const dataReferenceIndex = r.u16(`[${i}] data_reference_index`);
      const baseOffset = r.uN(`[${i}] base_offset`, baseOffsetSize);
      const extentCount = r.u16(`[${i}] extent_count`);
      const extents = [];
      for (let e = 0; e < extentCount; e++) {
        const index = indexSize ? r.uN(`[${i}] extent_index[${e}]`, indexSize) : 0;
        const offset = r.uN(`[${i}] extent_offset[${e}]`, offsetSize);
        const length = r.uN(`[${i}] extent_length[${e}]`, lengthSize);
        extents.push({ index, offset, length });
      }
      items.push({ id, constructionMethod, dataReferenceIndex, baseOffset, extents });
    }
    return items;
  },
  iinf(r, _box, children) {
    const { version } = fullBox(r);
    if (version === 0) r.u16('entry_count');
    else r.u32('entry_count');
    children(r.pos);
  },
  infe(r): InfeEntry {
    const { version, flags } = fullBox(r);
    if (version < 2) {
      const id = r.u16('item_ID');
      const protectionIndex = r.u16('item_protection_index');
      const name = r.cstring('item_name');
      return { id, protectionIndex, type: '', name, hidden: false };
    }
    const id = version === 2 ? r.u16('item_ID') : r.u32('item_ID');
    const protectionIndex = r.u16('item_protection_index');
    const type = r.fourcc('item_type');
    const name = r.remaining ? r.cstring('item_name') : '';
    let contentType: string | undefined;
    if (type === 'mime' && r.remaining) {
      contentType = r.cstring('content_type');
      if (r.remaining) r.cstring('content_encoding');
    } else if (type === 'uri ' && r.remaining) {
      r.cstring('item_uri_type');
    }
    return { id, protectionIndex, type, name, contentType, hidden: (flags & 1) === 1 };
  },
  iref(r, box) {
    const { version } = fullBox(r);
    irefVersion = version;
    box.children = parseBoxes(r.bytes.subarray(r.pos), r.base + r.pos, 'iref');
    return box.children.map((c) => c.parsed as IrefEntry);
  },
  ipma(r) {
    const { version, flags } = fullBox(r);
    const count = r.u32('entry_count');
    const entries: IpmaEntry[] = [];
    for (let i = 0; i < count; i++) {
      const id = version < 1 ? r.u16(`[${i}] item_ID`) : r.u32(`[${i}] item_ID`);
      const n = r.u8(`[${i}] association_count`);
      const associations = [];
      for (let a = 0; a < n; a++) {
        const essential = r.bits(`[${i}] essential[${a}]`, 1) === 1;
        const index = r.bits(`[${i}] property_index[${a}]`, flags & 1 ? 15 : 7);
        associations.push({ essential, index });
      }
      entries.push({ id, associations });
    }
    return entries;
  },
  idat(r) {
    return { offset: r.absPos, length: r.remaining };
  },
  mdat(r) {
    return { offset: r.absPos, length: r.remaining };
  },
  free() {
    return {};
  },
  skip() {
    return {};
  },

  // Item properties.
  ispe(r) {
    fullBox(r);
    return { width: r.u32('image_width'), height: r.u32('image_height') };
  },
  pixi(r) {
    fullBox(r);
    const n = r.u8('num_channels');
    const bits = [];
    for (let i = 0; i < n; i++) bits.push(r.u8(`bits_per_channel[${i}]`));
    return { bitsPerChannel: bits };
  },
  av1C(r): Av1C {
    r.bits('marker', 1);
    r.bits('version', 7);
    const seqProfile = r.bits('seq_profile', 3);
    const seqLevelIdx0 = r.bits('seq_level_idx_0', 5);
    const seqTier0 = r.bits('seq_tier_0', 1);
    const highBitdepth = r.bits('high_bitdepth', 1);
    const twelveBit = r.bits('twelve_bit', 1);
    const monochrome = r.bits('monochrome', 1);
    const chromaSubsamplingX = r.bits('chroma_subsampling_x', 1);
    const chromaSubsamplingY = r.bits('chroma_subsampling_y', 1);
    const chromaSamplePosition = r.bits('chroma_sample_position', 2);
    r.bits('reserved', 3);
    const delayPresent = r.bits('initial_presentation_delay_present', 1);
    r.bits(delayPresent ? 'initial_presentation_delay_minus_one' : 'reserved', 4);
    const configObus = r.remaining ? r.bytesField('configOBUs', r.remaining) : new Uint8Array();
    return {
      seqProfile,
      seqLevelIdx0,
      seqTier0,
      highBitdepth,
      twelveBit,
      monochrome,
      chromaSubsamplingX,
      chromaSubsamplingY,
      chromaSamplePosition,
      configObus,
    };
  },
  colr(r): Colr {
    const colourType = r.fourcc('colour_type');
    if (colourType === 'nclx') {
      const primaries = r.u16('colour_primaries');
      const transfer = r.u16('transfer_characteristics');
      const matrix = r.u16('matrix_coefficients');
      const fullRange = r.bits('full_range_flag', 1) === 1;
      r.bits('reserved', 7);
      return { colourType, primaries, transfer, matrix, fullRange };
    }
    if (colourType === 'rICC' || colourType === 'prof') {
      return { colourType, icc: r.bytesField('ICC_profile', r.remaining) };
    }
    return { colourType };
  },
  auxC(r) {
    fullBox(r);
    const auxType = r.cstring('aux_type');
    if (r.remaining) r.bytesField('aux_subtype', r.remaining);
    return { auxType };
  },
  irot(r) {
    r.bits('reserved', 6);
    return { angle: r.bits('angle', 2, (v) => `${v * 90}° anti-clockwise`) };
  },
  imir(r) {
    r.bits('reserved', 7);
    return { axis: r.bits('axis', 1, (v) => (v ? 'left and right swapped' : 'top and bottom swapped')) };
  },
  clap(r): Clap {
    return {
      widthN: r.u32('cleanApertureWidthN'),
      widthD: r.u32('cleanApertureWidthD'),
      heightN: r.u32('cleanApertureHeightN'),
      heightD: r.u32('cleanApertureHeightD'),
      horizOffN: r.i32('horizOffN'),
      horizOffD: r.u32('horizOffD'),
      vertOffN: r.i32('vertOffN'),
      vertOffD: r.u32('vertOffD'),
    };
  },
  pasp(r) {
    return { hSpacing: r.u32('hSpacing'), vSpacing: r.u32('vSpacing') };
  },
  a1op(r) {
    return { opIndex: r.u8('op_index') };
  },
  lsel(r) {
    return { layerId: r.u16('layer_id', (v) => (v === 0xffff ? 'all layers (progressive)' : `layer ${v}`)) };
  },
  a1lx(r) {
    r.bits('reserved', 7);
    const large = r.bits('large_size', 1);
    const sizes = [0, 1, 2].map((i) => r.bits(`layer_size[${i}]`, large ? 32 : 16));
    return { layerSizes: sizes };
  },
  clli(r) {
    return { maxCLL: r.u16('max_content_light_level'), maxPALL: r.u16('max_pic_average_light_level') };
  },
  mdcv(r) {
    const primaries = [0, 1, 2].map((i) => [r.u16(`display_primaries_x[${i}]`), r.u16(`display_primaries_y[${i}]`)]);
    const white = [r.u16('white_point_x'), r.u16('white_point_y')];
    return {
      primaries,
      white,
      maxLuminance: r.u32('max_display_mastering_luminance'),
      minLuminance: r.u32('min_display_mastering_luminance'),
    };
  },

  // Sequences: just enough to find the first frame.
  mvhd(r) {
    fullBox(r);
    return {};
  },
  stsd(r, _box, children) {
    fullBox(r);
    r.u32('entry_count');
    children(r.pos);
  },
  av01(r, _box, children) {
    // VisualSampleEntry: 6 reserved, data_reference_index, then 70 bytes of
    // visual fields, then child boxes (av1C, colr…).
    r.bytesField('reserved', 6);
    r.u16('data_reference_index');
    r.bytesField('pre_defined/reserved', 16);
    const width = r.u16('width');
    const height = r.u16('height');
    r.bytesField('resolution/reserved/frame_count/compressorname/depth/pre_defined', 50);
    children(r.pos);
    return { width, height };
  },
  stsz(r) {
    fullBox(r);
    const sampleSize = r.u32('sample_size');
    const count = r.u32('sample_count');
    const sizes: number[] = [];
    if (sampleSize === 0) {
      // Only the first few are recorded as fields; the rest are skipped.
      for (let i = 0; i < count; i++) sizes.push(i < 16 ? r.u32(`entry_size[${i}]`) : r.rawBits(32));
    }
    return { sampleSize, count, sizes };
  },
  stco(r) {
    fullBox(r);
    const count = r.u32('entry_count');
    const offsets: number[] = [];
    for (let i = 0; i < count; i++) offsets.push(i < 16 ? r.u32(`chunk_offset[${i}]`) : r.rawBits(32));
    return { offsets };
  },
  co64(r) {
    fullBox(r);
    const count = r.u32('entry_count');
    const offsets: number[] = [];
    for (let i = 0; i < count; i++) offsets.push(r.u64(`chunk_offset[${i}]`));
    return { offsets };
  },
};

export function findBox(boxes: Box[], type: string): Box | undefined {
  for (const b of boxes) {
    if (b.type === type) return b;
    const found = findBox(b.children, type);
    if (found) return found;
  }
  return undefined;
}
