/**
 * Builds the AVIF image model from the box tree: items, their properties,
 * references and data, and which items make up the image (colour, alpha,
 * grid cells, gain map).
 */
import {
  type Av1C,
  type Box,
  type Clap,
  type Colr,
  type IlocItem,
  type InfeEntry,
  type IpmaEntry,
  type IrefEntry,
  findBox,
  parseBoxes,
} from './boxes.ts';
import { type Field, FieldReader } from './reader.ts';

export interface Property {
  type: string;
  box: Box;
  essential: boolean;
  parsed: unknown;
}

export interface Extent {
  /** Absolute file offset of the bytes. */
  offset: number;
  length: number;
}

export interface Item {
  id: number;
  type: string;
  name: string;
  hidden: boolean;
  properties: Property[];
  extents: Extent[];
  /** The item's data, with extents concatenated. */
  data: Uint8Array;
  refs: { type: string; to: number[] }[];
  /** Items referring to this one, by reference type. */
  refsFrom: { type: string; from: number }[];
}

export interface Grid {
  rows: number;
  columns: number;
  outputWidth: number;
  outputHeight: number;
  fields: Field[];
}

export interface GainMapMetadata {
  multichannel: boolean;
  useBaseColourSpace: boolean;
  baseHdrHeadroom: number;
  alternateHdrHeadroom: number;
  channels: {
    min: number;
    max: number;
    gamma: number;
    baseOffset: number;
    alternateOffset: number;
  }[];
  fields: Field[];
}

/** One AV1-coded image: the thing the decoder is run on. */
export interface CodedImage {
  item: Item;
  role: 'colour' | 'alpha' | 'gainmap';
  /** For grid cells: position in the grid. */
  cell?: { row: number; column: number };
  av1C?: Av1C;
}

export interface AvifImage {
  bytes: Uint8Array;
  boxes: Box[];
  brands: { major: string; compatible: string[] };
  items: Map<number, Item>;
  primary: Item;
  /** The coded colour images: one, or one per grid cell. */
  colour: CodedImage[];
  alpha: CodedImage[];
  alphaPremultiplied: boolean;
  grid?: Grid;
  alphaGrid?: Grid;
  gainMap?: { item: Item; metadata: GainMapMetadata; images: CodedImage[]; grid?: Grid };
  /** Properties of the primary item, by type. */
  props: {
    width: number;
    height: number;
    colr?: Colr;
    icc?: Uint8Array;
    clap?: Clap;
    irot?: number;
    imir?: number;
    pixi?: number[];
    a1op?: number;
    lsel?: number;
    a1lx?: number[];
    clli?: { maxCLL: number; maxPALL: number };
  };
  /** Set when the file is an image sequence whose first frame is used. */
  sequence?: { frameCount: number };
  /** Set when parsed from an AVIF 1.2 MinimizedImageBox. */
  mini?: Box;
  warnings: string[];
}

const ALPHA_URNS = ['urn:mpeg:mpegB:cicp:systems:auxiliary:alpha', 'urn:mpeg:hevc:2015:auxid:1'];

export class AvifError extends Error {}

export function parseAvif(bytes: Uint8Array): AvifImage {
  const boxes = parseBoxes(bytes, 0);
  const warnings: string[] = [];
  const ftyp = boxes.find((b) => b.type === 'ftyp');
  if (!ftyp) throw new AvifError('Not an AVIF: no ftyp box.');
  const brands = ftyp.parsed as { major: string; compatible: string[] };
  const allBrands = [brands.major, ...brands.compatible];
  if (!allBrands.some((b) => b === 'avif' || b === 'avis' || b === 'avio')) {
    warnings.push(`Brands (${allBrands.join(', ')}) don't include avif.`);
  }

  const miniBox = boxes.find((b) => b.type === 'mini');
  if (miniBox) return parseMini(bytes, boxes, brands, miniBox, warnings);

  const meta = boxes.find((b) => b.type === 'meta');
  if (!meta) {
    const seq = parseSequence(bytes, boxes, brands, warnings);
    if (seq) return seq;
    throw new AvifError('No meta box, and no image sequence.');
  }

  const items = buildItems(bytes, meta, warnings);
  const pitm = findBox(meta.children, 'pitm');
  const primary = pitm ? items.get((pitm.parsed as { id: number }).id) : undefined;
  if (!primary) {
    const seq = parseSequence(bytes, boxes, brands, warnings);
    if (seq) return seq;
    throw new AvifError('No primary item.');
  }

  const image: AvifImage = {
    bytes,
    boxes,
    brands,
    items,
    primary,
    colour: [],
    alpha: [],
    alphaPremultiplied: false,
    props: { width: 0, height: 0 },
    warnings,
  };

  const { coded, grid } = codedImages(primary, items, 'colour', warnings);
  image.colour = coded;
  image.grid = grid;
  readPrimaryProps(image);

  // Alpha: an auxiliary item (auxl reference to the primary) with an alpha auxC.
  const alphaItem = primary.refsFrom
    .filter((r) => r.type === 'auxl')
    .map((r) => items.get(r.from)!)
    .find((it) => {
      const auxC = prop(it, 'auxC') as { auxType: string } | undefined;
      return auxC && ALPHA_URNS.includes(auxC.auxType);
    });
  if (alphaItem) {
    const a = codedImages(alphaItem, items, 'alpha', warnings);
    image.alpha = a.coded;
    image.alphaGrid = a.grid;
    image.alphaPremultiplied = primary.refs.some((r) => r.type === 'prem' && r.to.includes(alphaItem.id));
  }

  // Gain map: a tmap item whose dimg references are [primary, gain map].
  for (const item of items.values()) {
    if (item.type !== 'tmap') continue;
    const dimg = item.refs.find((r) => r.type === 'dimg');
    if (!dimg || dimg.to[0] !== primary.id || dimg.to.length < 2) continue;
    const gm = items.get(dimg.to[1]);
    if (!gm) continue;
    try {
      const metadata = parseTmap(item.data, item.extents[0]?.offset ?? 0);
      const g = codedImages(gm, items, 'gainmap', warnings);
      image.gainMap = { item, metadata, images: g.coded, grid: g.grid };
    } catch (e) {
      warnings.push(`Couldn't parse the gain map metadata: ${(e as Error).message}`);
    }
  }

  if (moovFirstFrame(bytes, boxes)) image.sequence = { frameCount: sequenceFrameCount(boxes) };
  return image;
}

function prop(item: Item, type: string): unknown {
  return item.properties.find((p) => p.type === type)?.parsed;
}

function buildItems(bytes: Uint8Array, meta: Box, warnings: string[]): Map<number, Item> {
  const items = new Map<number, Item>();
  const iinf = findBox(meta.children, 'iinf');
  for (const infe of iinf?.children ?? []) {
    if (infe.type !== 'infe' || !infe.parsed) continue;
    const e = infe.parsed as InfeEntry;
    items.set(e.id, {
      id: e.id,
      type: e.type,
      name: e.name,
      hidden: e.hidden,
      properties: [],
      extents: [],
      data: new Uint8Array(),
      refs: [],
      refsFrom: [],
    });
  }

  const iprp = findBox(meta.children, 'iprp');
  const ipco = iprp && findBox(iprp.children, 'ipco');
  const ipmas = iprp?.children.filter((b) => b.type === 'ipma') ?? [];
  for (const ipma of ipmas) {
    for (const entry of (ipma.parsed as IpmaEntry[] | undefined) ?? []) {
      const item = items.get(entry.id);
      if (!item) continue;
      for (const a of entry.associations) {
        if (a.index === 0) continue;
        const box = ipco?.children[a.index - 1];
        if (!box) {
          warnings.push(`Item ${entry.id} refers to missing property ${a.index}.`);
          continue;
        }
        item.properties.push({ type: box.type, box, essential: a.essential, parsed: box.parsed });
      }
    }
  }

  const iref = findBox(meta.children, 'iref');
  for (const ref of (iref?.parsed as IrefEntry[] | undefined) ?? []) {
    const from = items.get(ref.from);
    if (!from) continue;
    from.refs.push({ type: ref.type, to: ref.to });
    for (const to of ref.to) items.get(to)?.refsFrom.push({ type: ref.type, from: ref.from });
  }

  const idat = findBox(meta.children, 'idat');
  const idatInfo = idat?.parsed as { offset: number; length: number } | undefined;
  const iloc = findBox(meta.children, 'iloc');
  for (const loc of (iloc?.parsed as IlocItem[] | undefined) ?? []) {
    const item = items.get(loc.id);
    if (!item) continue;
    for (const ext of loc.extents) {
      let offset: number;
      if (loc.constructionMethod === 0) offset = loc.baseOffset + ext.offset;
      else if (loc.constructionMethod === 1 && idatInfo) offset = idatInfo.offset + loc.baseOffset + ext.offset;
      else {
        warnings.push(`Item ${loc.id} uses construction method ${loc.constructionMethod}, which isn't supported.`);
        continue;
      }
      // A length of 0 means "to the end of the file".
      const length = ext.length || bytes.length - offset;
      item.extents.push({ offset, length });
    }
    const total = item.extents.reduce((n, e) => n + e.length, 0);
    const data = new Uint8Array(total);
    let p = 0;
    for (const e of item.extents) {
      data.set(bytes.subarray(e.offset, e.offset + e.length), p);
      p += e.length;
    }
    item.data = data;
  }
  return items;
}

function codedImages(
  item: Item,
  items: Map<number, Item>,
  role: CodedImage['role'],
  warnings: string[],
): { coded: CodedImage[]; grid?: Grid } {
  if (item.type === 'av01') return { coded: [{ item, role, av1C: prop(item, 'av1C') as Av1C }] };
  if (item.type === 'grid') {
    const grid = parseGrid(item.data, item.extents[0]?.offset ?? 0);
    const cells = item.refs.find((r) => r.type === 'dimg')?.to ?? [];
    if (cells.length !== grid.rows * grid.columns) {
      warnings.push(`Grid has ${cells.length} cells, expected ${grid.rows * grid.columns}.`);
    }
    const coded = cells.map((id, i) => {
      const cell = items.get(id)!;
      return {
        item: cell,
        role,
        cell: { row: Math.floor(i / grid.columns), column: i % grid.columns },
        av1C: prop(cell, 'av1C') as Av1C,
      };
    });
    return { coded, grid };
  }
  throw new AvifError(`The ${role} item has type "${item.type}", which isn't supported.`);
}

function parseGrid(data: Uint8Array, base: number): Grid {
  const r = new FieldReader(data, base);
  r.u8('version');
  const flags = r.u8('flags');
  const rows = r.u8('rows_minus_one') + 1;
  const columns = r.u8('columns_minus_one') + 1;
  const size = flags & 1 ? 32 : 16;
  const outputWidth = r.bits('output_width', size);
  const outputHeight = r.bits('output_height', size);
  return { rows, columns, outputWidth, outputHeight, fields: r.fields };
}

function parseTmap(data: Uint8Array, base: number): GainMapMetadata {
  const r = new FieldReader(data, base);
  r.u8('version');
  r.u16('minimum_version');
  r.u16('writer_version');
  const multichannel = r.bits('is_multichannel', 1) === 1;
  const useBaseColourSpace = r.bits('use_base_colour_space', 1) === 1;
  r.bits('reserved', 6);
  const frac = (name: string, signed: boolean) => {
    const n = signed ? r.i32(`${name}_numerator`) : r.u32(`${name}_numerator`);
    const d = r.u32(`${name}_denominator`);
    return d ? n / d : 0;
  };
  const baseHdrHeadroom = frac('base_hdr_headroom', false);
  const alternateHdrHeadroom = frac('alternate_hdr_headroom', false);
  const channels = [];
  for (let c = 0; c < (multichannel ? 3 : 1); c++) {
    channels.push({
      min: frac(`gain_map_min[${c}]`, true),
      max: frac(`gain_map_max[${c}]`, true),
      gamma: frac(`gamma[${c}]`, false),
      baseOffset: frac(`base_offset[${c}]`, true),
      alternateOffset: frac(`alternate_offset[${c}]`, true),
    });
  }
  return { multichannel, useBaseColourSpace, baseHdrHeadroom, alternateHdrHeadroom, channels, fields: r.fields };
}

function readPrimaryProps(image: AvifImage) {
  const p = image.primary;
  const ispe = prop(p, 'ispe') as { width: number; height: number } | undefined;
  if (image.grid) {
    image.props.width = image.grid.outputWidth;
    image.props.height = image.grid.outputHeight;
  } else if (ispe) {
    image.props.width = ispe.width;
    image.props.height = ispe.height;
  } else {
    image.warnings.push('The primary item has no ispe (image size) property.');
  }
  // Colour properties can be on the grid item or on the cells.
  const source = [p, ...image.colour.map((c) => c.item)];
  for (const it of source) {
    for (const pr of it.properties) {
      if (pr.type !== 'colr') continue;
      const c = pr.parsed as Colr;
      if (c.colourType === 'nclx' && !image.props.colr) image.props.colr = c;
      if (c.icc && !image.props.icc) image.props.icc = c.icc;
    }
  }
  image.props.clap = prop(p, 'clap') as Clap | undefined;
  image.props.irot = (prop(p, 'irot') as { angle: number } | undefined)?.angle;
  image.props.imir = (prop(p, 'imir') as { axis: number } | undefined)?.axis;
  image.props.pixi = (prop(p, 'pixi') as { bitsPerChannel: number[] } | undefined)?.bitsPerChannel;
  image.props.a1op = (prop(p, 'a1op') as { opIndex: number } | undefined)?.opIndex;
  image.props.lsel = (prop(p, 'lsel') as { layerId: number } | undefined)?.layerId;
  image.props.a1lx = (prop(p, 'a1lx') as { layerSizes: number[] } | undefined)?.layerSizes;
  image.props.clli = prop(p, 'clli') as AvifImage['props']['clli'];
}

// ---------------------------------------------------------------------------
// Image sequences: the first frame of the first av01 track.

function moovFirstFrame(bytes: Uint8Array, boxes: Box[]): Item | undefined {
  const moov = boxes.find((b) => b.type === 'moov');
  if (!moov) return undefined;
  for (const trak of moov.children.filter((b) => b.type === 'trak')) {
    const av01 = findBox(trak.children, 'av01');
    const stsz = findBox(trak.children, 'stsz')?.parsed as { sampleSize: number; sizes: number[] } | undefined;
    const stco = (findBox(trak.children, 'stco') ?? findBox(trak.children, 'co64'))?.parsed as
      | { offsets: number[] }
      | undefined;
    if (!av01 || !stsz || !stco?.offsets.length) continue;
    const size = stsz.sampleSize || stsz.sizes[0];
    const offset = stco.offsets[0];
    const av1CBox = av01.children.find((b) => b.type === 'av1C');
    const colrBoxes = av01.children.filter((b) => b.type === 'colr');
    const { width, height } = av01.parsed as { width: number; height: number };
    return {
      id: 0,
      type: 'av01',
      name: 'First frame of the sequence',
      hidden: false,
      properties: [
        ...(av1CBox ? [{ type: 'av1C', box: av1CBox, essential: true, parsed: av1CBox.parsed }] : []),
        ...colrBoxes.map((b) => ({ type: 'colr', box: b, essential: false, parsed: b.parsed })),
        {
          type: 'ispe',
          box: av01,
          essential: false,
          parsed: { width, height },
        },
      ],
      extents: [{ offset, length: size }],
      data: bytes.subarray(offset, offset + size),
      refs: [],
      refsFrom: [],
    };
  }
  return undefined;
}

function sequenceFrameCount(boxes: Box[]): number {
  const stsz = findBox(boxes, 'stsz')?.parsed as { count: number } | undefined;
  return stsz?.count ?? 0;
}

function parseSequence(
  bytes: Uint8Array,
  boxes: Box[],
  brands: AvifImage['brands'],
  warnings: string[],
): AvifImage | undefined {
  const item = moovFirstFrame(bytes, boxes);
  if (!item) return undefined;
  const image: AvifImage = {
    bytes,
    boxes,
    brands,
    items: new Map([[0, item]]),
    primary: item,
    colour: [{ item, role: 'colour', av1C: prop(item, 'av1C') as Av1C }],
    alpha: [],
    alphaPremultiplied: false,
    props: { width: 0, height: 0 },
    sequence: { frameCount: sequenceFrameCount(boxes) },
    warnings,
  };
  readPrimaryProps(image);
  warnings.push('This is an image sequence. Only its first frame is traced.');
  return image;
}

// ---------------------------------------------------------------------------
// AVIF 1.2 MinimizedImageBox ('mini'): one bit-packed header that replaces the
// whole meta box. Follows libavif's avifParseMinimizedImageBox.

function parseMini(
  bytes: Uint8Array,
  boxes: Box[],
  brands: AvifImage['brands'],
  box: Box,
  warnings: string[],
): AvifImage {
  const contentStart = box.start + box.headerSize;
  const r = new FieldReader(bytes.subarray(contentStart, box.end), contentStart);
  r.bits('version', 2);
  const explicitCodecTypes = r.bits('explicit_codec_types_flag', 1);
  const floatFlag = r.bits('float_flag', 1);
  const fullRange = r.bits('full_range_flag', 1);
  const hasAlpha = r.bits('alpha_flag', 1);
  const explicitCicp = r.bits('explicit_cicp_flag', 1);
  const hasHdr = r.bits('hdr_flag', 1);
  const hasIcc = r.bits('icc_flag', 1);
  const hasExif = r.bits('exif_flag', 1);
  const hasXmp = r.bits('xmp_flag', 1);
  const chroma = r.bits('chroma_subsampling', 2, (v) => ['4:0:0', '4:2:0', '4:2:2', '4:4:4'][v]);
  const orientation = r.bits('orientation_minus1', 3) + 1;
  const large = r.bits('large_dimensions_flag', 1);
  const width = r.bits('width_minus1', large ? 15 : 7) + 1;
  const height = r.bits('height_minus1', large ? 15 : 7) + 1;
  if (chroma === 1 || chroma === 2) r.bits('chroma_is_horizontally_centered', 1);
  if (chroma === 1) r.bits('chroma_is_vertically_centered', 1);
  if (floatFlag) throw new AvifError('Floating-point mini images are not AVIF.');
  const hbd = r.bits('high_bit_depth_flag', 1);
  const bitDepth = hbd ? r.bits('bit_depth_minus9', 3) + 9 : 8;
  const premultiplied = hasAlpha ? r.bits('alpha_is_premultiplied', 1) : 0;
  let primaries: number, transfer: number, matrix: number;
  if (explicitCicp) {
    primaries = r.u8('colour_primaries');
    transfer = r.u8('transfer_characteristics');
    matrix = chroma !== 0 ? r.u8('matrix_coefficients') : 2;
  } else {
    primaries = hasIcc ? 2 : 1;
    transfer = hasIcc ? 2 : 13;
    matrix = chroma === 0 ? 2 : 6;
  }
  if (explicitCodecTypes) {
    r.bits('infe_type', 32);
    r.bits('codec_config_type', 32);
  }

  let hasGainmap = 0;
  let tmapIcc = 0;
  const hdrProps = (prefix: string) => {
    const clli = r.bits(`${prefix}clli_flag`, 1);
    const mdcv = r.bits(`${prefix}mdcv_flag`, 1);
    const cclv = r.bits(`${prefix}cclv_flag`, 1);
    const amve = r.bits(`${prefix}amve_flag`, 1);
    const reve = r.bits(`${prefix}reve_flag`, 1);
    const ndwt = r.bits(`${prefix}ndwt_flag`, 1);
    if (clli) {
      r.u16(`${prefix}max_content_light_level`);
      r.u16(`${prefix}max_pic_average_light_level`);
    }
    if (mdcv) {
      for (let c = 0; c < 3; c++) {
        r.u16(`${prefix}display_primaries_x[${c}]`);
        r.u16(`${prefix}display_primaries_y[${c}]`);
      }
      r.u16(`${prefix}white_point_x`);
      r.u16(`${prefix}white_point_y`);
      r.u32(`${prefix}max_display_mastering_luminance`);
      r.u32(`${prefix}min_display_mastering_luminance`);
    }
    if (cclv) {
      r.bits(`${prefix}ccv_cancel_flag`, 1);
      r.bits(`${prefix}ccv_persistence_flag`, 1);
      const prim = r.bits(`${prefix}ccv_primaries_present_flag`, 1);
      const minL = r.bits(`${prefix}ccv_min_luminance_value_present_flag`, 1);
      const maxL = r.bits(`${prefix}ccv_max_luminance_value_present_flag`, 1);
      const avgL = r.bits(`${prefix}ccv_avg_luminance_value_present_flag`, 1);
      r.bits(`${prefix}reserved`, 2);
      if (prim) {
        for (let c = 0; c < 3; c++) {
          r.i32(`${prefix}ccv_primaries_x[${c}]`);
          r.i32(`${prefix}ccv_primaries_y[${c}]`);
        }
      }
      if (minL) r.u32(`${prefix}ccv_min_luminance_value`);
      if (maxL) r.u32(`${prefix}ccv_max_luminance_value`);
      if (avgL) r.u32(`${prefix}ccv_avg_luminance_value`);
    }
    if (amve) {
      r.u32(`${prefix}ambient_illuminance`);
      r.u16(`${prefix}ambient_light_x`);
      r.u16(`${prefix}ambient_light_y`);
    }
    if (reve) {
      r.u32(`${prefix}surround_luminance`);
      r.u16(`${prefix}surround_light_x`);
      r.u16(`${prefix}surround_light_y`);
      r.u32(`${prefix}periphery_luminance`);
      r.u16(`${prefix}periphery_light_x`);
      r.u16(`${prefix}periphery_light_y`);
    }
    if (ndwt) r.u32(`${prefix}diffuse_white_luminance`);
  };
  if (hasHdr) {
    hasGainmap = r.bits('gainmap_flag', 1);
    if (hasGainmap) {
      r.bits('gainmap_width_minus1', large ? 15 : 7);
      r.bits('gainmap_height_minus1', large ? 15 : 7);
      r.u8('gainmap_matrix_coefficients');
      r.bits('gainmap_full_range_flag', 1);
      const gcs = r.bits('gainmap_chroma_subsampling', 2);
      if (gcs === 1 || gcs === 2) r.bits('gainmap_chroma_is_horizontally_centered', 1);
      if (gcs === 1) r.bits('gainmap_chroma_is_vertically_centered', 1);
      if (r.bits('gainmap_float_flag', 1)) throw new AvifError('Floating-point gain maps are not supported.');
      if (r.bits('gainmap_high_bit_depth_flag', 1)) r.bits('gainmap_bit_depth_minus9', 3);
      tmapIcc = r.bits('tmap_icc_flag', 1);
      if (r.bits('tmap_explicit_cicp_flag', 1)) {
        r.u8('tmap_colour_primaries');
        r.u8('tmap_transfer_characteristics');
        r.u8('tmap_matrix_coefficients');
        r.bits('tmap_full_range_flag', 1);
      }
    }
    hdrProps('');
    if (hasGainmap) hdrProps('tmap_');
  }

  const largeMetadata = hasIcc || hasExif || hasXmp || hasGainmap ? r.bits('large_metadata_flag', 1) : 0;
  const largeCodecConfig = r.bits('large_codec_config_flag', 1);
  const largeItemData = r.bits('large_item_data_flag', 1);
  const md = largeMetadata ? 20 : 10;
  const cc = largeCodecConfig ? 12 : 3;
  const id = largeItemData ? 28 : 15;
  const iccSize = hasIcc ? r.bits('icc_data_size_minus1', md) + 1 : 0;
  const tmapIccSize = hasGainmap && tmapIcc ? r.bits('tmap_icc_data_size_minus1', md) + 1 : 0;
  let gainmapMetadataSize = 0;
  let gainmapDataSize = 0;
  let gainmapConfigSize = 0;
  if (hasGainmap) {
    gainmapMetadataSize = r.bits('gainmap_metadata_size', md);
    gainmapDataSize = r.bits('gainmap_item_data_size', id);
    if (gainmapDataSize) gainmapConfigSize = r.bits('gainmap_item_codec_config_size', cc);
  }
  const mainConfigSize = r.bits('main_item_codec_config_size', cc);
  const mainDataSize = r.bits('main_item_data_size_minus1', id) + 1;
  let alphaDataSize = 0;
  let alphaConfigSize = 0;
  if (hasAlpha) {
    alphaDataSize = r.bits('alpha_item_data_size', id);
    if (alphaDataSize) alphaConfigSize = r.bits('alpha_item_codec_config_size', cc);
  }
  if (hasExif || hasXmp) r.bits('exif_xmp_compressed_flag', 1);
  const exifSize = hasExif ? r.bits('exif_data_size_minus_one', md) + 1 : 0;
  const xmpSize = hasXmp ? r.bits('xmp_data_size_minus_one', md) + 1 : 0;
  r.alignToByte('trailing_bits');

  // Codec configs are 4-byte av1C bodies.
  const av1CAt = (name: string): Av1C => {
    const start = r.pos;
    const sub = parseBoxes(new Uint8Array([0, 0, 0, 12, 0x61, 0x76, 0x31, 0x43, ...r.bytes.subarray(start, start + 4)]), 0);
    r.bytesField(name, 4);
    return sub[0].parsed as Av1C;
  };
  const mainAv1C = av1CAt('main_item_codec_config');
  const alphaAv1C = alphaConfigSize ? av1CAt('alpha_item_codec_config') : mainAv1C;
  if (gainmapConfigSize) av1CAt('gainmap_item_codec_config');

  const chunk = (name: string, size: number): Extent | undefined => {
    if (!size) return undefined;
    const offset = r.absPos;
    r.bytesField(name, size);
    return { offset, length: size };
  };
  const icc = chunk('icc_data', iccSize);
  chunk('tmap_icc_data', tmapIccSize);
  chunk('gainmap_metadata', gainmapMetadataSize);
  const alphaExt = chunk('alpha_item_data', alphaDataSize);
  chunk('gainmap_item_data', gainmapDataSize);
  const mainExt = chunk('main_item_data', mainDataSize)!;
  chunk('exif_data', exifSize);
  chunk('xmp_data', xmpSize);
  box.fields.push(...r.fields);

  const makeItem = (itemId: number, ext: Extent, name: string): Item => ({
    id: itemId,
    type: 'av01',
    name,
    hidden: false,
    properties: [],
    extents: [ext],
    data: bytes.subarray(ext.offset, ext.offset + ext.length),
    refs: [],
    refsFrom: [],
  });
  const primary = makeItem(1, mainExt, 'Colour');
  const items = new Map([[1, primary]]);
  const image: AvifImage = {
    bytes,
    boxes,
    brands,
    items,
    primary,
    colour: [{ item: primary, role: 'colour', av1C: mainAv1C }],
    alpha: [],
    alphaPremultiplied: premultiplied === 1,
    props: {
      width,
      height,
      colr: { colourType: 'nclx', primaries, transfer, matrix, fullRange: fullRange === 1 },
      icc: icc && bytes.subarray(icc.offset, icc.offset + icc.length),
      pixi: Array(chroma === 0 ? 1 : 3).fill(bitDepth),
    },
    mini: box,
    warnings,
  };
  // Orientation (EXIF values 1–8) maps to irot/imir, as in libavif.
  const orient: Record<number, [number | undefined, number | undefined]> = {
    1: [undefined, undefined],
    2: [undefined, 1],
    3: [2, undefined],
    4: [undefined, 0],
    5: [1, 0],
    6: [3, undefined],
    7: [3, 0],
    8: [1, undefined],
  };
  [image.props.irot, image.props.imir] = orient[orientation] ?? [undefined, undefined];
  if (alphaExt) {
    const alpha = makeItem(2, alphaExt, 'Alpha');
    items.set(2, alpha);
    image.alpha = [{ item: alpha, role: 'alpha', av1C: alphaAv1C }];
  }
  if (hasGainmap) warnings.push('This mini image has a gain map, which is shown without its HDR rendition.');
  return image;
}
