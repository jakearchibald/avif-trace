import type { AvifImage, CodedImage } from '../container/avif.ts';
import type { Timeline } from '../timeline.ts';
import type { RawTrace } from './trace.ts';

export type TraceRequest = { type: 'trace'; bytes: Uint8Array };

export interface TraceResult {
  avif: AvifImage;
  coded: CodedImage[];
  traces: RawTrace[];
  timeline: Timeline;
}

export type TraceResponse =
  | { type: 'progress'; message: string }
  | { type: 'done'; result: TraceResult; ms: number }
  | { type: 'error'; message: string };
