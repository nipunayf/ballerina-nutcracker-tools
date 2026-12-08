export const RUNNER_VERSION = 1;
export const OUTPUT_LIMIT = 1024 * 1024;
export const BATCH_LIMIT = 64 * 1024;
export type Stream = 'stdout' | 'stderr';
export interface RunTarget {
  kind: 'package' | 'single-file';
  entryPath: string;
}
export interface RunSnapshot {
  target: RunTarget;
  files: { path: string; content: string }[];
}
export interface StartRequest extends RunSnapshot {
  type: 'start';
  version: number;
  runId: string;
}
export interface OutputPart {
  stream: Stream;
  text: string;
}
const encoder = new TextEncoder();
export const byteLength = (text: string): number => encoder.encode(text).length;

/** A UTF-8 bounded queue shared by the worker and host pending delivery. */
export class OutputTail {
  readonly parts: OutputPart[] = [];
  bytes = 0;
  droppedBytes = 0;
  constructor(readonly limit = OUTPUT_LIMIT) {}

  push(stream: Stream, text: string): void {
    if (!text) return;
    const last = this.parts.at(-1);
    if (last?.stream === stream) last.text += text;
    else this.parts.push({ stream, text });
    this.bytes += byteLength(text);
    while (this.bytes > this.limit) {
      const first = this.parts[0];
      const bytes = encoder.encode(first.text);
      let remove = Math.min(bytes.length, this.bytes - this.limit);
      // Never retain the trailing bytes of a partially evicted code point.
      while (remove < bytes.length && (bytes[remove] & 0xc0) === 0x80) remove++;
      first.text = new TextDecoder().decode(bytes.subarray(remove));
      this.bytes -= remove;
      this.droppedBytes += remove;
      if (!first.text) this.parts.shift();
    }
  }

  take(limit: number): OutputPart | undefined {
    const first = this.parts[0];
    if (!first) return;
    const bytes = encoder.encode(first.text);
    let end = Math.min(limit, bytes.length);
    while (end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
    const text = new TextDecoder().decode(bytes.subarray(0, end));
    first.text = new TextDecoder().decode(bytes.subarray(end));
    this.bytes -= end;
    if (!first.text) this.parts.shift();
    return { stream: first.stream, text };
  }
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('protocol: expected an object');
  return value as Record<string, unknown>;
}
export const reasons = [
  'load',
  'compile',
  'unsupported-capability',
  'invalid-target',
  'runtime',
  'bootstrap',
  'protocol',
  'worker',
];
