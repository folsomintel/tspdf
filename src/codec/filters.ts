/** Stream filters.
 *
 * Only the byte-oriented filters live here — the ones a structural reader actually needs. Image
 * codecs (DCT/JPX/JBIG2/CCITT) are deliberately absent: they belong in separately-importable
 * modules so that a caller who only reads AcroForm metadata never pulls a JPEG decoder into the
 * bundle. Unknown filters return the raw bytes and set `undecoded`, rather than throwing. */
import { HEX_VAL } from "../core/bytes.ts";
import { N, type Name } from "../core/names.ts";
import { PdfDict, isDict, isNum, type PdfStream, type PdfValue } from "../core/objects.ts";
import { inflate, DecodeLimitExceeded, MAX_DECODED_BYTES } from "./inflate.ts";

export interface DecodeResult {
  data: Uint8Array;
  /** Name of the first filter we could not apply, if any (image codecs land here). */
  undecoded: string | null;
  /** The stream would have decoded past its budget and was refused. */
  limitHit: boolean;
}

type Resolve = (v: PdfValue | undefined) => PdfValue | undefined;

export function decodeStream(
  stream: PdfStream,
  raw: Uint8Array,
  resolve: Resolve,
  max = MAX_DECODED_BYTES,
): DecodeResult {
  const filterRaw = resolve(stream.get(N.Filter) ?? stream.get(N.F));
  if (filterRaw === undefined || filterRaw === null)
    return { data: raw, undecoded: null, limitHit: false };

  const filters: Name[] = [];
  if (Array.isArray(filterRaw)) {
    for (const f of filterRaw) {
      const r = resolve(f);
      if (r && typeof r === "object" && "id" in r) filters.push(r);
    }
  } else if (typeof filterRaw === "object" && "id" in filterRaw) {
    filters.push(filterRaw);
  }

  const parmsRaw = resolve(stream.get(N.DecodeParms) ?? stream.get(N.DP));
  const parmsAt = (i: number): PdfDict | null => {
    if (Array.isArray(parmsRaw)) {
      const p = resolve(parmsRaw[i]);
      return isDict(p) ? p : null;
    }
    return i === 0 && isDict(parmsRaw) ? parmsRaw : null;
  };

  // A filter chain is at most a handful deep in practice; `/Filter [/FlateDecode …×100]` is a
  // work-amplification trick, not a real document.
  if (filters.length > 8) return { data: raw, undecoded: "filter chain too long", limitHit: false };

  let data = raw;
  try {
    for (let i = 0; i < filters.length; i++) {
      const f = filters[i]!;
      const parms = parmsAt(i);
      if (f === N.FlateDecode || f === N.Fl)
        data = applyPredictor(inflate(data, max), parms, resolve);
      else if (f === N.LZWDecode || f === N.LZW)
        data = applyPredictor(lzwDecode(data, earlyChange(parms, resolve), max), parms, resolve);
      else if (f === N.ASCIIHexDecode || f === N.AHx) data = asciiHexDecode(data);
      else if (f === N.ASCII85Decode || f === N.A85) data = ascii85Decode(data);
      else if (f === N.RunLengthDecode || f === N.RL) data = runLengthDecode(data, max);
      else if (f === N.Crypt) {
        /* Identity crypt filter: no-op */
      } else return { data, undecoded: f.text, limitHit: false };
    }
  } catch (e) {
    if (e instanceof DecodeLimitExceeded)
      return { data: new Uint8Array(0), undecoded: "limit", limitHit: true };
    throw e;
  }
  return { data, undecoded: null, limitHit: false };
}

function earlyChange(parms: PdfDict | null, resolve: Resolve): number {
  if (!parms) return 1;
  const v = resolve(parms.get(N.EarlyChange));
  return isNum(v) ? v : 1;
}

// ---- predictors -----------------------------------------------------------------------------

function applyPredictor(data: Uint8Array, parms: PdfDict | null, resolve: Resolve): Uint8Array {
  if (!parms) return data;
  const pred = num(resolve(parms.get(N.Predictor)), 1);
  if (pred <= 1) return data;
  const colors = num(resolve(parms.get(N.Colors)), 1);
  const bpc = num(resolve(parms.get(N.BitsPerComponent)), 8);
  const columns = num(resolve(parms.get(N.Columns)), 1);
  return pred === 2
    ? tiffPredictor(data, colors, bpc, columns)
    : pngPredictor(data, colors, bpc, columns);
}

function num(v: PdfValue | undefined, dflt: number): number {
  return isNum(v) ? v : dflt;
}

/** PNG predictors 10–15. This is the one predictor path that is not optional: essentially every
 * cross-reference stream in the wild uses Predictor 12. */
function pngPredictor(data: Uint8Array, colors: number, bpc: number, columns: number): Uint8Array {
  const bpp = Math.max(1, Math.ceil((colors * bpc) / 8));
  const rowLen = Math.ceil((colors * bpc * columns) / 8);
  const stride = rowLen + 1;
  const rows = Math.floor(data.length / stride);
  const out = new Uint8Array(rows * rowLen);

  let prev = new Uint8Array(rowLen); // implicit zero row above the first
  for (let r = 0; r < rows; r++) {
    const ft = data[r * stride]!;
    const src = r * stride + 1;
    const dst = r * rowLen;
    const cur = out.subarray(dst, dst + rowLen);
    cur.set(data.subarray(src, src + rowLen));

    switch (ft) {
      case 0:
        break; // None
      case 1: // Sub
        for (let i = bpp; i < rowLen; i++) cur[i] = (cur[i]! + cur[i - bpp]!) & 0xff;
        break;
      case 2: // Up
        for (let i = 0; i < rowLen; i++) cur[i] = (cur[i]! + prev[i]!) & 0xff;
        break;
      case 3: // Average
        for (let i = 0; i < rowLen; i++) {
          const left = i >= bpp ? cur[i - bpp]! : 0;
          cur[i] = (cur[i]! + ((left + prev[i]!) >> 1)) & 0xff;
        }
        break;
      case 4: // Paeth
        for (let i = 0; i < rowLen; i++) {
          const a = i >= bpp ? cur[i - bpp]! : 0;
          const b = prev[i]!;
          const c = i >= bpp ? prev[i - bpp]! : 0;
          const p = a + b - c;
          const pa = Math.abs(p - a),
            pb = Math.abs(p - b),
            pc = Math.abs(p - c);
          cur[i] = (cur[i]! + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 0xff;
        }
        break;
      default:
        break; // unknown filter type: leave the row as-is
    }
    prev = cur;
  }
  return out;
}

function tiffPredictor(data: Uint8Array, colors: number, bpc: number, columns: number): Uint8Array {
  if (bpc !== 8) return data; // sub-byte TIFF prediction is vanishingly rare in PDFs
  const rowLen = colors * columns;
  for (let r = 0; r + rowLen <= data.length; r += rowLen) {
    for (let i = colors; i < rowLen; i++)
      data[r + i] = (data[r + i]! + data[r + i - colors]!) & 0xff;
  }
  return data;
}

// ---- byte filters ---------------------------------------------------------------------------

function asciiHexDecode(data: Uint8Array): Uint8Array {
  const out = new Uint8Array((data.length >> 1) + 1);
  let n = 0,
    hi = -1;
  for (let i = 0; i < data.length; i++) {
    const b = data[i]!;
    if (b === 0x3e) break; // '>'
    const v = HEX_VAL[b]!;
    if (v < 0) continue;
    if (hi < 0) hi = v;
    else {
      out[n++] = (hi << 4) | v;
      hi = -1;
    }
  }
  if (hi >= 0) out[n++] = hi << 4;
  return out.subarray(0, n);
}

function ascii85Decode(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(Math.ceil((data.length * 4) / 5) + 4);
  let n = 0,
    tuple = 0,
    count = 0;
  let i = 0;
  if (data[0] === 0x3c && data[1] === 0x7e) i = 2; // optional <~
  for (; i < data.length; i++) {
    const b = data[i]!;
    if (b === 0x7e) break; // ~>
    if (b <= 0x20 || b === 0x0a || b === 0x0d) continue;
    if (b === 0x7a && count === 0) {
      out[n++] = 0;
      out[n++] = 0;
      out[n++] = 0;
      out[n++] = 0;
      continue;
    } // 'z'
    if (b < 0x21 || b > 0x75) continue;
    tuple = tuple * 85 + (b - 0x21);
    if (++count === 5) {
      out[n++] = (tuple >>> 24) & 0xff;
      out[n++] = (tuple >>> 16) & 0xff;
      out[n++] = (tuple >>> 8) & 0xff;
      out[n++] = tuple & 0xff;
      tuple = 0;
      count = 0;
    }
  }
  if (count > 0) {
    for (let k = count; k < 5; k++) tuple = tuple * 85 + 84;
    const bytes = [
      (tuple >>> 24) & 0xff,
      (tuple >>> 16) & 0xff,
      (tuple >>> 8) & 0xff,
      tuple & 0xff,
    ];
    for (let k = 0; k < count - 1; k++) out[n++] = bytes[k]!;
  }
  return out.subarray(0, n);
}

function runLengthDecode(data: Uint8Array, max: number): Uint8Array {
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (let i = 0; i < data.length;) {
    if (total > max) break; // run-length reaches 128:1; bound it like inflate
    const l = data[i++]!;
    if (l === 128) break;
    if (l < 128) {
      const c = data.subarray(i, i + l + 1);
      chunks.push(c);
      total += c.length;
      i += l + 1;
    } else {
      const b = data[i++]!;
      const c = new Uint8Array(257 - l).fill(b);
      chunks.push(c);
      total += c.length;
    }
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

function lzwDecode(data: Uint8Array, early: number, max: number): Uint8Array {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const dict: Uint8Array[] = new Array(4096);
  for (let i = 0; i < 256; i++) dict[i] = Uint8Array.of(i);
  let next = 258,
    codeLen = 9,
    prev: Uint8Array | null = null;
  let bitBuf = 0,
    bitCnt = 0;

  const push = (b: Uint8Array) => {
    chunks.push(b);
    total += b.length;
  };

  for (let i = 0; i < data.length;) {
    if (total > max) break; // LZW is likewise unbounded in the output direction
    while (bitCnt < codeLen && i < data.length) {
      bitBuf = (bitBuf << 8) | data[i++]!;
      bitCnt += 8;
    }
    if (bitCnt < codeLen) break;
    const code = (bitBuf >>> (bitCnt - codeLen)) & ((1 << codeLen) - 1);
    bitCnt -= codeLen;

    if (code === 256) {
      next = 258;
      codeLen = 9;
      prev = null;
      continue;
    }
    if (code === 257) break;

    let entry: Uint8Array;
    if (code < next && dict[code]) entry = dict[code]!;
    else if (prev) {
      entry = new Uint8Array(prev.length + 1);
      entry.set(prev);
      entry[prev.length] = prev[0]!;
    } else break;

    push(entry);
    if (prev && next < 4096) {
      const ne = new Uint8Array(prev.length + 1);
      ne.set(prev);
      ne[prev.length] = entry[0]!;
      dict[next++] = ne;
    }
    prev = entry;
    if (next + early - 1 >= 1 << codeLen && codeLen < 12) codeLen++;
  }

  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}
