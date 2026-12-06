/**
 * Record layouts of the wasm trace. These must match codecs/aom/trace.c.
 * Records are flat Int32Arrays with a fixed stride.
 */

export const V = {
  SYM: 0,
  RB: 1,
  TILE: 2,
  PART: 3,
  LRU: 4,
  BLOCK: 5,
  TXB: 6,
  COEF: 7,
  PAL: 8,
  EDGE: 9,
  CDEF_FB: 10,
  CDEF_BLK: 11,
  FRAME: 12,
  LR_INFO: 13,
  /** Per intra tx block, the neighbour pixels read: above[-1], above[0…], then left[0…]. */
  INTRA_EDGE: 14,
  /** Per symbol, the distribution it was read with (see symbolDistribution). */
  DIST: 15,
  GRAIN: 16,
} as const;

export const W = {
  SYM: 5,
  RB: 4,
  TILE: 8,
  PART: 6,
  LRU: 4,
  BLOCK: 44,
  TXB: 27,
  /** Scan index, raster position, level, step, value. */
  COEF: 5,
  PAL: 1,
  EDGE: 4,
  CDEF_FB: 10,
  CDEF_BLK: 4,
  FRAME: 512,
  LR_INFO: 20,
  GRAIN: 128,
} as const;

export const SYM = { SITE: 0, VALUE: 1, TELL_END: 2, TILE: 3, DIST: 4 } as const;
export const RB = { SITE: 0, BIT_POS: 1, NBITS: 2, VALUE: 3 } as const;
export const TILE = {
  FRAME: 0,
  MI_ROW_START: 1,
  MI_COL_START: 2,
  BYTE_OFFSET: 3,
  BYTE_SIZE: 4,
  SYM_START: 5,
  INIT_TELL: 6,
} as const;
export const PART = { FRAME: 0, SYM_START: 1, MI_ROW: 2, MI_COL: 3, BSIZE: 4, PARTITION: 5 } as const;
export const LRU = { FRAME: 0, SYM_START: 1, PLANE: 2, UNIT: 3 } as const;

export const B = {
  FRAME: 0,
  SYM_START: 1,
  SYM_END: 2,
  MI_ROW: 3,
  MI_COL: 4,
  BSIZE: 5,
  PARTITION: 6,
  SKIP: 7,
  SEGMENT: 8,
  IS_INTER: 9,
  Y_MODE: 10,
  UV_MODE: 11,
  ANGLE_Y: 12,
  ANGLE_UV: 13,
  FILTER_INTRA: 14,
  CFL_SIGNS: 15,
  CFL_IDX: 16,
  PAL_Y: 17,
  PAL_UV: 18,
  PAL_OFFSET: 19,
  TX_SIZE: 20,
  INTRABC: 21,
  MOTION_MODE: 22,
  REF0: 23,
  REF1: 24,
  MV0_ROW: 25,
  MV0_COL: 26,
  MV1_ROW: 27,
  MV1_COL: 28,
  INTERP: 29,
  COMPOUND: 30,
  INTERINTRA: 31,
  QINDEX: 32,
  DELTA_LF: 33,
  CDEF: 34,
  TXB_START: 35,
  TXB_END: 36,
  SKIP_MODE: 37,
  CHROMA_REF: 38,
  LOSSLESS: 39,
} as const;

export const T = {
  FRAME: 0,
  SYM_START: 1,
  BLOCK: 2,
  PLANE: 3,
  X: 4,
  Y: 5,
  W: 6,
  H: 7,
  TX_SIZE: 8,
  TX_TYPE: 9,
  EOB: 10,
  COEF_OFFSET: 11,
  COEF_COUNT: 12,
  IS_INTER: 13,
  HAS_PRED: 14,
  /** 0 not recorded, 1 DC/smooth/Paeth, 2 directional or filter intra, 3 palette. */
  INTRA_KIND: 15,
  /** The mode used (CFL records DC, which it builds on). */
  INTRA_MODE: 16,
  P_ANGLE: 17,
  /** 5 when filter intra isn't used. */
  FILTER_MODE: 18,
  EDGE_FILTER: 19,
  EDGE_TYPE: 20,
  /** libaom's n_*_px neighbour counts (-1: not needed). */
  N_TOP: 21,
  N_TOPRIGHT: 22,
  N_LEFT: 23,
  N_BOTTOMLEFT: 24,
  /** Into V.INTRA_EDGE. */
  EDGE_OFFSET: 25,
  /** Dequantised values are (level × step) >> this. */
  TX_SHIFT: 26,
} as const;

export const CDEF_FB = {
  FBR: 0,
  FBC: 1,
  STRENGTH_IDX: 2,
  Y_PRI: 3,
  Y_SEC: 4,
  UV_PRI: 5,
  UV_SEC: 6,
  BLK_START: 7,
  BLK_COUNT: 8,
} as const;

export const CDEF_BLK = { BY8: 0, BX8: 1, DIR: 2, VAR: 3 } as const;

export const LR_INFO = { FRAME: 0, PLANE: 1, UNIT: 2, TYPE: 3, V: 4, H: 11, EP: 17, XQD0: 18, XQD1: 19 } as const;

/** Frame record fields. The first 16 are array starts (indexed by V), and F.ENDS + V the ends. */
export const F = {
  WIDTH: 16,
  HEIGHT: 17,
  CODED_WIDTH: 18,
  SUPERRES_DENOM: 19,
  MI_ROWS: 20,
  MI_COLS: 21,
  SB_SIZE: 22,
  BIT_DEPTH: 23,
  SS_X: 24,
  SS_Y: 25,
  MONO: 26,
  FRAME_TYPE: 27,
  SHOW_FRAME: 28,
  SPATIAL_ID: 29,
  TEMPORAL_ID: 30,
  BASE_QINDEX: 31,
  Y_DC_DELTA: 32,
  U_DC_DELTA: 33,
  U_AC_DELTA: 34,
  V_DC_DELTA: 35,
  V_AC_DELTA: 36,
  USING_QM: 37,
  QM_Y: 38,
  QM_U: 39,
  QM_V: 40,
  LF_LEVEL0: 41,
  LF_LEVEL1: 42,
  LF_LEVEL_U: 43,
  LF_LEVEL_V: 44,
  LF_SHARPNESS: 45,
  CDEF_DAMPING: 46,
  CDEF_BITS: 47,
  CDEF_STRENGTHS: 48,
  CDEF_UV_STRENGTHS: 56,
  LR_TYPE: 64,
  LR_UNIT_SIZE: 67,
  LR_HORZ_UNITS: 70,
  LR_VERT_UNITS: 73,
  TX_MODE: 76,
  REDUCED_TX_SET: 77,
  ALLOW_INTRABC: 78,
  SCREEN_CONTENT: 79,
  CODED_LOSSLESS: 80,
  ALL_LOSSLESS: 81,
  SEG_ENABLED: 82,
  DELTA_Q_PRESENT: 83,
  DELTA_Q_RES: 84,
  DELTA_LF_PRESENT: 85,
  DELTA_LF_RES: 86,
  DELTA_LF_MULTI: 87,
  TILE_COLS: 88,
  TILE_ROWS: 89,
  TILE_COL_START: 90,
  TILE_ROW_START: 155,
  GRAIN: 220,
  REFS: 228,
  DEQUANT: 235,
  SEG_QINDEX: 283,
  ENDS: 480,
} as const;

/** Stage snapshot indices (aom_trace.h's AOM_TRACE_STAGE_*, then trace.c's extras). */
export const STAGE = {
  RECON: 0,
  DEBLOCK_V: 1,
  DEBLOCK_H: 2,
  CDEF: 3,
  SUPERRES: 4,
  LR: 5,
  PRED: 6,
  OUTPUT: 7,
} as const;
export const NUM_STAGES = 8;

/** Film grain record (first of two GRAIN records per frame). */
export const GRAIN = {
  NUM_Y: 0,
  Y_POINTS: 1, // 14 pairs
  NUM_CB: 29,
  CB_POINTS: 30, // 10 pairs
  NUM_CR: 50,
  CR_POINTS: 51, // 10 pairs
  SCALING_SHIFT: 71,
  AR_LAG: 72,
  AR_SHIFT: 73,
  CHROMA_FROM_LUMA: 74,
  OVERLAP: 75,
  CLIP_RESTRICTED: 76,
  GRAIN_SCALE_SHIFT: 77,
  SEED: 78,
  CB_MULT: 79,
  CB_LUMA_MULT: 80,
  CB_OFFSET: 81,
  CR_MULT: 82,
  CR_LUMA_MULT: 83,
  CR_OFFSET: 84,
} as const;
