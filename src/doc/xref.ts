/** Cross-reference reading.
 *
 * This is the whole basis of the lazy design: the xref is a byte-offset index, so opening a
 * document means reading the trailer and one (usually small) table — not parsing the body. On a
 * 2.4MB form that is a few hundred microseconds, after which every object is a seek away.
 *
 * Entries live in parallel typed arrays rather than an array of {type, offset, gen} objects: for a
 * 50k-object document that is 3 allocations instead of 50k, and the whole table fits in L2.
 *
 * Both xref flavours are supported (classic tables, xref streams) plus the hybrid /XRefStm, and a
 * full-scan reconstruction for the depressingly common case where the offsets are simply wrong. */
import { Parser } from "../core/parser.ts";
import { Lexer, T, KW } from "../core/lexer.ts";
import { ascii, lastIndexOfBytes, indexOfBytes, IS_DIGIT, IS_WS } from "../core/bytes.ts";
import { N, nameOf } from "../core/names.ts";
import { Deadline } from "../core/deadline.ts";

const nameCatalog = /* @__PURE__ */ nameOf("Catalog");
import {
  PdfDict,
  isDict,
  isNum,
  isRef,
  isStream,
  isArray,
  type PdfValue,
  type PdfStream,
} from "../core/objects.ts";
import { decodeStream } from "../codec/filters.ts";

export const ENTRY_FREE = 0;
export const ENTRY_NORMAL = 1;
export const ENTRY_COMPRESSED = 2;

const STARTXREF = /* @__PURE__ */ ascii("startxref");
const TRAILER = /* @__PURE__ */ ascii("trailer");
const OBJ = /* @__PURE__ */ ascii(" obj");

/** Hard ceiling on the object table, independent of what the file claims.
 *
 * An indirect object needs at least "N 0 obj" bytes to exist, so no valid object number can exceed
 * the file length — but a fuzzed file will happily declare object 30080000009 in 82 bytes, and
 * growing the table to fit it is an instant out-of-memory. Bound by the file size, with an
 * absolute cap for the pathological case of a huge file with huge numbers. */
const ABSOLUTE_MAX_OBJECTS = 1 << 23; // 8M objects ≈ 100MB of table

export function objectLimitFor(buf: Uint8Array): number {
  return Math.min(ABSOLUTE_MAX_OBJECTS, Math.max(1024, buf.length));
}

export class XrefTable {
  type: Uint8Array;
  /** offset for NORMAL, containing-ObjStm object number for COMPRESSED */
  a: Float64Array;
  /** generation for NORMAL, index-within-ObjStm for COMPRESSED */
  b: Uint32Array;

  /** Object numbers at or above this are ignored outright. */
  readonly limit: number;

  constructor(size: number, limit = ABSOLUTE_MAX_OBJECTS) {
    this.limit = limit;
    const n = Math.min(size, limit);
    this.type = new Uint8Array(n);
    this.a = new Float64Array(n);
    this.b = new Uint32Array(n);
  }

  get capacity(): number {
    return this.type.length;
  }

  grow(size: number): void {
    size = Math.min(size, this.limit);
    if (size <= this.type.length) return;
    const t = new Uint8Array(size);
    t.set(this.type);
    this.type = t;
    const a = new Float64Array(size);
    a.set(this.a);
    this.a = a;
    const b = new Uint32Array(size);
    b.set(this.b);
    this.b = b;
  }

  /** First writer wins: xref sections are walked newest-first, so an entry already set came from a
   * more recent update and must not be overwritten by an older one. */
  setIfAbsent(num: number, type: number, a: number, b: number): void {
    if (num < 0 || num >= this.limit) return;
    if (num >= this.type.length) this.grow(Math.max(num + 1, this.type.length * 2));
    if (this.type[num] !== ENTRY_FREE) return;
    this.type[num] = type;
    this.a[num] = a;
    this.b[num] = b;
  }

  set(num: number, type: number, a: number, b: number): void {
    if (num < 0 || num >= this.limit) return;
    if (num >= this.type.length) this.grow(Math.max(num + 1, this.type.length * 2));
    this.type[num] = type;
    this.a[num] = a;
    this.b[num] = b;
  }
}

export interface XrefResult {
  xref: XrefTable;
  trailer: PdfDict;
  /** True when the table came from a recovery scan rather than the file's own xref. */
  reconstructed: boolean;
  /** True when the newest xref section was a stream (drives which flavour we append on save). */
  usedXrefStream: boolean;
  /** Byte offset of the newest xref section — becomes /Prev in an incremental update. */
  startxref: number;
}

/** `deadline` bounds the recovery scan. It is a parameter rather than something the document
 * installs afterwards because xref parsing happens during construction — `open()` used to assign
 * `doc.deadline` only after `readXref` had already returned, so `timeoutMs` could not bound the
 * single most expensive thing a hostile file makes you do. */
export function readXref(buf: Uint8Array, deadline: Deadline = Deadline.none()): XrefResult {
  try {
    const r = readXrefChain(buf);
    if (r && hasUsableRoot(buf, r)) return r;
  } catch {
    /* fall through to reconstruction */
  }
  return reconstruct(buf, deadline);
}

function hasUsableRoot(buf: Uint8Array, r: XrefResult): boolean {
  const root = r.trailer.get(N.Root);
  if (root === undefined) return false;
  // Spot-check that the Root offset actually lands on an object header. A trailer that points
  // into the middle of a stream is the classic signature of a file that needs reconstruction.
  if (isRef(root)) {
    const num = root.num;
    if (num >= r.xref.capacity) return false;
    if (r.xref.type[num] === ENTRY_COMPRESSED) return true;
    const off = r.xref.a[num]!;
    if (off <= 0 || off >= buf.length) return false;
    const lex = new Lexer(buf, off);
    return lex.next() === T.Int && lex.num === num;
  }
  return false;
}

function readXrefChain(buf: Uint8Array): XrefResult | null {
  const sxPos = lastIndexOfBytes(buf, STARTXREF, buf.length - 1);
  if (sxPos < 0) return null;
  const lex = new Lexer(buf, sxPos + STARTXREF.length);
  if (lex.next() !== T.Int) return null;

  const xref = new XrefTable(1024, objectLimitFor(buf));
  const startxref = lex.num;
  let trailer: PdfDict | null = null;
  let usedXrefStream = false;

  const seen = new Set<number>();
  const queue: number[] = [startxref];
  let first = true;

  while (queue.length) {
    const off = queue.shift()!;
    if (off < 0 || off >= buf.length || seen.has(off)) continue;
    seen.add(off);

    const section = readSection(buf, off, xref);
    if (!section) continue;
    if (first) {
      usedXrefStream = section.isStream;
      first = false;
    }
    if (!trailer) trailer = section.trailer;
    else for (const [k, v] of section.trailer.entries()) if (!trailer.has(k)) trailer.set(k, v);

    const prev = section.trailer.get(N.Prev);
    if (isNum(prev)) queue.push(prev);
    const hybrid = section.trailer.get(N.XRefStm);
    if (isNum(hybrid)) queue.push(hybrid);
  }

  if (!trailer) return null;
  return { xref, trailer, reconstructed: false, usedXrefStream, startxref };
}

interface Section {
  trailer: PdfDict;
  isStream: boolean;
}

function readSection(buf: Uint8Array, off: number, xref: XrefTable): Section | null {
  const lex = new Lexer(buf, off);
  const k = lex.next();

  if (k === T.Keyword && lex.kw === KW.xref) return readClassic(buf, lex, xref);

  // Otherwise expect `N G obj <</Type/XRef …>> stream`
  const parser = new Parser(buf, off);
  const ind = parser.parseIndirect();
  if (!ind || !isStream(ind.value)) return null;
  return readXrefStream(buf, ind.value, xref);
}

/** Classic table. Parsed with the lexer rather than by 20-byte arithmetic, because real files
 * deviate from the fixed-width layout constantly (short lines, extra spaces, CR-only EOLs). */
function readClassic(buf: Uint8Array, lex: Lexer, xref: XrefTable): Section | null {
  for (;;) {
    const mark = lex.save();
    const k = lex.next();
    if (k === T.Keyword && lex.kw === KW.trailer) break;
    if (k !== T.Int) {
      lex.restore(mark);
      break;
    }
    const first = lex.num;
    if (lex.next() !== T.Int) return null;
    const count = lex.num;
    if (count < 0 || count > xref.limit) return null;

    for (let i = 0; i < count; i++) {
      if (lex.next() !== T.Int) return null;
      const a = lex.num;
      if (lex.next() !== T.Int) return null;
      const gen = lex.num;
      const kk = lex.next();
      if (kk !== T.Keyword) return null;
      if (lex.kw === KW.n) xref.setIfAbsent(first + i, ENTRY_NORMAL, a, gen);
      // 'f' (free) entries stay ENTRY_FREE
    }
  }

  // The loop above stops having consumed `trailer`; the dict starts at the cursor. If it does not
  // parse there, the section was malformed — search forward for the keyword instead.
  let trailerDict = new Parser(buf, lex.pos).parseValue();
  if (!isDict(trailerDict)) {
    const found = indexOfBytes(buf, TRAILER, lex.pos);
    if (found < 0) return null;
    trailerDict = new Parser(buf, found + TRAILER.length).parseValue();
    if (!isDict(trailerDict)) return null;
  }
  return { trailer: trailerDict, isStream: false };
}

function readXrefStream(buf: Uint8Array, stream: PdfStream, xref: XrefTable): Section | null {
  const w = stream.get(N.W);
  if (!isArray(w)) return null;
  const widths = w.map((x) => (isNum(x) ? x : 0));
  const [w0 = 1, w1 = 0, w2 = 0] = widths;

  const { data } = decodeStream(stream, stream.raw(buf), (v) => v);
  const rowLen = w0 + w1 + w2;
  if (rowLen <= 0) return null;

  const sizeRaw = stream.get(N.Size);
  const size = isNum(sizeRaw) ? sizeRaw : 0;
  let index: number[];
  const idxRaw = stream.get(N.Index);
  if (isArray(idxRaw)) index = idxRaw.map((x) => (isNum(x) ? x : 0));
  else index = [0, size];

  let p = 0;
  for (let s = 0; s + 1 < index.length; s += 2) {
    const first = index[s]!;
    const count = index[s + 1]!;
    for (let i = 0; i < count; i++) {
      if (p + rowLen > data.length) break;
      const type = w0 === 0 ? 1 : readField(data, p, w0);
      const a = readField(data, p + w0, w1);
      const b = readField(data, p + w0 + w1, w2);
      p += rowLen;
      if (type === ENTRY_NORMAL) xref.setIfAbsent(first + i, ENTRY_NORMAL, a, b);
      else if (type === ENTRY_COMPRESSED) xref.setIfAbsent(first + i, ENTRY_COMPRESSED, a, b);
    }
  }

  const trailer = new PdfDict();
  for (const [k, v] of stream.entries()) trailer.set(k, v);
  return { trailer, isStream: true };
}

function readField(data: Uint8Array, off: number, width: number): number {
  let v = 0;
  for (let i = 0; i < width; i++) v = v * 256 + data[off + i]!;
  return v;
}

// ---- recovery -------------------------------------------------------------------------------

/** Scan the whole file for `N G obj` headers, returning object number -> byte offset.
 *
 * Used both for full reconstruction and, more often, as a targeted repair: a file can have a
 * perfectly good trailer and Root while individual xref offsets are stale, in which case those
 * objects resolve to nothing and the pages they hold disappear silently. Scanning once on the
 * first such failure recovers them. */
export function scanObjectOffsets(buf: Uint8Array): Map<number, number> {
  const found = new Map<number, number>();
  let pos = 0;
  for (;;) {
    const at = indexOfBytes(buf, OBJ, pos);
    if (at < 0) break;
    pos = at + OBJ.length;
    let j = at;
    while (j > 0 && IS_DIGIT[buf[j - 1]!]) j--;
    if (j === at) continue;
    const genStart = j;
    let k = genStart;
    while (k > 0 && IS_WS[buf[k - 1]!]) k--;
    if (k === genStart) continue;
    let m = k;
    while (m > 0 && IS_DIGIT[buf[m - 1]!]) m--;
    if (m === k) continue;
    let num = 0;
    for (let q = m; q < k; q++) num = num * 10 + (buf[q]! - 0x30);
    found.set(num, m); // later definitions win, matching incremental-update semantics
  }
  return found;
}

/** Scan the whole file for `N G obj` headers. Later definitions win, which matches how a reader
 * should interpret incremental updates when the xref is untrustworthy. */
function reconstruct(buf: Uint8Array, deadline: Deadline = Deadline.none()): XrefResult {
  const xref = new XrefTable(1024, objectLimitFor(buf));
  let pos = 0;
  for (;;) {
    if (deadline.expired()) break; // partial table beats a wedged process
    const at = indexOfBytes(buf, OBJ, pos);
    if (at < 0) break;
    pos = at + OBJ.length;

    // walk back over "N G" immediately preceding " obj"
    const i = at;
    let j = i;
    while (j > 0 && IS_DIGIT[buf[j - 1]!]) j--;
    if (j === i) continue;
    const genStart = j;
    let k = genStart;
    while (k > 0 && IS_WS[buf[k - 1]!]) k--;
    if (k === genStart) continue;
    let m = k;
    while (m > 0 && IS_DIGIT[buf[m - 1]!]) m--;
    if (m === k) continue;

    let num = 0;
    for (let q = m; q < k; q++) num = num * 10 + (buf[q]! - 0x30);
    xref.set(num, ENTRY_NORMAL, m, 0);
  }

  // Trailer: prefer a real one, else synthesise from whichever object is the catalog.
  const trailer = new PdfDict();
  let tPos = buf.length;
  for (;;) {
    const at = lastIndexOfBytes(buf, TRAILER, tPos - 1);
    if (at < 0) break;
    const d = new Parser(buf, at + TRAILER.length).parseValue();
    if (isDict(d) && d.has(N.Root)) {
      for (const [k, v] of d.entries()) if (!trailer.has(k)) trailer.set(k, v);
      break;
    }
    tPos = at;
  }

  return { xref, trailer, reconstructed: true, usedXrefStream: false, startxref: -1 };
}

/** Used by the document when a reconstructed trailer has no /Root: find /Type /Catalog by brute
 * force. Separate from reconstruct() so the cost is only paid when it is actually needed. */
export function findCatalogNum(
  xref: XrefTable,
  getObj: (n: number) => PdfValue,
  expired: () => boolean = () => false,
): number {
  for (let n = 1; n < xref.capacity; n++) {
    if (expired()) return -1;
    if (xref.type[n] !== ENTRY_NORMAL) continue;
    const v = getObj(n);
    if (isDict(v) && v.get(N.Type) === nameCatalog) return n;
  }
  return -1;
}
