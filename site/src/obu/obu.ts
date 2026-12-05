/**
 * OBU framing. The fields inside each OBU's payload come from the decoder's
 * header trace (exact bit positions from libaom itself); this only splits an
 * item's data into OBUs and records their headers.
 */
import { type Field, FieldReader, readLeb128 } from '../container/reader.ts';

export const OBU_TYPES: Record<number, string> = {
  1: 'Sequence header',
  2: 'Temporal delimiter',
  3: 'Frame header',
  4: 'Tile group',
  5: 'Metadata',
  6: 'Frame',
  7: 'Redundant frame header',
  8: 'Tile list',
  15: 'Padding',
};

export interface Obu {
  type: number;
  typeName: string;
  temporalId: number;
  spatialId: number;
  /** Absolute byte range of the whole OBU (header included). */
  start: number;
  end: number;
  /** Absolute byte offset of the payload. */
  payloadStart: number;
  fields: Field[];
}

/** Splits `data` (an item's data, starting at absolute offset `base` in the file). */
export function parseObus(data: Uint8Array, base: number): Obu[] {
  const obus: Obu[] = [];
  let pos = 0;
  while (pos < data.length) {
    const r = new FieldReader(data, base);
    r.pos = pos;
    r.bits('obu_forbidden_bit', 1);
    const type = r.bits('obu_type', 4, (v) => OBU_TYPES[v] ?? 'Reserved');
    const ext = r.bits('obu_extension_flag', 1);
    const hasSize = r.bits('obu_has_size_field', 1);
    r.bits('obu_reserved_1bit', 1);
    let temporalId = 0;
    let spatialId = 0;
    if (ext) {
      temporalId = r.bits('temporal_id', 3);
      spatialId = r.bits('spatial_id', 2);
      r.bits('extension_header_reserved_3bits', 3);
    }
    const size = hasSize ? readLeb128(r, 'obu_size') : data.length - r.pos;
    const payloadStart = r.pos;
    const end = Math.min(payloadStart + size, data.length);
    obus.push({
      type,
      typeName: OBU_TYPES[type] ?? 'Reserved',
      temporalId,
      spatialId,
      start: base + pos,
      end: base + end,
      payloadStart: base + payloadStart,
      fields: r.fields,
    });
    pos = end;
  }
  return obus;
}
