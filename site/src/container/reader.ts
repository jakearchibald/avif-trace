/**
 * A byte/bit reader that records every field it reads, with its position, so
 * the UI can show exactly which bytes (or bits) mean what.
 */

export interface Field {
  name: string;
  /** Absolute bit offset in the file. */
  bitStart: number;
  bitLength: number;
  value: number | bigint | string | number[];
  /** A human-readable rendering of the value, if it's more than the number. */
  display?: string;
}

export class FieldReader {
  readonly bytes: Uint8Array;
  /** Absolute byte offset of `bytes[0]` within the file. */
  readonly base: number;
  readonly fields: Field[] = [];
  /** Bit position relative to `bytes[0]`. */
  bitPos = 0;

  constructor(bytes: Uint8Array, base = 0) {
    this.bytes = bytes;
    this.base = base;
  }

  get pos() {
    return this.bitPos >> 3;
  }
  set pos(byte: number) {
    this.bitPos = byte * 8;
  }
  get absPos() {
    return this.base + this.pos;
  }
  get remaining() {
    return this.bytes.length - this.pos;
  }

  #check(bits: number) {
    if (this.bitPos + bits > this.bytes.length * 8) throw new RangeError('Read past end of data');
  }

  /** Reads `n` bits (n ≤ 32) without recording. */
  rawBits(n: number): number {
    this.#check(n);
    let v = 0;
    for (let i = 0; i < n; i++) {
      const byte = this.bytes[this.bitPos >> 3];
      const bit = (byte >> (7 - (this.bitPos & 7))) & 1;
      v = v * 2 + bit;
      this.bitPos++;
    }
    return v;
  }

  #record(name: string, start: number, value: Field['value'], display?: string) {
    this.fields.push({
      name,
      bitStart: this.base * 8 + start,
      bitLength: this.bitPos - start,
      value,
      display,
    });
  }

  bits(name: string, n: number, display?: (v: number) => string): number {
    const start = this.bitPos;
    const v = this.rawBits(n);
    this.#record(name, start, v, display?.(v));
    return v;
  }

  u8(name: string, display?: (v: number) => string) {
    return this.bits(name, 8, display);
  }
  u16(name: string, display?: (v: number) => string) {
    return this.bits(name, 16, display);
  }
  u24(name: string, display?: (v: number) => string) {
    return this.bits(name, 24, display);
  }
  u32(name: string, display?: (v: number) => string) {
    return this.bits(name, 32, display);
  }
  i32(name: string) {
    const start = this.bitPos;
    const v = this.rawBits(32) | 0;
    this.#record(name, start, v);
    return v;
  }
  u64(name: string): number {
    const start = this.bitPos;
    const hi = this.rawBits(32);
    const lo = this.rawBits(32);
    const v = hi * 2 ** 32 + lo;
    this.#record(name, start, v);
    return v;
  }
  /** Unsigned int of `bytes` bytes (0, 4 or 8 in iloc). */
  uN(name: string, bytes: number): number {
    if (bytes === 0) return 0;
    if (bytes === 8) return this.u64(name);
    return this.bits(name, bytes * 8);
  }

  fourcc(name: string): string {
    const start = this.bitPos;
    this.#check(32);
    const s = String.fromCharCode(...this.bytes.subarray(this.pos, this.pos + 4));
    this.bitPos += 32;
    this.#record(name, start, s);
    return s;
  }

  /** A null-terminated UTF-8 string. */
  cstring(name: string): string {
    const start = this.bitPos;
    let end = this.pos;
    while (end < this.bytes.length && this.bytes[end] !== 0) end++;
    const s = new TextDecoder().decode(this.bytes.subarray(this.pos, end));
    this.pos = Math.min(end + 1, this.bytes.length);
    this.#record(name, start, s);
    return s;
  }

  /** Raw bytes, recorded as one field. */
  bytesField(name: string, length: number, display?: string): Uint8Array {
    const start = this.bitPos;
    this.#check(length * 8);
    const b = this.bytes.subarray(this.pos, this.pos + length);
    this.bitPos += length * 8;
    this.#record(name, start, `${length} bytes`, display);
    return b;
  }

  /** Records the bits up to the next byte boundary (if any) as padding. */
  alignToByte(name = 'padding') {
    const rem = (8 - (this.bitPos & 7)) & 7;
    if (rem) this.bits(name, rem);
  }
}

/** Reads a LEB128 value, as used for OBU sizes. */
export function readLeb128(r: FieldReader, name: string): number {
  const start = r.bitPos;
  let value = 0;
  for (let i = 0; i < 8; i++) {
    const byte = r.rawBits(8);
    value += (byte & 0x7f) * 2 ** (7 * i);
    if (!(byte & 0x80)) break;
  }
  r.fields.push({ name, bitStart: r.base * 8 + start, bitLength: r.bitPos - start, value });
  return value;
}
