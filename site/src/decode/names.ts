/**
 * Turns libaom call sites into names, categories and explanations, using the
 * reading function and the source line (from libaom-sites.json).
 */
import sitesJson from './libaom-sites.json' with { type: 'json' };
import type { Site } from './trace.ts';

const sourceLines = sitesJson as Record<string, string>;

export type Category =
  | 'container'
  | 'obu'
  | 'sequence'
  | 'frame'
  | 'tile-info'
  | 'partition'
  | 'mode'
  | 'palette'
  | 'motion'
  | 'tx'
  | 'coefficients'
  | 'quant'
  | 'filters'
  | 'entropy'
  | 'padding'
  | 'metadata';

export const CATEGORY_LABELS: Record<Category, string> = {
  container: 'Container',
  obu: 'OBU headers',
  sequence: 'Sequence header',
  frame: 'Frame header',
  'tile-info': 'Tile sizes',
  partition: 'Partitioning',
  mode: 'Prediction modes',
  palette: 'Palette',
  motion: 'Motion & block copy',
  tx: 'Transform size & type',
  coefficients: 'Coefficients',
  quant: 'Quantiser changes',
  filters: 'Filter parameters',
  entropy: 'Entropy coder overhead',
  padding: 'Padding',
  metadata: 'Other items (Exif, XMP…)',
};

export const CATEGORY_ORDER = Object.keys(CATEGORY_LABELS) as Category[];

export interface SiteInfo {
  name: string;
  category: Category;
  /** libaom source, for the curious. */
  source?: string;
  where: string;
}

interface Rule {
  test: RegExp;
  name: string | ((m: RegExpMatchArray) => string);
  category: Category;
}

// Matched against "func|source". First match wins.
const SYMBOL_RULES: Rule[] = [
  { test: /^read_partition\|/, name: 'partition', category: 'partition' },
  { test: /all_zero/, name: 'all_zero', category: 'coefficients' },
  { test: /eob_flag_cdf/, name: 'eob_pt', category: 'coefficients' },
  { test: /eob_extra_cdf/, name: 'eob_extra', category: 'coefficients' },
  { test: /^read_coeffs_txb\|\s*bit = aom_read_bit/, name: 'eob_extra_bit', category: 'coefficients' },
  { test: /^read_coeffs_txb\|.*level = aom_read_symbol/, name: 'coeff_base_eob', category: 'coefficients' },
  { test: /^read_coeffs_reverse(_2d)?\|.*base_cdf/, name: 'coeff_base', category: 'coefficients' },
  { test: /BR_CDF_SIZE/, name: 'coeff_br', category: 'coefficients' },
  { test: /dc_sign_cdf/, name: 'dc_sign', category: 'coefficients' },
  { test: /^read_coeffs_txb\|\s*sign = aom_read_bit/, name: 'sign_bit', category: 'coefficients' },
  { test: /^read_golomb\|/, name: 'golomb_length_bit / golomb_data_bit', category: 'coefficients' },
  { test: /^av1_read_tx_type\|/, name: 'tx_type', category: 'tx' },
  { test: /^read_selected_tx_size\|/, name: 'tx_depth', category: 'tx' },
  { test: /^read_tx_size_vartx\|/, name: 'txfm_split', category: 'tx' },
  { test: /^read_skip_txfm\|/, name: 'skip', category: 'mode' },
  { test: /^read_skip_mode\|/, name: 'skip_mode', category: 'motion' },
  { test: /^read_cdef\|/, name: 'cdef_idx', category: 'filters' },
  { test: /^read_delta_qindex\|.*delta_q_cdf/, name: 'delta_q_abs', category: 'quant' },
  { test: /^read_delta_qindex\|.*rem_bits\s*=/, name: 'delta_q_rem_bits', category: 'quant' },
  { test: /^read_delta_qindex\|.*abs_bits/, name: 'delta_q_abs_bits', category: 'quant' },
  { test: /^read_delta_qindex\|.*sign/, name: 'delta_q_sign_bit', category: 'quant' },
  { test: /^read_delta_qindex\|/, name: 'delta_q', category: 'quant' },
  { test: /^read_delta_lflevel\|/, name: 'delta_lf', category: 'filters' },
  { test: /^read_intra_mode\|/, name: 'intra_frame_y_mode', category: 'mode' },
  { test: /^read_intra_mode_uv\|/, name: 'uv_mode', category: 'mode' },
  { test: /^read_angle_delta\|/, name: 'angle_delta', category: 'mode' },
  { test: /^cfl:signs\|/, name: 'cfl_alpha_signs', category: 'mode' },
  { test: /^cfl:alpha_u\|/, name: 'cfl_alpha_u', category: 'mode' },
  { test: /^cfl:alpha_v\|/, name: 'cfl_alpha_v', category: 'mode' },
  { test: /^read_filter_intra_mode_info\|.*use_filter_intra/, name: 'use_filter_intra', category: 'mode' },
  { test: /^read_filter_intra_mode_info\|/, name: 'filter_intra_mode', category: 'mode' },
  { test: /^read_segment_id\|/, name: 'segment_id', category: 'mode' },
  { test: /^read_intra_segment_id\|/, name: 'segment_id', category: 'mode' },
  { test: /palette_y_mode|palette_y_size|has_palette_y/i, name: 'has_palette_y / palette_size_y', category: 'palette' },
  { test: /palette_uv_mode|palette_uv_size/i, name: 'has_palette_uv / palette_size_uv', category: 'palette' },
  { test: /^read_palette_colors_y\|/, name: 'palette_colors_y', category: 'palette' },
  { test: /^read_palette_colors_uv\|/, name: 'palette_colors_u/v', category: 'palette' },
  { test: /^read_palette_mode_info\|/, name: 'palette', category: 'palette' },
  { test: /color_map_cdf/, name: 'color_index_map', category: 'palette' },
  { test: /^(av1_)?decode_palette_tokens\|/, name: 'color_index_map', category: 'palette' },
  { test: /^read_color_map\|/, name: 'color_index_map', category: 'palette' },
  { test: /^(read_)?intrabc/, name: 'use_intrabc', category: 'motion' },
  { test: /^read_mv|mv_joint|mv_class|mv_bit|mv_fr|mv_hp|mv_sign|class0/, name: 'mv', category: 'motion' },
  { test: /^read_ref_frames\|/, name: 'ref_frame', category: 'motion' },
  { test: /^read_inter_mode\|/, name: 'inter_mode', category: 'motion' },
  { test: /^read_inter_compound_mode\|/, name: 'compound_mode', category: 'motion' },
  { test: /^read_is_inter_block\|/, name: 'is_inter', category: 'motion' },
  { test: /^read_drl_idx\|/, name: 'drl_mode', category: 'motion' },
  { test: /^read_motion_mode\|/, name: 'motion_mode', category: 'motion' },
  { test: /^read_mb_interp_filter\|/, name: 'interp_filter', category: 'motion' },
  { test: /interintra|wedge|compound|comp_group|compound_idx/i, name: 'compound/interintra', category: 'motion' },
  { test: /^read_inter_block_mode_info\|/, name: 'inter mode info', category: 'motion' },
  { test: /^loop_restoration_read_sb_coeffs\|/, name: 'restoration_type', category: 'filters' },
  { test: /^read_wiener_filter\|/, name: 'wiener coefficients', category: 'filters' },
  { test: /^read_sgrproj_filter\|/, name: 'sgrproj parameters', category: 'filters' },
];

// Header (plain bit) reads: groups by function.
const HEADER_GROUPS: [RegExp, Category][] = [
  [/^read_tile_group_header$/, 'tile-info'],
  [/^(read_sequence_header_obu|av1_read_sequence_header|av1_read_color_config|read_bitdepth|read_bitstream_level|av1_read_profile|setup_sb_size|av1_read_timing_info_header|av1_read_decoder_model_info|av1_read_op_parameters_info)$/, 'sequence'],
  [/^(read_metadata\w*|aom_read_obu_header\w*)$/, 'obu'],
  [/^byte_alignment$|^av1_check_trailing_bits$/, 'padding'],
];

const cache = new Map<Site, SiteInfo>();

export function siteInfo(site: Site): SiteInfo {
  let info = cache.get(site);
  if (info) return info;
  const where = `${site.file}:${site.line}`;
  const source = sourceLines[where];
  const key = `${site.func}|${source ?? ''}`;
  if (site.kind === 's') {
    const rule = SYMBOL_RULES.find((r) => r.test.test(key));
    info = rule
      ? { name: typeof rule.name === 'string' ? rule.name : rule.name(key.match(rule.test)!), category: rule.category, source, where }
      : { name: site.func, category: 'mode', source, where };
  } else {
    const category = HEADER_GROUPS.find(([re]) => re.test(site.func))?.[1] ?? 'frame';
    info = { name: headerFieldName(source, site.func), category, source, where };
  }
  cache.set(site, info);
  return info;
}

/** "cm->features.allow_intrabc = aom_rb_read_bit(rb);" → "allow_intrabc". */
export function headerFieldName(source: string | undefined, func: string): string {
  if (!source) return func;
  const assign = source.match(/([\w.\->[\]]+)\s*(\[[^\]]*\])?\s*[+-]?=\s*[^=]*aom_rb_read/);
  if (assign) {
    const path = assign[1].split(/->|\./);
    const last = path[path.length - 1];
    return last + (assign[2] ? assign[2].replace(/\s/g, '') : '');
  }
  const cond = source.match(/if\s*\(\s*(!?)\s*aom_rb_read\w*\(/);
  if (cond) return `${func}: flag`;
  const ret = source.match(/return\s+.*aom_rb_read/);
  if (ret) return func.replace(/^(av1_)?(read_|setup_)/, '');
  return func.replace(/^(av1_)?(read_|setup_)/, '');
}
