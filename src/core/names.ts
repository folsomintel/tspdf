/** Interned PDF names.
 *
 * /Type, /Annots, /Widget, /Kids, /FT ... are the most-repeated tokens in any PDF. A naive parser
 * allocates a fresh JS string for every occurrence; on a 2.4MB form that is hundreds of thousands
 * of short-lived strings. Here a name is interned to a singleton `Name` carrying a dense integer
 * id, so dictionary lookup is a Map<number, …> hit and comparison is `===` on an object.
 *
 * Interning happens straight from the byte range — `intern()` never builds a string unless the
 * name is genuinely new, so steady-state parsing allocates nothing. */
import { bytesEqual, hashBytes, HEX_VAL, C } from "./bytes.ts";

export class Name {
  private _text: string | null = null;
  constructor(
    readonly id: number,
    private readonly bytes: Uint8Array,
  ) {}

  /** Decoded text. Lazy: most names are only ever compared, never read. */
  get text(): string {
    if (this._text === null) {
      let s = "";
      for (let i = 0; i < this.bytes.length; i++) s += String.fromCharCode(this.bytes[i]!);
      this._text = s;
    }
    return this._text;
  }

  toString(): string {
    return "/" + this.text;
  }
}

const byHash = new Map<number, Name[]>();
const canonical: Uint8Array[] = [];
let nextId = 0;
let overflowed = 0;

/** Ceiling on the process-global intern table.
 *
 * The table is permanent by design — `Name` identity has to be stable for the lifetime of every
 * document that holds one — which made it a memory-DoS primitive: a document declaring 20k junk
 * keys left all 20k reachable forever, so a long-lived service grew without bound on every
 * request. Past the cap, names are still returned, just not interned. That is safe because
 * `PdfDict` keys on decoded text rather than object identity, so an un-interned name compares and
 * looks up exactly like an interned one; it only costs the fast path.
 *
 * Real documents are nowhere near this. The whole 932-file hostile corpus interns a few thousand. */
const MAX_INTERNED = 1 << 16;

/** Intern the name whose *decoded* bytes are buf[start,end). Callers that must handle `#xx`
 * escapes should use `internEscaped`. */
export function intern(buf: Uint8Array, start: number, end: number): Name {
  const h = hashBytes(buf, start, end);
  let bucket = byHash.get(h);
  if (bucket) {
    for (let i = 0; i < bucket.length; i++) {
      const cand = canonical[bucket[i]!.id]!;
      if (bytesEqual(buf, start, end, cand, 0, cand.length)) return bucket[i]!;
    }
  } else {
    bucket = [];
    byHash.set(h, bucket);
  }
  const bytes = buf.slice(start, end); // copy: the source buffer outlives us, but slices of a
  if (nextId >= MAX_INTERNED) {
    // Un-interned: correct, just not deduplicated. Collectable with the document that holds it.
    overflowed++;
    return new Name(-1, bytes);
  }
  const name = new Name(nextId++, bytes); // multi-MB file would pin it needlessly
  canonical.push(bytes);
  bucket.push(name);
  return name;
}

/** How many names were handed out un-interned because the table was full. Non-zero means some
 * document pushed past `MAX_INTERNED`; it is a slow-path signal, not an error. */
export function internOverflowCount(): number {
  return overflowed;
}

/** Intern a name token that may contain `#xx` hex escapes. The fast path (no '#', the
 * overwhelming majority) delegates to `intern` with zero copying. */
export function internEscaped(buf: Uint8Array, start: number, end: number): Name {
  let hasHash = false;
  for (let i = start; i < end; i++)
    if (buf[i] === C.HASH) {
      hasHash = true;
      break;
    }
  if (!hasHash) return intern(buf, start, end);

  const out = new Uint8Array(end - start);
  let n = 0;
  for (let i = start; i < end; i++) {
    if (buf[i] === C.HASH && i + 2 < end) {
      const hi = HEX_VAL[buf[i + 1]!]!;
      const lo = HEX_VAL[buf[i + 2]!]!;
      if (hi >= 0 && lo >= 0) {
        out[n++] = (hi << 4) | lo;
        i += 2;
        continue;
      }
    }
    out[n++] = buf[i]!;
  }
  return intern(out, 0, n);
}

export function nameOf(text: string): Name {
  const b = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) b[i] = text.charCodeAt(i) & 0xff;
  return intern(b, 0, b.length);
}

/** Pre-interned names the core touches on every document. Declaring them up front also keeps
 * their ids small and dense, which matters if dict storage ever moves to a flat array. */
export const N = {
  Type: nameOf("Type"),
  Subtype: nameOf("Subtype"),
  Length: nameOf("Length"),
  Filter: nameOf("Filter"),
  DecodeParms: nameOf("DecodeParms"),
  DP: nameOf("DP"),
  Root: nameOf("Root"),
  Size: nameOf("Size"),
  Prev: nameOf("Prev"),
  XRefStm: nameOf("XRefStm"),
  W: nameOf("W"),
  Index: nameOf("Index"),
  Encrypt: nameOf("Encrypt"),
  ID: nameOf("ID"),
  Info: nameOf("Info"),
  ObjStm: nameOf("ObjStm"),
  XRef: nameOf("XRef"),
  N: nameOf("N"),
  First: nameOf("First"),
  Extends: nameOf("Extends"),
  Pages: nameOf("Pages"),
  Page: nameOf("Page"),
  Kids: nameOf("Kids"),
  Count: nameOf("Count"),
  Parent: nameOf("Parent"),
  MediaBox: nameOf("MediaBox"),
  CropBox: nameOf("CropBox"),
  Resources: nameOf("Resources"),
  Contents: nameOf("Contents"),
  Rotate: nameOf("Rotate"),
  Annots: nameOf("Annots"),
  Widget: nameOf("Widget"),
  Rect: nameOf("Rect"),
  AcroForm: nameOf("AcroForm"),
  Fields: nameOf("Fields"),
  T: nameOf("T"),
  TU: nameOf("TU"),
  FT: nameOf("FT"),
  Ff: nameOf("Ff"),
  V: nameOf("V"),
  DV: nameOf("DV"),
  DA: nameOf("DA"),
  Opt: nameOf("Opt"),
  MaxLen: nameOf("MaxLen"),
  AP: nameOf("AP"),
  AS: nameOf("AS"),
  AA: nameOf("AA"),
  F: nameOf("F"),
  JS: nameOf("JS"),
  S: nameOf("S"),
  Tx: nameOf("Tx"),
  Btn: nameOf("Btn"),
  Ch: nameOf("Ch"),
  Sig: nameOf("Sig"),
  NeedAppearances: nameOf("NeedAppearances"),
  FlateDecode: nameOf("FlateDecode"),
  Fl: nameOf("Fl"),
  LZWDecode: nameOf("LZWDecode"),
  LZW: nameOf("LZW"),
  ASCIIHexDecode: nameOf("ASCIIHexDecode"),
  AHx: nameOf("AHx"),
  ASCII85Decode: nameOf("ASCII85Decode"),
  A85: nameOf("A85"),
  RunLengthDecode: nameOf("RunLengthDecode"),
  RL: nameOf("RL"),
  Crypt: nameOf("Crypt"),
  Identity: nameOf("Identity"),
  Predictor: nameOf("Predictor"),
  Colors: nameOf("Colors"),
  EarlyChange: nameOf("EarlyChange"),
  BitsPerComponent: nameOf("BitsPerComponent"),
  Columns: nameOf("Columns"),
  Linearized: nameOf("Linearized"),
  Metadata: nameOf("Metadata"),
} as const;

export function nameCount(): number {
  return nextId;
}
