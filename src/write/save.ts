/** Append-only incremental save.
 *
 * The point of the whole prototype. A PDF incremental update is: the original bytes, verbatim,
 * followed by the objects that changed and a new cross-reference section whose /Prev points at the
 * old one. Filling fifty fields in a 5MB form therefore writes ~10KB — it does not rewrite 5MB.
 *
 * mupdf's saveToBuffer("") re-serialises the entire document (canopy-ts/src/fill/fill.ts:42 notes
 * it "returns an fz_buffer holding a full copy"); even its "incremental" mode re-parses on open.
 * Because this writer works against a live PdfDocument that is already parsed, the cost is
 * proportional to the number of changed objects and nothing else. */
import { N, type Name } from "../core/names.ts";
import {
  PdfDict,
  PdfStream,
  PdfString,
  isDict,
  isStream,
  isRef,
  isString,
  isArray,
  isName,
  type PdfValue,
} from "../core/objects.ts";
import { IS_REGULAR } from "../core/bytes.ts";
import { deflate } from "../codec/inflate.ts";
import { ENTRY_NORMAL } from "../doc/xref.ts";
import { fmtNumber } from "../core/content-ops.ts";
import type { PdfDocument } from "../doc/doc.ts";

export class ByteWriter {
  private buf: Uint8Array;
  private n = 0;
  constructor(cap = 4096) {
    this.buf = new Uint8Array(cap);
  }

  get length(): number {
    return this.n;
  }

  private ensure(extra: number): void {
    if (this.n + extra <= this.buf.length) return;
    let cap = this.buf.length * 2;
    while (cap < this.n + extra) cap *= 2;
    const b = new Uint8Array(cap);
    b.set(this.buf.subarray(0, this.n));
    this.buf = b;
  }

  byte(b: number): void {
    this.ensure(1);
    this.buf[this.n++] = b;
  }

  /** ASCII only — every literal this writer emits is structural PDF syntax. */
  str(s: string): void {
    this.ensure(s.length);
    for (let i = 0; i < s.length; i++) this.buf[this.n++] = s.charCodeAt(i) & 0xff;
  }

  bytes(b: Uint8Array): void {
    this.ensure(b.length);
    this.buf.set(b, this.n);
    this.n += b.length;
  }

  take(): Uint8Array {
    return this.buf.subarray(0, this.n);
  }
}

// ---- serialisation --------------------------------------------------------------------------

function writeName(w: ByteWriter, name: Name): void {
  w.byte(0x2f); // '/'
  const t = name.text;
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i) & 0xff;
    if (IS_REGULAR[c] && c !== 0x23) w.byte(c);
    else {
      w.str("#");
      w.str(c.toString(16).padStart(2, "0").toUpperCase());
    }
  }
}

/** Serialisation context. `enc` is non-null only inside an encrypted document, and carries the
 * object number the current value belongs to — the per-object key depends on it. */
export interface WriteCtx {
  buf: Uint8Array;
  enc: { dec: Encryptor; num: number; gen: number } | null;
}

export interface Encryptor {
  encryptString(data: Uint8Array, num: number, gen: number): Uint8Array;
  encryptStream(data: Uint8Array, num: number, gen: number): Uint8Array;
}

/** Literal-string form with the four escapes that matter. Binary-heavy strings go out as hex,
 * which is shorter than octal-escaping every byte and avoids EOL-normalisation hazards.
 *
 * Encryption happens before the hex/literal decision, not after — ciphertext is binary, so nearly
 * every string in an encrypted document ends up hex, and choosing the form first would produce a
 * literal full of escaped ciphertext. */
function writeString(w: ByteWriter, s: PdfString, ctx: WriteCtx): void {
  const b = ctx.enc ? ctx.enc.dec.encryptString(s.bytes, ctx.enc.num, ctx.enc.gen) : s.bytes;
  let binary = 0;
  for (let i = 0; i < b.length; i++) if (b[i]! < 0x20 || b[i]! > 0x7e) binary++;
  if (binary * 4 > b.length) {
    w.byte(0x3c);
    const hex = "0123456789ABCDEF";
    for (let i = 0; i < b.length; i++) {
      w.byte(hex.charCodeAt(b[i]! >> 4));
      w.byte(hex.charCodeAt(b[i]! & 0xf));
    }
    w.byte(0x3e);
    return;
  }
  w.byte(0x28); // '('
  for (let i = 0; i < b.length; i++) {
    const c = b[i]!;
    if (c === 0x28 || c === 0x29 || c === 0x5c) {
      w.byte(0x5c);
      w.byte(c);
    } else if (c < 0x20 || c > 0x7e) {
      w.str("\\");
      w.str(c.toString(8).padStart(3, "0"));
    } else w.byte(c);
  }
  w.byte(0x29);
}

function writeNumber(w: ByteWriter, v: number): void {
  w.str(fmtNumber(v));
}

export function writeValue(w: ByteWriter, v: PdfValue, ctx: WriteCtx, depth = 0): void {
  if (depth > 100) {
    w.str("null");
    return;
  }
  if (v === null || v === undefined) {
    w.str("null");
    return;
  }
  if (typeof v === "boolean") {
    w.str(v ? "true" : "false");
    return;
  }
  if (typeof v === "number") {
    writeNumber(w, v);
    return;
  }
  if (isRef(v)) {
    w.str(`${v.num} ${v.gen} R`);
    return;
  }
  if (isString(v)) {
    writeString(w, v, ctx);
    return;
  }
  if (isArray(v)) {
    w.byte(0x5b);
    for (let i = 0; i < v.length; i++) {
      if (i) w.byte(0x20);
      writeValue(w, v[i]!, ctx, depth + 1);
    }
    w.byte(0x5d);
    return;
  }
  if (isStream(v)) {
    writeStream(w, v, ctx, depth);
    return;
  }
  if (isDict(v)) {
    writeDict(w, v, ctx, depth);
    return;
  }
  if (isName(v)) {
    writeName(w, v);
    return;
  }
  // Compile-time exhaustiveness: every PdfValue variant is handled above, so `v` is `never` here.
  // Add a variant to the union and this stops building. It erases entirely at runtime, so the
  // tolerant fallback below still stands for junk that no type can describe — the input is
  // untrusted, and a writer that throws on a malformed value is worse than one that emits null.
  void (v satisfies never);
  w.str("null");
}

function writeDict(w: ByteWriter, d: PdfDict, ctx: WriteCtx, depth: number): void {
  w.str("<<");
  for (const [k, val] of d.entries()) {
    writeName(w, k);
    w.byte(0x20);
    writeValue(w, val, ctx, depth + 1);
  }
  w.str(">>");
}

/** Streams are written back with their body *unchanged* — the original encoded bytes, filters and
 * all. Re-encoding a stream we never decoded would be pure waste, and re-encoding one we did would
 * change bytes the caller did not ask to change.
 *
 * That also settles the encryption question. A stream read from the file is still in the file's
 * encrypted form, so it passes through untouched; only a synthetic body (rawOverride) is plaintext
 * and needs encrypting on the way out. */
function writeStream(w: ByteWriter, s: PdfStream, ctx: WriteCtx, depth: number): void {
  let body = s.rawOverride ?? ctx.buf.subarray(s.rawStart, s.rawEnd);
  if (ctx.enc && s.rawOverride !== null && !s.noEncrypt) {
    body = ctx.enc.dec.encryptStream(body, ctx.enc.num, ctx.enc.gen);
  }
  const clone = new PdfDict();
  for (const [k, v] of s.entries()) clone.set(k, v);
  clone.set(N.Length, body.length);
  writeDict(w, clone, ctx, depth);
  w.str("\nstream\n");
  w.bytes(body);
  w.str("\nendstream");
}

// ---- incremental update ---------------------------------------------------------------------

export interface SaveResult {
  bytes: Uint8Array;
  /** Bytes appended, i.e. everything this save actually had to write. */
  appended: number;
  objectsWritten: number;
  /** How many objects went into an object stream rather than being written standalone. */
  objectsCompressed: number;
}

export interface SaveOptions {
  /** Pack eligible objects into a compressed object stream and emit a compressed xref stream.
   *
   * Smaller output, at the cost of a document that PDF 1.4 readers cannot open. Off by default
   * because an incremental update should stay as boring as possible. */
  compress?: boolean;
}

/** The generation an existing object was stored under. Appending a gen-1 object as "N 0 obj"
 * leaves every `N 1 R` in the file pointing at an identity the new xref does not describe — our own
 * reader ignores generation on lookup and so never noticed, but a strict one is entitled to miss
 * the update entirely. Newly allocated objects are generation 0. */
function genOf(doc: PdfDocument, num: number): number {
  const x = doc.xref;
  if (num < 0 || num >= x.capacity) return 0;
  return x.type[num] === ENTRY_NORMAL ? (x.b[num] ?? 0) : 0;
}

export function saveIncremental(doc: PdfDocument, opts: SaveOptions = {}): SaveResult {
  if (doc.encrypted && !doc.cryptHandler) {
    // /Encrypt present but unreadable. Appending plaintext into a file the viewer will try to
    // decrypt would produce silent garbage, so refuse instead.
    throw new Error("saveIncremental: document is encrypted with an unsupported handler");
  }
  if (doc.encrypted && !doc.passwordValid) {
    // The handler parsed, but the empty password did not authenticate — so the file key is a
    // guess. Encrypting new objects under a guessed key produces output that looks fine and
    // decodes to nothing, which is worse than refusing.
    throw new Error("saveIncremental: document password was not validated; refusing to write");
  }
  if (doc.startxref < 0) {
    throw new Error("saveIncremental: file needed xref reconstruction; append is unsafe");
  }

  const original = doc.buf;
  const w = new ByteWriter(Math.max(4096, doc.dirty.size * 256));
  // Offsets in the new file are relative to the end of the original, plus a separating EOL.
  const base = original.length + 1;

  const nums = [...doc.dirty.keys()].sort((a, b) => a - b);
  const offsets = new Map<number, number>();
  const handler = doc.cryptHandler;

  // An object stream may hold only non-stream objects at generation 0 (PDF 32000-1 7.5.7).
  const packed: number[] = [];
  const standalone: number[] = [];
  for (const num of nums) {
    const v = doc.dirty.get(num)!;
    // ISO 32000-1 7.5.7: an object in an object stream has generation 0 by definition, so a
    // nonzero-generation object cannot be packed without silently changing its identity.
    const packable = opts.compress && !isStream(v) && v !== null && genOf(doc, num) === 0;
    if (packable) packed.push(num);
    else standalone.push(num);
  }

  // Object streams must be written before the entries that point into them get their offsets.
  let objStmNum = -1;
  const inObjStm = new Map<number, number>(); // object number -> index within the stream
  if (packed.length > 0) {
    objStmNum = doc.alloc(null);
    doc.dirty.delete(objStmNum);

    // Objects inside an object stream are NOT individually encrypted — the container is. Passing
    // an encryption context here would encrypt twice and produce mojibake on read.
    const bodyW = new ByteWriter(1024);
    const pairs: number[] = [];
    for (const [i, num] of packed.entries()) {
      pairs.push(num, bodyW.length);
      inObjStm.set(num, i);
      writeValue(bodyW, doc.dirty.get(num)!, { buf: original, enc: null });
      bodyW.str(" ");
    }
    const header = pairs.join(" ") + "\n";
    const body = bodyW.take();
    const payload = new Uint8Array(header.length + body.length);
    for (let i = 0; i < header.length; i++) payload[i] = header.charCodeAt(i) & 0xff;
    payload.set(body, header.length);

    const stm = new PdfStream();
    stm.set(N.Type, N.ObjStm);
    stm.set(N.N, packed.length);
    stm.set(N.First, header.length);
    stm.set(N.Filter, N.FlateDecode);
    stm.rawOverride = deflate(payload);
    standalone.push(objStmNum);
    doc.dirty.set(objStmNum, stm);
  }

  standalone.sort((a, b) => a - b);
  const gens = new Map<number, number>();
  for (const num of standalone) {
    const gen = genOf(doc, num);
    gens.set(num, gen);
    offsets.set(num, base + w.length);
    w.str(`${num} ${gen} obj\n`);
    // The key derivation must agree with the generation actually emitted in the header.
    writeValue(w, doc.dirty.get(num)!, {
      buf: original,
      enc: handler ? { dec: handler, num, gen } : null,
    });
    w.str("\nendobj\n");
  }

  const xrefOffset = base + w.length;
  const all = [...new Set([...standalone, ...packed])].sort((a, b) => a - b);
  if (doc.usedXrefStream || opts.compress) {
    writeXrefStream(w, doc, all, offsets, xrefOffset, inObjStm, objStmNum, !!opts.compress);
  } else {
    writeXrefTable(w, doc, all, offsets, xrefOffset);
  }

  const body = w.take();
  const out = new Uint8Array(original.length + 1 + body.length);
  out.set(original, 0);
  out[original.length] = 0x0a;
  out.set(body, original.length + 1);
  return {
    bytes: out,
    appended: body.length + 1,
    objectsWritten: all.length,
    objectsCompressed: packed.length,
  };
}

/** Contiguous runs of object numbers become one xref subsection. */
function runsOf(nums: number[]): Array<[number, number[]]> {
  const runs: Array<[number, number[]]> = [];
  let cur: number[] = [];
  let start = -1;
  for (const n of nums) {
    if (start < 0) {
      start = n;
      cur = [n];
      continue;
    }
    if (n === cur[cur.length - 1]! + 1) {
      cur.push(n);
      continue;
    }
    runs.push([start, cur]);
    start = n;
    cur = [n];
  }
  if (start >= 0) runs.push([start, cur]);
  return runs;
}

/** Keys an update's trailer must carry forward. /Encrypt is the one that bites: an xref stream is
 * itself the trailer, so omitting /Encrypt there tells the reader the document is not encrypted,
 * and it then fails to decrypt every object stream in the *original* body. */
function copyTrailerKeys(doc: PdfDocument, into: PdfDict): void {
  into.set(N.Size, doc.size);
  for (const k of [N.Root, N.Info, N.ID, N.Encrypt]) {
    const v = doc.trailer.get(k);
    if (v !== undefined) into.set(k, v);
  }
  into.set(N.Prev, doc.startxref);
}

function trailerFor(doc: PdfDocument): PdfDict {
  const t = new PdfDict();
  copyTrailerKeys(doc, t);
  return t;
}

function writeXrefTable(
  w: ByteWriter,
  doc: PdfDocument,
  nums: number[],
  offsets: Map<number, number>,
  xrefOffset: number,
): void {
  w.str("xref\n");
  for (const [start, run] of runsOf(nums)) {
    w.str(`${start} ${run.length}\n`);
    for (const n of run) {
      w.str(String(offsets.get(n)!).padStart(10, "0"));
      w.str(` ${String(genOf(doc, n)).padStart(5, "0")} n \n`); // exactly 20 bytes per entry
    }
  }
  w.str("trailer\n");
  // enc: null — the trailer's /ID strings are never encrypted, in any revision.
  writeValue(w, trailerFor(doc), { buf: doc.buf, enc: null });
  w.str(`\nstartxref\n${xrefOffset}\n%%EOF\n`);
}

/** Files that use xref streams get an xref stream back: a classic table whose /Prev points at a
 * stream is not something a conforming reader has to accept. */
function writeXrefStream(
  w: ByteWriter,
  doc: PdfDocument,
  nums: number[],
  offsets: Map<number, number>,
  xrefOffset: number,
  inObjStm: Map<number, number> = new Map(),
  objStmNum = -1,
  compress = false,
): void {
  // The xref stream is itself an object, and must appear in its own table.
  const selfNum = doc.alloc(null);
  doc.dirty.delete(selfNum); // it is written here, not through the dirty set
  const all = [...nums, selfNum].sort((a, b) => a - b);
  offsets.set(selfNum, xrefOffset);

  const W: [number, number, number] = [1, 4, 2];
  const rows: number[] = [];
  const runs = runsOf(all);
  const data = new Uint8Array(all.length * (W[0] + W[1] + W[2]));
  let p = 0;
  for (const [, run] of runs) {
    for (const n of run) {
      const idx = inObjStm.get(n);
      if (idx !== undefined) {
        // Type 2: the object lives inside an object stream, addressed by container + index.
        data[p++] = 2;
        data[p++] = (objStmNum >>> 24) & 0xff;
        data[p++] = (objStmNum >>> 16) & 0xff;
        data[p++] = (objStmNum >>> 8) & 0xff;
        data[p++] = objStmNum & 0xff;
        data[p++] = (idx >>> 8) & 0xff;
        data[p++] = idx & 0xff;
      } else {
        const off = offsets.get(n)!;
        data[p++] = 1;
        data[p++] = (off >>> 24) & 0xff;
        data[p++] = (off >>> 16) & 0xff;
        data[p++] = (off >>> 8) & 0xff;
        data[p++] = off & 0xff;
        data[p++] = 0;
        data[p++] = 0;
      }
    }
  }
  for (const [start, run] of runs) {
    rows.push(start, run.length);
  }

  const s = new PdfStream();
  s.set(N.Type, N.XRef);
  s.set(N.Index, rows);
  s.set(N.W, [W[0], W[1], W[2]]);
  copyTrailerKeys(doc, s); // including /Encrypt — see the note there
  if (compress) s.set(N.Filter, N.FlateDecode);
  s.rawOverride = compress ? deflate(data) : data;
  s.noEncrypt = true; // xref streams are exempt, and so is the /ID inside this dict

  w.str(`${selfNum} 0 obj\n`);
  writeValue(w, s, { buf: doc.buf, enc: null });
  w.str("\nendobj\n");
  w.str(`startxref\n${xrefOffset}\n%%EOF\n`);
}

// ---- convenience: set a text field value ------------------------------------------------------
