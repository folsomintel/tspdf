/** The object model.
 *
 * Design notes that matter for speed:
 *  - Strings are *views* (buf + start + end), never copies. `.text` decodes on demand; a form walk
 *    reads maybe 1% of the strings in a document, so decoding eagerly is nearly all waste.
 *  - Refs are interned, so `a === b` is a valid identity test and cycle detection is a Set of
 *    objects rather than of "num_gen" strings.
 *  - Dicts key on the interned `Name` singleton. Insertion order is preserved (Map does), which
 *    incremental save needs in order to re-emit a dict without reordering it.
 *  - Nothing here resolves references. Resolution lives on the document, which owns the cache —
 *    that is what keeps the graph lazy. */
import { HEX_VAL, C } from "./bytes.ts";
import { decodePdfDoc } from "./encoding.ts";
import type { Name } from "./names.ts";

export type PdfValue =
  | null
  | boolean
  | number
  | Name
  | PdfString
  | PdfValue[]
  | PdfDict
  | PdfStream
  | Ref;

export class Ref {
  constructor(
    readonly num: number,
    readonly gen: number,
  ) {}
  toString(): string {
    return `${this.num} ${this.gen} R`;
  }
}

const refPool = new Map<number, Ref>();
export function refOf(num: number, gen: number): Ref {
  const key = num * 65536 + (gen & 0xffff);
  let r = refPool.get(key);
  if (!r) {
    r = new Ref(num, gen);
    refPool.set(key, r);
  }
  return r;
}

/** Supplied by the document when the file is encrypted. Kept as a structural interface so
 * objects.ts has no import edge to security.ts — a reader for unencrypted files tree-shakes the
 * whole security handler away. */
export interface StringOwner {
  num: number;
  gen: number;
  dec: { decryptString(data: Uint8Array, num: number, gen: number): Uint8Array };
}

/** A PDF string kept as a byte view. Escape processing, decryption, and text decoding are all
 * deferred to first read — a form walk looks at a tiny fraction of a document's strings. */
export class PdfString {
  private _bytes: Uint8Array | null = null;
  private _text: string | null = null;
  /** Set by the parser when the containing object is encrypted. */
  owner: StringOwner | null = null;

  constructor(
    private readonly buf: Uint8Array,
    readonly start: number,
    readonly end: number,
    readonly hex: boolean,
  ) {}

  /** A string whose bytes are already final — no escape decoding, no decryption. Used when we
   * build a value ourselves rather than reading one out of a file. Going through the normal
   * constructor would re-run decodeLiteral() over the bytes and eat any 0x5c in them. */
  static fromBytes(b: Uint8Array): PdfString {
    const s = new PdfString(b, 0, b.length, false);
    s._bytes = b;
    return s;
  }

  /** Raw string bytes with `\` escapes (literal) or nibble pairs (hex) resolved, then decrypted
   * if the document has a security handler. */
  get bytes(): Uint8Array {
    if (this._bytes) return this._bytes;
    let b = this.hex ? this.decodeHex() : this.decodeLiteral();
    if (this.owner) b = this.owner.dec.decryptString(b, this.owner.num, this.owner.gen);
    return (this._bytes = b);
  }

  private decodeHex(): Uint8Array {
    const { buf, start, end } = this;
    const out = new Uint8Array((end - start + 1) >> 1);
    let n = 0,
      hi = -1;
    for (let i = start; i < end; i++) {
      const v = HEX_VAL[buf[i]!]!;
      if (v < 0) continue;
      if (hi < 0) hi = v;
      else {
        out[n++] = (hi << 4) | v;
        hi = -1;
      }
    }
    if (hi >= 0) out[n++] = hi << 4; // odd digit count: trailing 0 implied
    return out.subarray(0, n);
  }

  private decodeLiteral(): Uint8Array {
    const { buf, start, end } = this;
    const out = new Uint8Array(end - start);
    let n = 0;
    for (let i = start; i < end; i++) {
      const b = buf[i]!;
      if (b !== C.BACKSLASH) {
        out[n++] = b;
        continue;
      }
      const c = buf[++i];
      if (c === undefined) break;
      switch (c) {
        case 0x6e:
          out[n++] = C.LF;
          break; // \n
        case 0x72:
          out[n++] = C.CR;
          break; // \r
        case 0x74:
          out[n++] = C.TAB;
          break; // \t
        case 0x62:
          out[n++] = 0x08;
          break; // \b
        case 0x66:
          out[n++] = C.FF;
          break; // \f
        case C.LF:
          break; // line continuation
        case C.CR:
          if (buf[i + 1] === C.LF) i++;
          break;
        default:
          if (c >= 0x30 && c <= 0x37) {
            // \ooo octal, 1-3 digits
            let v = c - 0x30;
            for (let k = 0; k < 2; k++) {
              const d = buf[i + 1];
              if (d === undefined || d < 0x30 || d > 0x37) break;
              v = v * 8 + (d - 0x30);
              i++;
            }
            out[n++] = v & 0xff;
          } else out[n++] = c; // \( \) \\ and any other: literal
      }
    }
    return out.subarray(0, n);
  }

  /** Text per PDF 32000-1 7.9.2.2: UTF-16BE when the BOM is present, UTF-8 when the (PDF 2.0)
   * UTF-8 BOM is, otherwise PDFDocEncoding. */
  get text(): string {
    if (this._text !== null) return this._text;
    const b = this.bytes;
    let s = "";
    if (b.length >= 2 && b[0] === 0xfe && b[1] === 0xff) {
      for (let i = 2; i + 1 < b.length; i += 2) s += String.fromCharCode((b[i]! << 8) | b[i + 1]!);
    } else if (b.length >= 3 && b[0] === 0xef && b[1] === 0xbb && b[2] === 0xbf) {
      s = new TextDecoder("utf-8").decode(b.subarray(3));
    } else {
      s = decodePdfDoc(b);
    }
    return (this._text = s);
  }

  toString(): string {
    return this.text;
  }
}

export class PdfDict {
  readonly map = new Map<string, [Name, PdfValue]>();

  get(key: Name): PdfValue | undefined {
    return this.map.get(key.text)?.[1];
  }
  has(key: Name): boolean {
    return this.map.has(key.text);
  }
  set(key: Name, v: PdfValue): void {
    this.map.set(key.text, [key, v]);
  }
  delete(key: Name): boolean {
    return this.map.delete(key.text);
  }
  get size(): number {
    return this.map.size;
  }
  *keys(): IterableIterator<Name> {
    for (const [, [k]] of this.map) yield k;
  }
  *entries(): IterableIterator<[Name, PdfValue]> {
    for (const [, kv] of this.map) yield kv;
  }
}

export class PdfStream extends PdfDict {
  /** Byte range of the *raw* (still encoded) stream data in the source buffer. */
  rawStart = 0;
  rawEnd = 0;
  /** Owning indirect object, needed to derive the per-object decryption key. */
  objNum = 0;
  objGen = 0;
  /** Set when the stream body is synthetic (a stream we built, or one already decoded). A stream
   * read from the file keeps this null, and its bytes are already in whatever encrypted form the
   * file stores — so writing it back verbatim is correct and must not re-encrypt. */
  rawOverride: Uint8Array | null = null;
  /** Cross-reference streams are never encrypted, even in an encrypted document. */
  noEncrypt = false;
  private _decoded: Uint8Array | null = null;

  raw(buf: Uint8Array): Uint8Array {
    return this.rawOverride ?? buf.subarray(this.rawStart, this.rawEnd);
  }

  cached(): Uint8Array | null {
    return this._decoded;
  }
  cache(v: Uint8Array): Uint8Array {
    return (this._decoded = v);
  }
}

// ---- narrow helpers (used everywhere; kept tiny so they inline) ----------------------------

export function isDict(v: PdfValue | undefined): v is PdfDict {
  return v instanceof PdfDict;
}
export function isStream(v: PdfValue | undefined): v is PdfStream {
  return v instanceof PdfStream;
}
export function isRef(v: PdfValue | undefined): v is Ref {
  return v instanceof Ref;
}
export function isString(v: PdfValue | undefined): v is PdfString {
  return v instanceof PdfString;
}
export function isArray(v: PdfValue | undefined): v is PdfValue[] {
  return Array.isArray(v);
}
export function isNum(v: PdfValue | undefined): v is number {
  return typeof v === "number";
}
/** A name, narrowed properly. Without this, every `dict.get(someValue)` needed an `as never`
 * cast — five of them had accumulated, each hiding the fact that the value was unverified. */
export function isName(v: PdfValue | undefined): v is Name {
  return typeof v === "object" && v !== null && "id" in v && "text" in v;
}

/** A PDF text string from JS text.
 *
 * There were three of these — Latin-1-only copies in synthesize.ts and attachments.ts, and a
 * UTF-16-aware one in form.ts — so whether an accented filename survived depended on which module
 * happened to write it. This is the UTF-16-aware behaviour, everywhere. */
export function pdfText(s: string): PdfString {
  let ascii = true;
  for (let i = 0; i < s.length; i++)
    if (s.charCodeAt(i) > 0xff) {
      ascii = false;
      break;
    }
  if (ascii) return PdfString.fromBytes(Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff));
  const out = new Uint8Array(2 + s.length * 2);
  out[0] = 0xfe;
  out[1] = 0xff;
  for (let i = 0; i < s.length; i++) {
    out[2 + i * 2] = s.charCodeAt(i) >> 8;
    out[3 + i * 2] = s.charCodeAt(i) & 0xff;
  }
  return PdfString.fromBytes(out);
}
