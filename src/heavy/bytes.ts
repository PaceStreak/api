/**
 * Shared pieces for the heavy readers: the user-facing format error and byte helpers.
 *
 * Every reader keeps its resumable state as plain JSON (numbers, strings, booleans, arrays), so an
 * import slice can store `{offset, state}` on the job row and the next slice can carry on from any
 * byte offset. Bytes that must survive between slices (an unfinished token, a split UTF-8 sequence)
 * are kept as "binary strings": one char per byte, code points 0-255.
 */

/** The file as a whole could not be read. `message` is shown to the user verbatim (a 422 detail). */
export class FormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FormatError";
  }
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** Decodes UTF-8, throwing `FormatError(message)` on invalid sequences. */
export function decodeUtf8(bytes: Uint8Array, message: string): string {
  try {
    return strictUtf8.decode(bytes);
  } catch {
    throw new FormatError(message);
  }
}

/** Index of the first byte at or after `from` that is (`high`) or is not (`!high`) above 0x7f, or the length. */
function nextByte(bytes: Uint8Array, from: number, high: boolean): number {
  let i = from;
  if (high) {
    // Four bytes at a time across the aligned middle: ASCII text is most of every file.
    while (i < bytes.length && (bytes.byteOffset + i) % 4 !== 0) {
      if ((bytes[i] as number) > 0x7f) return i;
      i++;
    }
    if (i < bytes.length) {
      const words = new Uint32Array(bytes.buffer, bytes.byteOffset + i, (bytes.length - i) >> 2);
      let w = 0;
      while (w < words.length && ((words[w] as number) & 0x80808080) === 0) w++;
      i += w * 4;
    }
    while (i < bytes.length && (bytes[i] as number) <= 0x7f) i++;
    return i;
  }
  while (i < bytes.length && (bytes[i] as number) > 0x7f) i++;
  return i;
}

/**
 * Decodes UTF-8 (a leading BOM kept as U+FEFF), or null on invalid sequences.
 *
 * workerd's TextDecoder copies pure ASCII quickly but converts anything else about fifteen times slower per byte,
 * so one accented track name made a whole file slow. Mostly-ASCII input is decoded in runs: each ASCII stretch,
 * and each stretch of other bytes, on its own. The text is the same (UTF-8 never splits a character across an
 * ASCII byte), and so is the verdict: the input is valid exactly when every non-ASCII stretch is.
 */
export function tryDecodeUtf8(bytes: Uint8Array): string | null {
  let high = nextByte(bytes, 0, true);
  if (high === bytes.length) return decodeOrNull(bytes);
  const parts: string[] = [];
  let from = 0;
  while (from < bytes.length) {
    if (high > from) parts.push(strictUtf8.decode(bytes.subarray(from, high))); // ASCII: always valid
    if (high === bytes.length) break;
    const low = nextByte(bytes, high, false);
    const run = decodeOrNull(bytes.subarray(high, low));
    if (run === null) return null;
    parts.push(run);
    // Dense non-ASCII text (most of a Cyrillic file, say) is cheaper as one call than as thousands of short ones.
    if (parts.length > 64 && parts.length * 128 > low) return decodeOrNull(bytes);
    from = low;
    high = nextByte(bytes, low, true);
  }
  return parts.join("");
}

function decodeOrNull(bytes: Uint8Array): string | null {
  try {
    return strictUtf8.decode(bytes);
  } catch {
    return null;
  }
}

export function concatBytes(a: Uint8Array, b: Uint8Array): Uint8Array {
  if (a.length === 0) return b;
  if (b.length === 0) return a;
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

/** Bytes to a binary string (for JSON state). Chunked to stay clear of argument-count limits. */
export function bytesToBinary(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    out += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  return out;
}

export function binaryToBytes(text: string): Uint8Array {
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}

/** First index of `needle` in `hay` at or after `from`, or -1. */
export function indexOfBytes(hay: Uint8Array, needle: Uint8Array, from = 0): number {
  const first = needle[0];
  if (first === undefined) return from;
  const last = hay.length - needle.length;
  let i = hay.indexOf(first, from);
  while (i !== -1 && i <= last) {
    let j = 1;
    while (j < needle.length && hay[i + j] === needle[j]) j++;
    if (j === needle.length) return i;
    i = hay.indexOf(first, i + 1);
  }
  return -1;
}

export const ascii = (text: string): Uint8Array => new TextEncoder().encode(text);
