/** AV1 enum names and tables (libaom's enums.h / common_data.h). */

export const BLOCK_SIZES = [
  '4×4', '4×8', '8×4', '8×8', '8×16', '16×8', '16×16', '16×32', '32×16', '32×32', '32×64',
  '64×32', '64×64', '64×128', '128×64', '128×128', '4×16', '16×4', '8×32', '32×8', '16×64', '64×16',
];
export const BLOCK_W = [4, 4, 8, 8, 8, 16, 16, 16, 32, 32, 32, 64, 64, 64, 128, 128, 4, 16, 8, 32, 16, 64];
export const BLOCK_H = [4, 8, 4, 8, 16, 8, 16, 32, 16, 32, 64, 32, 64, 128, 64, 128, 16, 4, 32, 8, 64, 16];

export const PARTITIONS = [
  'NONE', 'HORZ', 'VERT', 'SPLIT', 'HORZ_A', 'HORZ_B', 'VERT_A', 'VERT_B', 'HORZ_4', 'VERT_4',
];

export const Y_MODES = [
  'DC_PRED', 'V_PRED', 'H_PRED', 'D45_PRED', 'D135_PRED', 'D113_PRED', 'D157_PRED', 'D203_PRED',
  'D67_PRED', 'SMOOTH_PRED', 'SMOOTH_V_PRED', 'SMOOTH_H_PRED', 'PAETH_PRED',
  'NEARESTMV', 'NEARMV', 'GLOBALMV', 'NEWMV',
  'NEAREST_NEARESTMV', 'NEAR_NEARMV', 'NEAREST_NEWMV', 'NEW_NEARESTMV', 'NEAR_NEWMV', 'NEW_NEARMV',
  'GLOBAL_GLOBALMV', 'NEW_NEWMV',
];
export const UV_MODES = [
  'DC_PRED', 'V_PRED', 'H_PRED', 'D45_PRED', 'D135_PRED', 'D113_PRED', 'D157_PRED', 'D203_PRED',
  'D67_PRED', 'SMOOTH_PRED', 'SMOOTH_V_PRED', 'SMOOTH_H_PRED', 'PAETH_PRED', 'UV_CFL_PRED',
];
export const UV_CFL_PRED = 13;

/** Nominal angle (degrees) of directional modes, by mode index. */
export const MODE_ANGLE: Record<number, number> = { 1: 90, 2: 180, 3: 45, 4: 135, 5: 113, 6: 157, 7: 203, 8: 67 };
export const ANGLE_STEP = 3;

export function isDirectional(mode: number) {
  return mode >= 1 && mode <= 8;
}

export const FILTER_INTRA_MODES = ['FILTER_DC', 'FILTER_V', 'FILTER_H', 'FILTER_D157', 'FILTER_PAETH'];

export const TX_SIZES = [
  '4×4', '8×8', '16×16', '32×32', '64×64', '4×8', '8×4', '8×16', '16×8', '16×32', '32×16',
  '32×64', '64×32', '4×16', '16×4', '8×32', '32×8', '16×64', '64×16',
];

export const TX_TYPES = [
  'DCT_DCT', 'ADST_DCT', 'DCT_ADST', 'ADST_ADST', 'FLIPADST_DCT', 'DCT_FLIPADST', 'FLIPADST_FLIPADST',
  'ADST_FLIPADST', 'FLIPADST_ADST', 'IDTX', 'V_DCT', 'H_DCT', 'V_ADST', 'H_ADST', 'V_FLIPADST', 'H_FLIPADST',
];

export const FRAME_TYPES = ['KEY_FRAME', 'INTER_FRAME', 'INTRA_ONLY_FRAME', 'S_FRAME'];
export const TX_MODES = ['ONLY_4X4', 'TX_MODE_LARGEST', 'TX_MODE_SELECT'];
export const RESTORATION_TYPES = ['NONE', 'WIENER', 'SGRPROJ', 'SWITCHABLE'];
export const MOTION_MODES = ['SIMPLE', 'OBMC_CAUSAL', 'WARPED_CAUSAL'];
export const COMPOUND_TYPES = ['COMPOUND_AVERAGE', 'COMPOUND_DISTWTD', 'COMPOUND_WEDGE', 'COMPOUND_DIFFWTD'];
export const INTERP_FILTERS = ['EIGHTTAP_REGULAR', 'EIGHTTAP_SMOOTH', 'MULTITAP_SHARP', 'BILINEAR'];
export const REF_FRAMES = ['INTRA', 'LAST', 'LAST2', 'LAST3', 'GOLDEN', 'BWDREF', 'ALTREF2', 'ALTREF'];

/** CFL alpha from the joint sign and index (libaom's cfl_idx_to_alpha). */
export function cflAlphas(signs: number, idx: number): [number, number] {
  const signU = Math.floor((signs + 1) / 3);
  const signV = (signs + 1) % 3;
  const idxU = idx >> 4;
  const idxV = idx & 15;
  const alpha = (sign: number, i: number) => (sign === 0 ? 0 : (sign === 1 ? -1 : 1) * (i + 1));
  // Alphas are in units of 1/8.
  return [alpha(signU, idxU) / 8, alpha(signV, idxV) / 8];
}

/** Colour primaries, transfer, matrix (CICP, ITU-T H.273). */
export const CICP_PRIMARIES: Record<number, string> = {
  1: 'BT.709 / sRGB', 2: 'Unspecified', 4: 'BT.470M', 5: 'BT.470BG', 6: 'BT.601', 7: 'SMPTE 240',
  8: 'Generic film', 9: 'BT.2020', 10: 'XYZ', 11: 'SMPTE 431 (DCI-P3)', 12: 'SMPTE 432 (Display P3)', 22: 'EBU 3213',
};
export const CICP_TRANSFER: Record<number, string> = {
  1: 'BT.709', 2: 'Unspecified', 4: 'Gamma 2.2', 5: 'Gamma 2.8', 6: 'BT.601', 7: 'SMPTE 240', 8: 'Linear',
  9: 'Log 100:1', 10: 'Log 316:1', 11: 'IEC 61966-2-4', 12: 'BT.1361', 13: 'sRGB', 14: 'BT.2020 10-bit',
  15: 'BT.2020 12-bit', 16: 'PQ (SMPTE 2084)', 17: 'SMPTE 428', 18: 'HLG',
};
export const CICP_MATRIX: Record<number, string> = {
  0: 'Identity (GBR)', 1: 'BT.709', 2: 'Unspecified', 4: 'FCC', 5: 'BT.470BG', 6: 'BT.601', 7: 'SMPTE 240',
  8: 'YCgCo', 9: 'BT.2020 non-constant', 10: 'BT.2020 constant', 11: 'SMPTE 2085', 12: 'Chromaticity non-constant',
  13: 'Chromaticity constant', 14: 'ICtCp',
};
