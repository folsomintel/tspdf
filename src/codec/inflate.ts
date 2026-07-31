/** Stream compression.
 *
 * One implementation for every platform, from an audited zero-dependency library. There is no
 * Node build and no browser build: measured against node:zlib and node:crypto, native primitives
 * were 0.86x–1.69x — sub-millisecond differences on real documents, with the portable path faster
 * in two of six cases, because the time goes into parsing rather than into the primitives. A
 * conditional-export split bought nothing and cost a whole second build target, so it is gone.
 *
 * fflate matches zlib to within 0.2% on compression ratio and round-trips against it in both
 * directions (verified in test/crypto.ts).
 *
 * Bounded on the way in: deflate reaches roughly 1032:1, so an unbounded reader turns a 199KB file
 * into 411MB of RSS. That was measured before this limit existed. */
import { Unzlib, Inflate, zlibSync } from "fflate";
import { DecodeLimitExceeded } from "../core/errors.ts";

/** Ceiling on what a single stream may decode to. Far above any legitimate content stream, far
 * below "the process dies". The per-document budget in doc.ts is the real bound. */
export const MAX_DECODED_BYTES = 256 * 1024 * 1024;

export { DecodeLimitExceeded };

/** Inflate through the streaming API, counting output as it arrives.
 *
 * The one-shot helpers take no output bound — an earlier version of this file invented a `limit`
 * option and cast it away, which silently disabled bomb protection until the security gate caught
 * it. Streaming is the only way to stop *during* expansion rather than after: a 600MB bomb must
 * never be allocated, not merely rejected once it exists.
 *
 * `hitLimit` is checked after the fact because fflate swallows exceptions thrown from its own
 * callback, so throwing from inside `ondata` cannot be relied on to propagate. */
function inflateBounded(data: Uint8Array, max: number, zlibWrapped: boolean): Uint8Array {
  const chunks: Uint8Array[] = [];
  let total = 0;
  let hitLimit = false;

  const onData = (chunk: Uint8Array): void => {
    if (hitLimit) return;
    total += chunk.length;
    if (total > max) {
      hitLimit = true;
      chunks.length = 0;
      return;
    }
    chunks.push(chunk);
  };

  const stream = zlibWrapped ? new Unzlib(onData) : new Inflate(onData);
  stream.push(data, true);
  if (hitLimit) throw new DecodeLimitExceeded();

  if (chunks.length === 1) return chunks[0]!;
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

export function inflate(data: Uint8Array, max = MAX_DECODED_BYTES): Uint8Array {
  if (data.length === 0) return data;
  try {
    return inflateBounded(data, max, true);
  } catch (e) {
    if (e instanceof DecodeLimitExceeded) throw e;
    // Real files carry raw-deflate streams mislabelled as zlib, and streams with leading junk.
    try {
      return inflateBounded(data, max, false);
    } catch (e2) {
      if (e2 instanceof DecodeLimitExceeded) throw e2;
    }
    for (let skip = 1; skip <= 2 && skip < data.length; skip++) {
      try {
        return inflateBounded(data.subarray(skip), max, true);
      } catch (e3) {
        if (e3 instanceof DecodeLimitExceeded) throw e3;
      }
    }
    return new Uint8Array(0);
  }
}

export function deflate(data: Uint8Array): Uint8Array {
  return zlibSync(data, { level: 9 });
}

/** Async inflate, used by `PdfDocument.load()`'s pre-warm. Synchronous underneath; the signature
 * is kept so `load()` can adopt a streaming decompressor later without a breaking change. */
export async function inflateAsync(data: Uint8Array, max = MAX_DECODED_BYTES): Promise<Uint8Array> {
  return inflate(data, max);
}
