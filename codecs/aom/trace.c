// AVIF trace: drives libaom's decoder (built with CONFIG_TRACE) over one AV1
// image item, and records everything the app visualises. The hooks declared
// in libaom's aom_dsp/aom_trace.h are implemented here.
//
// Everything is exposed to JS as flat int32 record arrays (see
// site/src/decode/trace-layout.ts, which must match the field orders here),
// plus raw plane snapshots.

#include <emscripten.h>
#include <stdint.h>
#include <stdlib.h>
#include <string.h>

#include "aom/aom_decoder.h"
#include "aom/aomdx.h"
#include "aom_dsp/aom_trace.h"
#include "aom_dsp/bitreader.h"
#include "aom_dsp/bitreader_buffer.h"
#include "av1/common/av1_common_int.h"
#include "av1/common/blockd.h"
#include "av1/common/restoration.h"
#include "av1/decoder/decoder.h"

// ---------------------------------------------------------------------------
// Growable int32 record arrays.

typedef struct {
  int32_t *data;
  int len;  // in int32s
  int cap;
} Vec;

static int32_t *vec_push(Vec *v, int n) {
  if (v->len + n > v->cap) {
    int cap = v->cap ? v->cap * 2 : 4096;
    while (cap < v->len + n) cap *= 2;
    v->data = realloc(v->data, (size_t)cap * sizeof(int32_t));
    if (!v->data) abort();
    v->cap = cap;
  }
  int32_t *p = v->data + v->len;
  memset(p, 0, (size_t)n * sizeof(int32_t));
  v->len += n;
  return p;
}

static void vec_free(Vec *v) {
  free(v->data);
  v->data = NULL;
  v->len = v->cap = 0;
}

// Record widths, in int32s. Keep in sync with trace-layout.ts.
enum {
  SYM_W = 5,     // site, value, tell_end_q3, tile, dist offset
  RB_W = 4,      // site, bit_pos, nbits, value
  TILE_W = 8,    // frame, mi_row_start, mi_col_start, byte_offset, byte_size,
                 // sym_start, init_tell_q3, reserved
  PART_W = 6,    // frame, sym_start, mi_row, mi_col, bsize, partition
  LRU_W = 4,     // frame, sym_start, plane, unit
  BLOCK_W = 44,  // see block_end
  TXB_W = 27,    // see txb_begin
  COEF_W = 5,    // scan index, raster position, level, step, value
  EDGE_W = 4,    // plane | dir << 2, x, y, length | level << 8
  CDEF_FB_W = 10,
  CDEF_BLK_W = 4,  // by8, bx8, dir, var
  FRAME_W = 512,
};

// Which Vec, for trace_get / trace_len.
enum {
  V_SYM,
  V_RB,
  V_TILE,
  V_PART,
  V_LRU,
  V_BLOCK,
  V_TXB,
  V_COEF,  // see COEF_W, in scan order
  V_PAL,   // palette colours
  V_EDGE,
  V_CDEF_FB,
  V_CDEF_BLK,
  V_FRAME,
  V_LR_INFO,  // per frame/plane/unit: frame, plane, unit, type, 7 v, 7 h,
              // ep, xqd0, xqd1 (20)
  V_INTRA_EDGE,  // per intra tx block: the neighbour pixels read (see
                 // aom_trace_intra)
  V_DIST,  // per symbol: the distribution it was read with (see aom_trace_dist)
  V_COUNT
};

static Vec vecs[V_COUNT];

// ---------------------------------------------------------------------------
// Call sites, interned by (file pointer, line). Exposed as text lines:
// "kind\tfunc\tfile\tline\n", where kind is 's' (symbol) or 'h' (header bits).

#define SITE_HASH 8192
typedef struct {
  const char *file;
  const char *func;
  int line;
  char kind;
} Site;
static Site *sites;
static int num_sites, cap_sites;
static int site_hash[SITE_HASH];

static int site_id(char kind, const char *func, const char *file, int line) {
  uint32_t h = ((uint32_t)(uintptr_t)file * 31u + (uint32_t)line * 2654435761u +
                (uint32_t)kind) %
               SITE_HASH;
  while (site_hash[h] >= 0) {
    Site *s = &sites[site_hash[h]];
    if (s->line == line && s->kind == kind && s->file == file &&
        s->func == func)
      return site_hash[h];
    h = (h + 1) % SITE_HASH;
  }
  if (num_sites == cap_sites) {
    cap_sites = cap_sites ? cap_sites * 2 : 256;
    sites = realloc(sites, (size_t)cap_sites * sizeof(Site));
    if (!sites) abort();
  }
  sites[num_sites] = (Site){ file, func, line, kind };
  site_hash[h] = num_sites;
  return num_sites++;
}

static char *sites_text;

EMSCRIPTEN_KEEPALIVE const char *trace_sites(void) {
  free(sites_text);
  size_t cap = 64, len = 0;
  for (int i = 0; i < num_sites; i++)
    cap += strlen(sites[i].file) + strlen(sites[i].func) + 32;
  sites_text = malloc(cap);
  for (int i = 0; i < num_sites; i++) {
    const char *f = strrchr(sites[i].file, '/');
    f = f ? f + 1 : sites[i].file;
    len += (size_t)snprintf(sites_text + len, cap - len, "%c\t%s\t%s\t%d\n",
                            sites[i].kind, sites[i].func, f, sites[i].line);
  }
  sites_text[len] = 0;
  return sites_text;
}

// ---------------------------------------------------------------------------
// Plane snapshots.

#define NUM_STAGES 8
enum {
  STAGE_PRED = 6,    // the prediction-only plane
  STAGE_OUTPUT = 7,  // decoder output (after film grain)
};

typedef struct {
  uint8_t *data;  // 1 or 2 bytes per sample, tightly packed
  int width, height;
} Plane;

typedef struct {
  Plane planes[NUM_STAGES][3];
  int bytes_per_sample;
} FrameImages;

static FrameImages *frame_images;
static int num_frames;

// Decode state.
static const uint8_t *input_base;
static size_t input_size;
static int cur_frame = -1;  // -1 when between frames
static int frame_open;
static int cur_tile = -1;
static int cur_block = -1;
static int cur_txb = -1;
static int cur_part = -1;
static int tracing;

static int32_t *rec(int v, int i, int w) { return vecs[v].data + i * w; }
static int count(int v, int w) { return vecs[v].len / w; }

// 8-bit images are stored as bytes, to halve memory.
static void set_bps(int bit_depth) {
  if (!frame_images[cur_frame].bytes_per_sample)
    frame_images[cur_frame].bytes_per_sample = bit_depth > 8 ? 2 : 1;
}

static void open_frame(void) {
  if (frame_open) return;
  frame_open = 1;
  cur_frame = num_frames++;
  frame_images = realloc(frame_images, (size_t)num_frames * sizeof(FrameImages));
  memset(&frame_images[cur_frame], 0, sizeof(FrameImages));
  int32_t *f = vec_push(&vecs[V_FRAME], FRAME_W);
  // Record where each array starts for this frame (first 16 fields).
  for (int i = 0; i < V_COUNT && i < 16; i++) f[i] = vecs[i].len;
}

static void copy_plane(Plane *dst, const uint8_t *src, int stride, int w,
                       int h, int src_hbd, int bps) {
  dst->width = w;
  dst->height = h;
  dst->data = malloc((size_t)w * h * bps);
  if (!dst->data) abort();
  if (src_hbd) {
    const uint16_t *s = CONVERT_TO_SHORTPTR(src);
    for (int y = 0; y < h; y++) {
      if (bps == 2) {
        memcpy(dst->data + (size_t)y * w * 2, s + (size_t)y * stride, w * 2);
      } else {
        uint8_t *d = dst->data + (size_t)y * w;
        for (int x = 0; x < w; x++) d[x] = (uint8_t)s[(size_t)y * stride + x];
      }
    }
  } else {
    for (int y = 0; y < h; y++)
      memcpy(dst->data + (size_t)y * w, src + (size_t)y * stride, w);
  }
}

void aom_trace_stage(int stage, const void *frame_buffer) {
  if (!tracing) return;
  open_frame();
  const YV12_BUFFER_CONFIG *buf = frame_buffer;
  const int hbd = (buf->flags & YV12_FLAG_HIGHBITDEPTH) != 0;
  set_bps(buf->bit_depth);
  FrameImages *fi = &frame_images[cur_frame];
  const int planes = buf->monochrome ? 1 : 3;
  for (int p = 0; p < planes; p++) {
    Plane *pl = &fi->planes[stage][p];
    free(pl->data);
    const int w = p ? buf->uv_crop_width : buf->y_crop_width;
    const int h = p ? buf->uv_crop_height : buf->y_crop_height;
    copy_plane(pl, buf->buffers[p], buf->strides[p ? 1 : 0], w, h, hbd,
               fi->bytes_per_sample);
  }
}

// ---------------------------------------------------------------------------
// Symbols and header bits.

// The distribution the next traced symbol is read with. Readers set it just
// before decoding; aom_trace_symbol records it. Literals and plain bits set it
// too, after any inner reads.
static int dist_n;  // symbols, or minus the bit count for literals
static uint16_t dist_icdf[16];

void aom_trace_dist(int nsymbs, const uint16_t *icdf) {
  if (!tracing) return;
  dist_n = nsymbs;
  for (int i = 0; i < nsymbs - 1 && i < 16; i++) dist_icdf[i] = icdf[i];
}

void aom_trace_dist_bool(int p_one) {
  if (!tracing) return;
  dist_n = 2;
  dist_icdf[0] = (uint16_t)p_one;
}

void aom_trace_dist_literal(int bits) {
  if (!tracing) return;
  dist_n = -bits;
}

void aom_trace_symbol(const struct aom_reader *r, const char *name, int value,
                      const char *file, int line) {
  if (!tracing) return;
  int32_t *s = vec_push(&vecs[V_SYM], SYM_W);
  s[0] = site_id('s', name, file, line);
  s[1] = value;
  s[2] = (int32_t)aom_reader_tell_frac(r);
  s[3] = cur_tile;
  s[4] = vecs[V_DIST].len;
  // A header (the count), then the inverse CDF (32768 − cumulative
  // probability, 15-bit) for all but the last symbol, two per entry.
  const int vals = dist_n > 1 ? dist_n - 1 : 0;
  int32_t *d = vec_push(&vecs[V_DIST], 1 + (vals + 1) / 2);
  d[0] = dist_n;
  for (int i = 0; i < vals; i += 2)
    d[1 + i / 2] = dist_icdf[i] | (i + 1 < vals ? dist_icdf[i + 1] << 16 : 0);
}

static int rb_pos(const struct aom_read_bit_buffer *rb) {
  return (int)((rb->bit_buffer - input_base) * 8 + rb->bit_offset);
}

static void rb_record(const char *func, const char *file, int line, int pos,
                      const struct aom_read_bit_buffer *rb, int value) {
  if (!tracing) return;
  // Only reads from the input itself (not, say, a copied header).
  if (rb->bit_buffer < input_base || rb->bit_buffer > input_base + input_size)
    return;
  int32_t *s = vec_push(&vecs[V_RB], RB_W);
  s[0] = site_id('h', func, file, line);
  s[1] = pos;
  s[2] = rb_pos(rb) - pos;
  s[3] = value;
}

// These call the real (unmacroed) functions: aom_trace.h's macros only apply
// in files that define AOM_TRACE_RB_SITES.
int aom_trace_rb_bit(struct aom_read_bit_buffer *rb, const char *func,
                     const char *file, int line) {
  int pos = rb_pos(rb);
  int v = aom_rb_read_bit(rb);
  rb_record(func, file, line, pos, rb, v);
  return v;
}
int aom_trace_rb_literal(struct aom_read_bit_buffer *rb, int bits,
                         const char *func, const char *file, int line) {
  int pos = rb_pos(rb);
  int v = aom_rb_read_literal(rb, bits);
  rb_record(func, file, line, pos, rb, v);
  return v;
}
uint32_t aom_trace_rb_unsigned_literal(struct aom_read_bit_buffer *rb,
                                       int bits, const char *func,
                                       const char *file, int line) {
  int pos = rb_pos(rb);
  uint32_t v = aom_rb_read_unsigned_literal(rb, bits);
  rb_record(func, file, line, pos, rb, (int)v);
  return v;
}
uint32_t aom_trace_rb_uvlc(struct aom_read_bit_buffer *rb, const char *func,
                           const char *file, int line) {
  int pos = rb_pos(rb);
  uint32_t v = aom_rb_read_uvlc(rb);
  rb_record(func, file, line, pos, rb, (int)v);
  return v;
}
int aom_trace_rb_inv_signed_literal(struct aom_read_bit_buffer *rb, int bits,
                                    const char *func, const char *file,
                                    int line) {
  int pos = rb_pos(rb);
  int v = aom_rb_read_inv_signed_literal(rb, bits);
  rb_record(func, file, line, pos, rb, v);
  return v;
}
int16_t aom_trace_rb_signed_primitive_refsubexpfin(
    struct aom_read_bit_buffer *rb, uint16_t n, uint16_t k, int16_t ref,
    const char *func, const char *file, int line) {
  int pos = rb_pos(rb);
  int16_t v = aom_rb_read_signed_primitive_refsubexpfin(rb, n, k, ref);
  rb_record(func, file, line, pos, rb, v);
  return v;
}

// ---------------------------------------------------------------------------
// Structure.

void aom_trace_tile_begin(int mi_row_start, int mi_col_start,
                          const uint8_t *data, size_t size,
                          const struct aom_reader *r) {
  if (!tracing) return;
  open_frame();
  cur_tile = count(V_TILE, TILE_W);
  int32_t *t = vec_push(&vecs[V_TILE], TILE_W);
  t[0] = cur_frame;
  t[1] = mi_row_start;
  t[2] = mi_col_start;
  t[3] = (int32_t)(data - input_base);
  t[4] = (int32_t)size;
  t[5] = count(V_SYM, SYM_W);
  t[6] = (int32_t)aom_reader_tell_frac(r);
}

void aom_trace_partition_begin(int mi_row, int mi_col, int bsize) {
  if (!tracing) return;
  cur_part = count(V_PART, PART_W);
  int32_t *p = vec_push(&vecs[V_PART], PART_W);
  p[0] = cur_frame;
  p[1] = count(V_SYM, SYM_W);
  p[2] = mi_row;
  p[3] = mi_col;
  p[4] = bsize;
  p[5] = PARTITION_NONE;
}

void aom_trace_partition_end(int partition) {
  if (!tracing || cur_part < 0) return;
  rec(V_PART, cur_part, PART_W)[5] = partition;
}

void aom_trace_lr_unit(int plane, int runit_idx) {
  if (!tracing) return;
  int32_t *u = vec_push(&vecs[V_LRU], LRU_W);
  u[0] = cur_frame;
  u[1] = count(V_SYM, SYM_W);
  u[2] = plane;
  u[3] = runit_idx;
}

// Block record fields.
enum {
  B_FRAME,
  B_SYM_START,
  B_SYM_END,
  B_MI_ROW,
  B_MI_COL,
  B_BSIZE,
  B_PARTITION,
  B_SKIP,
  B_SEGMENT,
  B_IS_INTER,
  B_Y_MODE,
  B_UV_MODE,
  B_ANGLE_Y,
  B_ANGLE_UV,
  B_FILTER_INTRA,  // -1 if unused, else the filter intra mode
  B_CFL_SIGNS,
  B_CFL_IDX,
  B_PAL_Y,
  B_PAL_UV,
  B_PAL_OFFSET,
  B_TX_SIZE,
  B_INTRABC,
  B_MOTION_MODE,
  B_REF0,
  B_REF1,
  B_MV0_ROW,
  B_MV0_COL,
  B_MV1_ROW,
  B_MV1_COL,
  B_INTERP,  // y_filter | x_filter << 8
  B_COMPOUND,
  B_INTERINTRA,  // -1 if unused, else the interintra mode | wedge << 8
  B_QINDEX,
  B_DELTA_LF,
  B_CDEF,
  B_TXB_START,
  B_TXB_END,
  B_SKIP_MODE,
  B_CHROMA_REF,
  B_LOSSLESS,
};

void aom_trace_block_begin(int mi_row, int mi_col, int bsize) {
  if (!tracing) return;
  cur_block = count(V_BLOCK, BLOCK_W);
  // An inter block's prediction (made before its tx blocks) mustn't be
  // attributed to the previous block's last tx block.
  cur_txb = -1;
  int32_t *b = vec_push(&vecs[V_BLOCK], BLOCK_W);
  b[B_FRAME] = cur_frame;
  b[B_SYM_START] = count(V_SYM, SYM_W);
  b[B_MI_ROW] = mi_row;
  b[B_MI_COL] = mi_col;
  b[B_BSIZE] = bsize;
  b[B_TXB_START] = count(V_TXB, TXB_W);
}

void aom_trace_block_end(const void *xd_) {
  if (!tracing || cur_block < 0) return;
  const MACROBLOCKD *xd = xd_;
  const MB_MODE_INFO *m = xd->mi[0];
  int32_t *b = rec(V_BLOCK, cur_block, BLOCK_W);
  b[B_SYM_END] = count(V_SYM, SYM_W);
  b[B_PARTITION] = m->partition;
  b[B_SKIP] = m->skip_txfm;
  b[B_SEGMENT] = m->segment_id;
  b[B_IS_INTER] = is_inter_block(m);
  b[B_Y_MODE] = m->mode;
  b[B_UV_MODE] = m->uv_mode;
  b[B_ANGLE_Y] = m->angle_delta[0];
  b[B_ANGLE_UV] = m->angle_delta[1];
  b[B_FILTER_INTRA] = m->filter_intra_mode_info.use_filter_intra
                          ? m->filter_intra_mode_info.filter_intra_mode
                          : -1;
  b[B_CFL_SIGNS] = m->cfl_alpha_signs;
  b[B_CFL_IDX] = m->cfl_alpha_idx;
  const PALETTE_MODE_INFO *pmi = &m->palette_mode_info;
  b[B_PAL_Y] = pmi->palette_size[0];
  b[B_PAL_UV] = pmi->palette_size[1];
  b[B_PAL_OFFSET] = vecs[V_PAL].len;
  if (pmi->palette_size[0] || pmi->palette_size[1]) {
    int32_t *c = vec_push(&vecs[V_PAL], pmi->palette_size[0] +
                                            2 * pmi->palette_size[1]);
    int n = 0;
    for (int i = 0; i < pmi->palette_size[0]; i++)
      c[n++] = pmi->palette_colors[i];
    for (int i = 0; i < pmi->palette_size[1]; i++)
      c[n++] = pmi->palette_colors[PALETTE_MAX_SIZE + i];
    for (int i = 0; i < pmi->palette_size[1]; i++)
      c[n++] = pmi->palette_colors[2 * PALETTE_MAX_SIZE + i];
  }
  b[B_TX_SIZE] = m->tx_size;
  b[B_INTRABC] = m->use_intrabc;
  b[B_MOTION_MODE] = m->motion_mode;
  b[B_REF0] = m->ref_frame[0];
  b[B_REF1] = m->ref_frame[1];
  b[B_MV0_ROW] = m->mv[0].as_mv.row;
  b[B_MV0_COL] = m->mv[0].as_mv.col;
  b[B_MV1_ROW] = m->mv[1].as_mv.row;
  b[B_MV1_COL] = m->mv[1].as_mv.col;
  b[B_INTERP] = m->interp_filters.as_filters.y_filter |
                (m->interp_filters.as_filters.x_filter << 8);
  b[B_COMPOUND] = m->interinter_comp.type;
  b[B_INTERINTRA] = (is_inter_block(m) && m->ref_frame[1] == INTRA_FRAME)
                        ? (m->interintra_mode | (m->use_wedge_interintra << 8))
                        : -1;
  b[B_QINDEX] = m->current_qindex;
  b[B_DELTA_LF] = m->delta_lf_from_base;
  b[B_CDEF] = m->cdef_strength;
  b[B_TXB_END] = count(V_TXB, TXB_W);
  b[B_SKIP_MODE] = m->skip_mode;
  b[B_CHROMA_REF] = xd->is_chroma_ref;
  b[B_LOSSLESS] = xd->lossless[m->segment_id];
  cur_block = -1;
}

// Transform block record fields.
enum {
  T_FRAME,
  T_SYM_START,
  T_BLOCK,
  T_PLANE,
  T_X,
  T_Y,
  T_W,
  T_H,
  T_TX_SIZE,
  T_TX_TYPE,  // -1 when no coefficients were coded
  T_EOB,
  T_COEF_OFFSET,  // in COEF_W records
  T_COEF_COUNT,
  T_IS_INTER,
  T_HAS_PRED,  // intra: the prediction for this tx block is captured
  // From aom_trace_intra (intra only):
  T_INTRA_KIND,  // 0 not recorded, 1 DC/smooth/Paeth, 2 directional/filter, 3 palette
  T_INTRA_MODE,  // the luma-style mode used (CFL records DC)
  T_P_ANGLE,
  T_FILTER_MODE,  // FILTER_INTRA_MODES (5) when not used
  T_EDGE_FILTER,  // the sequence enables the intra edge filter
  T_EDGE_TYPE,    // smooth neighbours: the stronger edge filter table
  T_N_TOP,
  T_N_TOPRIGHT,
  T_N_LEFT,
  T_N_BOTTOMLEFT,
  T_EDGE_OFFSET,  // into V_INTRA_EDGE: above[-1], above[0..], then left[0..]
  T_TX_SHIFT,     // dequantised values are (level × step) >> this
};

// The position of `ptr` within plane `plane` of xd's frame buffer.
static void plane_pos(const MACROBLOCKD *xd, int plane, const uint8_t *ptr,
                      int *x, int *y) {
  const YV12_BUFFER_CONFIG *buf = xd->cur_buf;
  const int stride = buf->strides[plane ? 1 : 0];
  ptrdiff_t off;
  if (buf->flags & YV12_FLAG_HIGHBITDEPTH)
    off = CONVERT_TO_SHORTPTR(ptr) - CONVERT_TO_SHORTPTR(buf->buffers[plane]);
  else
    off = ptr - buf->buffers[plane];
  // Offsets can be negative only in the border, which blocks never start in.
  *y = (int)(off / stride);
  *x = (int)(off % stride);
}

static const MACROBLOCKD *cur_xd;

void aom_trace_txb_begin(int plane, int blk_row, int blk_col, int tx_size,
                         int is_inter) {
  if (!tracing) return;
  cur_txb = count(V_TXB, TXB_W);
  int32_t *t = vec_push(&vecs[V_TXB], TXB_W);
  t[T_FRAME] = cur_frame;
  t[T_SYM_START] = count(V_SYM, SYM_W);
  t[T_BLOCK] = cur_block;
  t[T_PLANE] = plane;
  t[T_W] = tx_size_wide[tx_size];
  t[T_H] = tx_size_high[tx_size];
  t[T_TX_SIZE] = tx_size;
  t[T_TX_TYPE] = -1;
  t[T_COEF_OFFSET] = vecs[V_COEF].len / COEF_W;
  t[T_IS_INTER] = is_inter;
  // The position is filled in from the block's plane origin, which is known
  // once the block's mode info is set up (it always is by now).
  if (cur_block >= 0 && cur_xd) {
    int x, y;
    plane_pos(cur_xd, plane, cur_xd->plane[plane].dst.buf, &x, &y);
    t[T_X] = x + blk_col * 4;
    t[T_Y] = y + blk_row * 4;
  }
}

void aom_trace_intra(const uint8_t *ref, int ref_stride, int hbd, int kind,
                     int mode, int p_angle, int filter_intra_mode,
                     int edge_filter, int edge_filter_type, int n_top,
                     int n_topright, int n_left, int n_bottomleft) {
  // Inter-intra blocks predict intra too, but their tx blocks are inter.
  if (!tracing || cur_txb < 0) return;
  int32_t *t = rec(V_TXB, cur_txb, TXB_W);
  if (t[T_IS_INTER]) return;
  t[T_INTRA_KIND] = kind;
  t[T_INTRA_MODE] = mode;
  t[T_P_ANGLE] = p_angle;
  t[T_FILTER_MODE] = filter_intra_mode;
  t[T_EDGE_FILTER] = edge_filter;
  t[T_EDGE_TYPE] = edge_filter_type;
  t[T_N_TOP] = n_top;
  t[T_N_TOPRIGHT] = n_topright;
  t[T_N_LEFT] = n_left;
  t[T_N_BOTTOMLEFT] = n_bottomleft;
  t[T_EDGE_OFFSET] = vecs[V_INTRA_EDGE].len;
  if (!ref) return;
  // Record the pixels libaom reads, rather than taking them from the stage
  // snapshots: it reads up to the 8-aligned frame size, beyond the crop.
  const int n_above = n_top + AOMMAX(n_topright, 0);
  const int n_left_all = n_left + AOMMAX(n_bottomleft, 0);
  int32_t *e = vec_push(&vecs[V_INTRA_EDGE], 1 + n_above + n_left_all);
  // above[-1] is only read when there are pixels above and to the left, but
  // frame buffers have borders, so reading it is always safe.
  for (int i = -1; i < n_above; i++) {
    const int at = i - ref_stride;
    *e++ = hbd ? CONVERT_TO_SHORTPTR(ref)[at] : ref[at];
  }
  for (int i = 0; i < n_left_all; i++) {
    const int at = i * ref_stride - 1;
    *e++ = hbd ? CONVERT_TO_SHORTPTR(ref)[at] : ref[at];
  }
}

static void ensure_pred_plane(const MACROBLOCKD *xd, int plane) {
  set_bps(xd->cur_buf->bit_depth);
  FrameImages *fi = &frame_images[cur_frame];
  Plane *pl = &fi->planes[STAGE_PRED][plane];
  if (pl->data) return;
  const YV12_BUFFER_CONFIG *buf = xd->cur_buf;
  pl->width = plane ? buf->uv_crop_width : buf->y_crop_width;
  pl->height = plane ? buf->uv_crop_height : buf->y_crop_height;
  pl->data = calloc((size_t)pl->width * pl->height, fi->bytes_per_sample);
  if (!pl->data) abort();
}

void aom_trace_pred(const void *xd_, int plane, const uint8_t *dst, int w,
                    int h) {
  if (!tracing) return;
  const MACROBLOCKD *xd = xd_;
  cur_xd = xd;
  open_frame();
  ensure_pred_plane(xd, plane);
  FrameImages *fi = &frame_images[cur_frame];
  Plane *pl = &fi->planes[STAGE_PRED][plane];
  int x0, y0;
  plane_pos(xd, plane, dst, &x0, &y0);
  const int stride = xd->cur_buf->strides[plane ? 1 : 0];
  const int hbd = (xd->cur_buf->flags & YV12_FLAG_HIGHBITDEPTH) != 0;
  const int bps = fi->bytes_per_sample;
  const int cw = AOMMIN(w, pl->width - x0), ch = AOMMIN(h, pl->height - y0);
  for (int y = 0; y < ch; y++) {
    for (int x = 0; x < cw; x++) {
      const int v = hbd ? CONVERT_TO_SHORTPTR(dst)[y * stride + x]
                        : dst[y * stride + x];
      const size_t i = (size_t)(y0 + y) * pl->width + x0 + x;
      if (bps == 2)
        ((uint16_t *)pl->data)[i] = (uint16_t)v;
      else
        pl->data[i] = (uint8_t)v;
    }
  }
  if (cur_txb >= 0 && !rec(V_TXB, cur_txb, TXB_W)[T_IS_INTER]) {
    int32_t *t = rec(V_TXB, cur_txb, TXB_W);
    t[T_X] = x0;
    t[T_Y] = y0;
    t[T_HAS_PRED] = 1;
  }
}

void aom_trace_coef(int scan_idx, int pos, int level, int dqv, int shift,
                    int value) {
  if (!tracing || cur_txb < 0) return;
  int32_t *t = rec(V_TXB, cur_txb, TXB_W);
  t[T_COEF_COUNT]++;
  t[T_TX_SHIFT] = shift;
  int32_t *c = vec_push(&vecs[V_COEF], COEF_W);
  c[0] = scan_idx;
  c[1] = pos;
  c[2] = level;
  c[3] = dqv;
  c[4] = value;
}

void aom_trace_coeffs(int plane, const int32_t *dqcoeff, int scan_line,
                      int eob, int tx_type, int tx_size) {
  (void)plane;
  (void)tx_size;
  (void)dqcoeff;
  (void)scan_line;
  if (!tracing || cur_txb < 0) return;
  int32_t *t = rec(V_TXB, cur_txb, TXB_W);
  t[T_TX_TYPE] = tx_type;
  t[T_EOB] = eob;
}

void aom_trace_lf_edge(int plane, int dir, int x, int y, int filter_length,
                       int level) {
  if (!tracing) return;
  int32_t *e = vec_push(&vecs[V_EDGE], EDGE_W);
  e[0] = plane | (dir << 2);
  e[1] = x;
  e[2] = y;
  e[3] = filter_length | (level << 8);
}

void aom_trace_cdef_fb(int fbr, int fbc, int strength_idx, int y_pri,
                       int y_sec, int uv_pri, int uv_sec, const uint8_t *dlist,
                       int cnt, const int *dir, const int *var) {
  if (!tracing) return;
  int32_t *f = vec_push(&vecs[V_CDEF_FB], CDEF_FB_W);
  f[0] = fbr;
  f[1] = fbc;
  f[2] = strength_idx;
  f[3] = y_pri;
  f[4] = y_sec;
  f[5] = uv_pri;
  f[6] = uv_sec;
  f[7] = count(V_CDEF_BLK, CDEF_BLK_W);
  f[8] = cnt;
  for (int i = 0; i < cnt; i++) {
    const int by = dlist[i * 2], bx = dlist[i * 2 + 1];
    int32_t *b = vec_push(&vecs[V_CDEF_BLK], CDEF_BLK_W);
    b[0] = fbr * 8 + by;
    b[1] = fbc * 8 + bx;
    b[2] = dir[by * CDEF_NBLOCKS + bx];
    b[3] = var[by * CDEF_NBLOCKS + bx];
  }
}

// ---------------------------------------------------------------------------
// End of frame: the inspection callback gets the decoder, so frame-level
// parameters are read straight from it.

// Frame record fields after the 16 array starts.
enum {
  F_WIDTH = 16,  // output (upscaled) size
  F_HEIGHT,
  F_CODED_WIDTH,  // before superres
  F_SUPERRES_DENOM,
  F_MI_ROWS,
  F_MI_COLS,
  F_SB_SIZE,  // in pixels
  F_BIT_DEPTH,
  F_SS_X,
  F_SS_Y,
  F_MONO,
  F_FRAME_TYPE,
  F_SHOW_FRAME,
  F_SPATIAL_ID,
  F_TEMPORAL_ID,
  F_BASE_QINDEX,
  F_Y_DC_DELTA,
  F_U_DC_DELTA,
  F_U_AC_DELTA,
  F_V_DC_DELTA,
  F_V_AC_DELTA,
  F_USING_QM,
  F_QM_Y,
  F_QM_U,
  F_QM_V,
  F_LF_LEVEL0,
  F_LF_LEVEL1,
  F_LF_LEVEL_U,
  F_LF_LEVEL_V,
  F_LF_SHARPNESS,
  F_CDEF_DAMPING,
  F_CDEF_BITS,
  F_CDEF_STRENGTHS,  // 8 entries
  F_CDEF_UV_STRENGTHS = F_CDEF_STRENGTHS + 8,  // 8 entries
  F_LR_TYPE = F_CDEF_UV_STRENGTHS + 8,         // 3 entries
  F_LR_UNIT_SIZE = F_LR_TYPE + 3,              // 3 entries
  F_LR_HORZ_UNITS = F_LR_UNIT_SIZE + 3,        // 3 entries
  F_LR_VERT_UNITS = F_LR_HORZ_UNITS + 3,       // 3 entries
  F_TX_MODE = F_LR_VERT_UNITS + 3,
  F_REDUCED_TX_SET,
  F_ALLOW_INTRABC,
  F_SCREEN_CONTENT,
  F_CODED_LOSSLESS,
  F_ALL_LOSSLESS,
  F_SEG_ENABLED,
  F_DELTA_Q_PRESENT,
  F_DELTA_Q_RES,
  F_DELTA_LF_PRESENT,
  F_DELTA_LF_RES,
  F_DELTA_LF_MULTI,
  F_TILE_COLS,
  F_TILE_ROWS,
  F_TILE_COL_START,  // 65 entries (sb units)
  F_TILE_ROW_START = F_TILE_COL_START + 65,  // 65 entries
  F_GRAIN = F_TILE_ROW_START + 65,           // see below
  F_REFS = F_GRAIN + 8,  // 7 entries: frame index used for each reference
  F_DEQUANT = F_REFS + 7,  // 8 segments x 3 planes x (dc, ac)
  F_SEG_QINDEX = F_DEQUANT + 48,  // 8 entries
  F_END = F_SEG_QINDEX + 8,
  // Array ends for this frame (16 entries).
  F_ENDS = 480,
};
_Static_assert(F_END <= F_ENDS, "frame record fields overlap");

// Film grain parameters are in their own array, as they're large.
#define GRAIN_W 128
static Vec grain;

// Each frame's output buffer identity, so later frames can name their
// references (layered images predict from earlier layers).
static const void *frame_buf_ids[1024];

static void inspect_cb(void *decoder, void *ctx) {
  (void)ctx;
  if (!tracing) return;
  AV1Decoder *pbi = decoder;
  AV1_COMMON *cm = &pbi->common;
  open_frame();
  int32_t *f = rec(V_FRAME, cur_frame, FRAME_W);
  const SequenceHeader *seq = cm->seq_params;
  f[F_WIDTH] = cm->superres_upscaled_width;
  f[F_HEIGHT] = cm->superres_upscaled_height;
  f[F_CODED_WIDTH] = cm->width;
  f[F_SUPERRES_DENOM] = cm->superres_scale_denominator;
  f[F_MI_ROWS] = cm->mi_params.mi_rows;
  f[F_MI_COLS] = cm->mi_params.mi_cols;
  f[F_SB_SIZE] = block_size_wide[seq->sb_size];
  f[F_BIT_DEPTH] = seq->bit_depth;
  f[F_SS_X] = seq->subsampling_x;
  f[F_SS_Y] = seq->subsampling_y;
  f[F_MONO] = seq->monochrome;
  f[F_FRAME_TYPE] = cm->current_frame.frame_type;
  f[F_SHOW_FRAME] = cm->show_frame;
  f[F_SPATIAL_ID] = cm->spatial_layer_id;
  f[F_TEMPORAL_ID] = cm->temporal_layer_id;
  const CommonQuantParams *q = &cm->quant_params;
  f[F_BASE_QINDEX] = q->base_qindex;
  f[F_Y_DC_DELTA] = q->y_dc_delta_q;
  f[F_U_DC_DELTA] = q->u_dc_delta_q;
  f[F_U_AC_DELTA] = q->u_ac_delta_q;
  f[F_V_DC_DELTA] = q->v_dc_delta_q;
  f[F_V_AC_DELTA] = q->v_ac_delta_q;
  f[F_USING_QM] = q->using_qmatrix;
  f[F_QM_Y] = q->qmatrix_level_y;
  f[F_QM_U] = q->qmatrix_level_u;
  f[F_QM_V] = q->qmatrix_level_v;
  f[F_LF_LEVEL0] = cm->lf.filter_level[0];
  f[F_LF_LEVEL1] = cm->lf.filter_level[1];
  f[F_LF_LEVEL_U] = cm->lf.filter_level_u;
  f[F_LF_LEVEL_V] = cm->lf.filter_level_v;
  f[F_LF_SHARPNESS] = cm->lf.sharpness_level;
  f[F_CDEF_DAMPING] = cm->cdef_info.cdef_damping;
  f[F_CDEF_BITS] = cm->cdef_info.cdef_bits;
  for (int i = 0; i < 8; i++) {
    f[F_CDEF_STRENGTHS + i] = cm->cdef_info.cdef_strengths[i];
    f[F_CDEF_UV_STRENGTHS + i] = cm->cdef_info.cdef_uv_strengths[i];
  }
  const int planes = av1_num_planes(cm);
  for (int p = 0; p < planes; p++) {
    const RestorationInfo *ri = &cm->rst_info[p];
    f[F_LR_TYPE + p] = ri->frame_restoration_type;
    f[F_LR_UNIT_SIZE + p] = ri->restoration_unit_size;
    if (ri->frame_restoration_type != RESTORE_NONE) {
      f[F_LR_HORZ_UNITS + p] = ri->horz_units;
      f[F_LR_VERT_UNITS + p] = ri->vert_units;
      for (int u = 0; u < ri->num_rest_units; u++) {
        const RestorationUnitInfo *ui = &ri->unit_info[u];
        int32_t *l = vec_push(&vecs[V_LR_INFO], 20);
        l[0] = cur_frame;
        l[1] = p;
        l[2] = u;
        l[3] = ui->restoration_type;
        for (int i = 0; i < 7; i++) {
          l[4 + i] = ui->wiener_info.vfilter[i];
          l[11 + i] = ui->wiener_info.hfilter[i];
        }
        l[17] = ui->sgrproj_info.ep;
        l[18] = ui->sgrproj_info.xqd[0];
        l[19] = ui->sgrproj_info.xqd[1];
      }
    }
  }
  const FeatureFlags *ff = &cm->features;
  f[F_TX_MODE] = ff->tx_mode;
  f[F_REDUCED_TX_SET] = ff->reduced_tx_set_used;
  f[F_ALLOW_INTRABC] = ff->allow_intrabc;
  f[F_SCREEN_CONTENT] = ff->allow_screen_content_tools;
  f[F_CODED_LOSSLESS] = ff->coded_lossless;
  f[F_ALL_LOSSLESS] = ff->all_lossless;
  f[F_SEG_ENABLED] = cm->seg.enabled;
  f[F_DELTA_Q_PRESENT] = cm->delta_q_info.delta_q_present_flag;
  f[F_DELTA_Q_RES] = cm->delta_q_info.delta_q_res;
  f[F_DELTA_LF_PRESENT] = cm->delta_q_info.delta_lf_present_flag;
  f[F_DELTA_LF_RES] = cm->delta_q_info.delta_lf_res;
  f[F_DELTA_LF_MULTI] = cm->delta_q_info.delta_lf_multi;
  f[F_TILE_COLS] = cm->tiles.cols;
  f[F_TILE_ROWS] = cm->tiles.rows;
  for (int i = 0; i <= cm->tiles.cols && i < 65; i++)
    f[F_TILE_COL_START + i] = cm->tiles.col_start_sb[i];
  for (int i = 0; i <= cm->tiles.rows && i < 65; i++)
    f[F_TILE_ROW_START + i] = cm->tiles.row_start_sb[i];

  // Film grain.
  const aom_film_grain_t *g = &cm->film_grain_params;
  f[F_GRAIN] = g->apply_grain ? grain.len / GRAIN_W : -1;
  if (g->apply_grain) {
    int32_t *o = vec_push(&grain, GRAIN_W);
    int n = 0;
    o[n++] = g->num_y_points;
    for (int i = 0; i < 14; i++) {
      o[n++] = g->scaling_points_y[i][0];
      o[n++] = g->scaling_points_y[i][1];
    }
    o[n++] = g->num_cb_points;
    for (int i = 0; i < 10; i++) {
      o[n++] = g->scaling_points_cb[i][0];
      o[n++] = g->scaling_points_cb[i][1];
    }
    o[n++] = g->num_cr_points;
    for (int i = 0; i < 10; i++) {
      o[n++] = g->scaling_points_cr[i][0];
      o[n++] = g->scaling_points_cr[i][1];
    }
    o[n++] = g->scaling_shift;
    o[n++] = g->ar_coeff_lag;
    o[n++] = g->ar_coeff_shift;
    o[n++] = g->chroma_scaling_from_luma;
    o[n++] = g->overlap_flag;
    o[n++] = g->clip_to_restricted_range;
    o[n++] = g->grain_scale_shift;
    o[n++] = g->random_seed;
    o[n++] = g->cb_mult;
    o[n++] = g->cb_luma_mult;
    o[n++] = g->cb_offset;
    o[n++] = g->cr_mult;
    o[n++] = g->cr_luma_mult;
    o[n++] = g->cr_offset;
    // The AR coefficients go in a second record.
    int32_t *o2 = vec_push(&grain, GRAIN_W);
    for (int i = 0; i < 24; i++) o2[i] = g->ar_coeffs_y[i];
    for (int i = 0; i < 25; i++) o2[24 + i] = g->ar_coeffs_cb[i];
    for (int i = 0; i < 25; i++) o2[49 + i] = g->ar_coeffs_cr[i];
  }

  // References: which earlier traced frame each reference slot points at.
  for (int i = 0; i < 7; i++) {
    f[F_REFS + i] = -1;
    if (frame_is_intra_only(cm)) continue;
    const RefCntBuffer *rb = get_ref_frame_buf(cm, LAST_FRAME + i);
    if (!rb) continue;
    for (int j = 0; j < cur_frame && j < 1024; j++) {
      if (frame_buf_ids[j] == rb) f[F_REFS + i] = j;
    }
  }
  if (cur_frame < 1024) frame_buf_ids[cur_frame] = cm->cur_frame;

  for (int s = 0; s < 8; s++) {
    for (int p = 0; p < 3; p++) {
      f[F_DEQUANT + (s * 3 + p) * 2] = pbi->dcb.xd.plane[p].seg_dequant_QTX[s][0];
      f[F_DEQUANT + (s * 3 + p) * 2 + 1] =
          pbi->dcb.xd.plane[p].seg_dequant_QTX[s][1];
    }
    f[F_SEG_QINDEX + s] = av1_get_qindex(&cm->seg, s, q->base_qindex);
  }

  // Array ends for this frame are the next frame's starts; record them too.
  for (int i = 0; i < 16 && i < V_COUNT; i++) f[F_ENDS + i] = vecs[i].len;

  frame_open = 0;
  cur_tile = cur_block = cur_txb = cur_part = -1;
  cur_xd = NULL;
}

// ---------------------------------------------------------------------------
// JS API.

static aom_codec_ctx_t codec;
static int codec_open;
static int num_outputs;
static int output_frame_index[64];

static void free_all(void) {
  for (int i = 0; i < V_COUNT; i++) vec_free(&vecs[i]);
  vec_free(&grain);
  for (int f = 0; f < num_frames; f++)
    for (int s = 0; s < NUM_STAGES; s++)
      for (int p = 0; p < 3; p++) free(frame_images[f].planes[s][p].data);
  free(frame_images);
  frame_images = NULL;
  num_frames = 0;
  free(sites);
  sites = NULL;
  num_sites = cap_sites = 0;
  for (int i = 0; i < SITE_HASH; i++) site_hash[i] = -1;
  num_outputs = 0;
  if (codec_open) aom_codec_destroy(&codec);
  codec_open = 0;
}

EMSCRIPTEN_KEEPALIVE void trace_free(void) { free_all(); }

// Decodes one AV1 image item (its OBUs, as stored in the AVIF). When
// `all_layers` is set, every layer of a layered image is output. Returns 0 on
// success, or an aom_codec_err_t.
EMSCRIPTEN_KEEPALIVE int trace_decode(const uint8_t *data, int size,
                                      int all_layers, int operating_point) {
  free_all();
  aom_codec_dec_cfg_t cfg = { 0 };
  cfg.threads = 1;
  cfg.allow_lowbitdepth = 1;
  if (aom_codec_dec_init(&codec, aom_codec_av1_dx(), &cfg, 0))
    return AOM_CODEC_ERROR;
  codec_open = 1;
  aom_codec_control(&codec, AV1D_SET_OUTPUT_ALL_LAYERS, all_layers);
  aom_codec_control(&codec, AV1D_SET_OPERATING_POINT, operating_point);
  aom_inspect_init ii = { inspect_cb, NULL };
  aom_codec_control(&codec, AV1_SET_INSPECTION_CALLBACK, &ii);

  input_base = data;
  input_size = (size_t)size;
  tracing = 1;
  frame_open = 0;
  aom_codec_err_t err = aom_codec_decode(&codec, data, (size_t)size, NULL);
  tracing = 0;
  if (err) return err;

  aom_codec_iter_t iter = NULL;
  aom_image_t *img;
  int shown = 0;
  while ((img = aom_codec_get_frame(&codec, &iter))) {
    // Outputs are the shown frames, in order.
    int fi = -1, n = 0;
    for (int f = 0; f < num_frames; f++) {
      if (rec(V_FRAME, f, FRAME_W)[F_SHOW_FRAME]) {
        if (n == shown) {
          fi = f;
          break;
        }
        n++;
      }
    }
    shown++;
    if (fi < 0) continue;
    if (num_outputs < 64) output_frame_index[num_outputs++] = fi;
    FrameImages *fimg = &frame_images[fi];
    const int hbd = (img->fmt & AOM_IMG_FMT_HIGHBITDEPTH) != 0;
    const int planes = img->monochrome ? 1 : 3;
    for (int p = 0; p < planes; p++) {
      Plane *pl = &fimg->planes[STAGE_OUTPUT][p];
      free(pl->data);
      const int w = p ? (int)((img->d_w + img->x_chroma_shift) >>
                              img->x_chroma_shift)
                      : (int)img->d_w;
      const int h = p ? (int)((img->d_h + img->y_chroma_shift) >>
                              img->y_chroma_shift)
                      : (int)img->d_h;
      const int stride = hbd ? img->stride[p] / 2 : img->stride[p];
      copy_plane(pl,
                 hbd ? CONVERT_TO_BYTEPTR((uint16_t *)img->planes[p])
                     : img->planes[p],
                 stride, w, h, hbd, fimg->bytes_per_sample);
    }
  }
  return 0;
}

EMSCRIPTEN_KEEPALIVE int trace_num_frames(void) { return num_frames; }
EMSCRIPTEN_KEEPALIVE int trace_num_outputs(void) { return num_outputs; }
EMSCRIPTEN_KEEPALIVE int trace_output_frame(int i) {
  return output_frame_index[i];
}
EMSCRIPTEN_KEEPALIVE int32_t *trace_get(int which) {
  return which == V_COUNT ? grain.data : vecs[which].data;
}
EMSCRIPTEN_KEEPALIVE int trace_len(int which) {
  return which == V_COUNT ? grain.len : vecs[which].len;
}
EMSCRIPTEN_KEEPALIVE uint8_t *trace_plane(int frame, int stage, int plane) {
  return frame_images[frame].planes[stage][plane].data;
}
EMSCRIPTEN_KEEPALIVE int trace_plane_width(int frame, int stage, int plane) {
  return frame_images[frame].planes[stage][plane].width;
}
EMSCRIPTEN_KEEPALIVE int trace_plane_height(int frame, int stage, int plane) {
  return frame_images[frame].planes[stage][plane].height;
}
EMSCRIPTEN_KEEPALIVE int trace_bytes_per_sample(int frame) {
  return frame_images[frame].bytes_per_sample;
}

// Layout constants, so tests can check trace-layout.ts matches.
EMSCRIPTEN_KEEPALIVE int trace_layout(int i) {
  const int values[] = { SYM_W,   RB_W,      TILE_W,          PART_W,
                         LRU_W,   BLOCK_W,   TXB_W,           EDGE_W,
                         CDEF_FB_W, CDEF_BLK_W, FRAME_W,      F_GRAIN,
                         F_REFS,  F_DEQUANT, F_SEG_QINDEX,    F_ENDS,
                         B_LOSSLESS, T_HAS_PRED, F_TILE_ROW_START, GRAIN_W,
                         T_EDGE_OFFSET, V_COUNT, COEF_W, T_TX_SHIFT };
  return i < (int)(sizeof(values) / sizeof(values[0])) ? values[i] : -1;
}
