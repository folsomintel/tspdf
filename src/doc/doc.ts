/** The lazy document.
 *
 * `open()` reads the trailer and the xref and stops. Nothing in the body is parsed until something
 * asks for it, and every object parsed is memoised. A form walk on a 2.4MB file touches on the
 * order of 1% of the objects, so the other 99% are never lexed, never allocated, never seen.
 *
 * This is also the object that makes mutation cheap: because the document is a live handle rather
 * than a bytes-in/bytes-out function, `set` marks one object dirty and `save` appends only what
 * changed. See save.ts. */
import { Parser } from "../core/parser.ts";
import { Lexer, T } from "../core/lexer.ts";
import { N, nameOf, type Name } from "../core/names.ts";

import {
  PdfDict,
  PdfStream,
  PdfString,
  refOf,
  isDict,
  isStream,
  isRef,
  isNum,
  isArray,
  isString,
  isName,
  type PdfValue,
  type Ref,
} from "../core/objects.ts";
const nCryptName = /* @__PURE__ */ nameOf("Name");
import { Decryptor } from "../codec/security.ts";
// --- facade wiring. These reach above doc.ts's own layer; see page.ts for why. ---
import { Page } from "./page.ts";
import { Form } from "../form/form.ts";
import { flatten, type FlattenResult } from "../form/flatten.ts";
import { saveIncremental, type SaveResult, type SaveOptions } from "../write/save.ts";
import { searchDocument, type SearchHit, type SearchOptions } from "../text/search.ts";
import { getInfo, setInfo, type DocumentInfo } from "./metadata.ts";
import { getOutline, type OutlineItem } from "./outline.ts";
import { getAttachments, type Attachment } from "./attachments.ts";
import { getPageLabels } from "./page-labels.ts";
import { ALL_PERMISSIONS, type Permissions } from "../core/permissions.ts";
import { Deadline } from "../core/deadline.ts";
import { decodeStream } from "../codec/filters.ts";
import { MAX_DECODED_BYTES, inflateAsync, DecodeLimitExceeded } from "../codec/inflate.ts";
import {
  readXref,
  findCatalogNum,
  ENTRY_FREE,
  scanObjectOffsets,
  XrefTable,
  ENTRY_NORMAL,
  ENTRY_COMPRESSED,
} from "./xref.ts";

interface ObjStmIndex {
  nums: Int32Array;
  offsets: Int32Array;
  data: Uint8Array;
  first: number;
}

export interface DocStats {
  objectsParsed: number;
  objStmsDecoded: number;
  streamsDecoded: number;
}

export class PdfDocument {
  readonly xref: XrefTable;
  readonly trailer: PdfDict;
  readonly reconstructed: boolean;
  readonly usedXrefStream: boolean;
  /** Offset of the file's newest xref section; becomes /Prev when we append an update. */
  readonly startxref: number;

  private readonly cache = new Map<number, PdfValue>();
  private readonly objStms = new Map<number, ObjStmIndex | null>();
  private readonly inFlight = new Set<number>();
  private _pages: PdfDict[] | null = null;
  private _pageNums: number[] = [];
  private _catalog: PdfDict | null | undefined = undefined;
  /** Built on the first object that fails to resolve at its xref offset. See `repairIndex`. */
  private _repair: Map<number, number> | null = null;
  /** Objects recovered by scanning after their xref entry proved wrong. */
  repairedObjects = 0;

  readonly stats: DocStats = { objectsParsed: 0, objStmsDecoded: 0, streamsDecoded: 0 };

  /** Total bytes this document is allowed to decode, across every stream.
   *
   * A per-stream ceiling alone is not a defence: ten streams just under it cost ten times as much.
   * The budget is what actually bounds `open()` on untrusted input. Raise it deliberately for
   * genuinely large documents. */
  decodeBudget = 512 * 1024 * 1024;
  /** Set when a stream was refused because the budget ran out — the document is then incomplete. */
  budgetExhausted = false;

  /** Objects mutated since open, keyed by object number. Consumed by save(). */
  readonly dirty = new Map<number, PdfValue>();
  /** Object numbers handed out beyond the original /Size. */
  private nextFree: number;

  /** Null when the file is not encrypted, or when it uses a handler we do not implement. */
  private decryptor: Decryptor | null = null;
  /** The security handler, for the writer — new strings and streams must go back out encrypted. */
  get cryptHandler(): Decryptor | null {
    return this.decryptor;
  }
  encrypted = false;
  /** True when /Encrypt is present but we could not build a handler for it. */
  encryptionUnsupported = false;

  /** What the document's author permits. Everything, when the file is not encrypted.
   *
   * Nothing here is enforced by the reader — the writer enforces it (see save.ts / form.ts), and
   * text extraction checks `copy`. Exposed so a caller can never be surprised by what was allowed. */
  get permissions(): Permissions {
    return this.decryptor ? this.decryptor.permissions : ALL_PERMISSIONS;
  }

  /** False when the supplied password (empty unless `open()` was given one) authenticated as
   * neither the user nor the owner password — the document needs a different password and
   * everything decrypted under this one is noise. */
  get passwordValid(): boolean {
    return this.decryptor ? this.decryptor.passwordValid : true;
  }

  /** True when the password authenticated as the owner password. `permissions` then reports
   * everything as allowed, because /P restricts the user-password session only. */
  get ownerAuthenticated(): boolean {
    return this.decryptor ? this.decryptor.ownerAuthenticated : false;
  }

  /** Non-zero when AES blocks decrypted with invalid PKCS#7 padding. AES-CBC in PDF has no
   * authentication tag, so this is the only available signal that the key is wrong. */
  get decryptionSuspect(): number {
    return this.decryptor ? this.decryptor.suspectBlocks : 0;
  }

  /** Wall-clock bound for parsing work. Unbounded unless the caller asks for a limit. */
  deadline: Deadline = Deadline.none();

  /** Internal. Use `open()` or `load()` — this takes an already-parsed xref result. Public only
   * so that `open()` can construct via `new this(...)` and return a subclass. */
  constructor(
    readonly buf: Uint8Array,
    r: ReturnType<typeof readXref>,
    /** Password for encrypted documents; consumed once by `initEncryption`. */
    private readonly password = "",
  ) {
    this.xref = r.xref;
    this.trailer = r.trailer;
    this.reconstructed = r.reconstructed;
    this.usedXrefStream = r.usedXrefStream;
    this.startxref = r.startxref;
    const size = this.trailer.get(N.Size);
    // Just past the highest object the file actually uses. Seeding from `xref.capacity` looked
    // equivalent but is not: capacity is the typed arrays' allocation, which starts at 1024, while
    // `objectLimitFor` caps valid object numbers at max(1024, byte length). For any document under
    // ~1 KB those coincide, so the first allocated number equalled the limit and every appended
    // object was silently dropped when the result was reopened.
    let highest = 0;
    for (let i = this.xref.capacity - 1; i > 0; i--) {
      if (this.xref.type[i] !== ENTRY_FREE) {
        highest = i;
        break;
      }
    }
    this.nextFree = Math.max(isNum(size) ? size : 0, highest + 1, 1);
    this.initEncryption();
  }

  /** The /Encrypt dictionary is itself never encrypted, and neither is /ID. Building the handler
   * before any other object is touched keeps that guarantee automatic: whatever gets parsed in
   * here is parsed with `decryptor` still null, hence in the clear. */
  private initEncryption(): void {
    const encRaw = this.trailer.get(N.Encrypt);
    if (encRaw === undefined || encRaw === null) return;
    this.encrypted = true;
    const enc = this.dict(encRaw);
    if (!enc) {
      this.encryptionUnsupported = true;
      return;
    }
    const idArr = this.array(this.trailer.get(N.ID));
    const idFirst = idArr ? this.str(idArr[0]) : null;
    const first = idFirst ? idFirst.bytes : new Uint8Array(0);
    this.decryptor = Decryptor.create(enc, first, (v) => this.resolve(v), this.password);
    if (!this.decryptor) this.encryptionUnsupported = true;
  }

  /** Open and pre-warm, asynchronously.
   *
   * `open()` is synchronous everywhere — the portable inflate and crypto see to that, and the lazy
   * object graph depends on it, since an async `resolve()` would cascade through the whole API.
   * `load()` exists because in a browser the *platform* decompressor (`DecompressionStream`) is
   * native and considerably faster than the portable one, but it is async. So: decode the streams
   * that structure depends on up front through the fast async path, cache them, and let every
   * query afterwards stay synchronous and fast.
   *
   * In Node this is just `open()` plus a warm pass, since node:zlib is already native and sync. */
  static async load(
    bytes: Uint8Array,
    opts: { timeoutMs?: number; decodeBudget?: number; pages?: number[]; password?: string } = {},
  ): Promise<PdfDocument> {
    const doc = PdfDocument.open(bytes, opts);
    await doc.warm(opts.pages);
    return doc;
  }

  /** Pre-decode the streams that structure and (optionally) specific pages depend on, using the
   * async decompressor. After this, the corresponding sync accessors are cache hits. */
  async warm(pages?: number[]): Promise<void> {
    const targets = new Set<PdfStream>();

    // Object streams: every compressed xref entry names one, and nothing structural resolves
    // without them.
    const stms = new Set<number>();
    for (let n = 0; n < this.xref.capacity; n++) {
      if (this.xref.type[n] === ENTRY_COMPRESSED) stms.add(this.xref.a[n]!);
    }
    for (const num of stms) {
      const v = this.obj(num);
      if (isStream(v)) targets.add(v);
    }

    for (const pi of pages ?? []) {
      const page = this.pages()[pi];
      if (!page) continue;
      const c = this.resolve(page.get(N.Contents));
      if (isStream(c)) targets.add(c);
      else if (isArray(c)) {
        for (const el of c) {
          const st = this.resolve(el);
          if (isStream(st)) targets.add(st);
        }
      }
    }

    for (const s of targets) {
      if (this.deadline.expired()) break;
      await this.streamDataAsync(s);
    }
  }

  /** Async twin of `streamData`, used only by `warm()`. Populates the same cache. */
  private async streamDataAsync(s: PdfStream): Promise<Uint8Array> {
    const hit = s.cached();
    if (hit) return hit;
    if (this.decodeBudget <= 0) {
      this.budgetExhausted = true;
      return s.cache(new Uint8Array(0));
    }

    let raw = s.raw(this.buf);
    if (this.shouldDecrypt(s)) raw = this.decryptor!.decryptStream(raw, s.objNum, s.objGen);
    // Only the Flate-only case has an async fast path worth taking; anything else is cheap or
    // needs the filter chain, so it falls through to the synchronous decoder.
    const filter = this.resolve(s.get(N.Filter));
    if (filter === N.FlateDecode && !s.has(N.DecodeParms) && !s.has(N.DP)) {
      // Cap during expansion, not after: this used to inflate in full and only then charge the
      // budget, so a 1 KiB budget could cache a 4 MiB stream and finish deeply negative.
      // Exceeding the cap degrades to an empty stream rather than throwing, because that is what
      // the synchronous path does — load() and open() must not disagree about what a bomb means.
      let data: Uint8Array;
      try {
        data = await inflateAsync(raw, Math.min(this.decodeBudget, MAX_DECODED_BYTES));
      } catch (e) {
        if (!(e instanceof DecodeLimitExceeded)) throw e;
        this.budgetExhausted = true;
        return s.cache(new Uint8Array(0));
      }
      this.decodeBudget = Math.max(0, this.decodeBudget - data.length);
      if (this.decodeBudget === 0) this.budgetExhausted = true;
      return s.cache(data);
    }
    return this.streamData(s);
  }

  static open(
    bytes: Uint8Array,
    opts: { timeoutMs?: number; decodeBudget?: number; password?: string } = {},
  ): PdfDocument {
    // Build the deadline first: readXref runs during construction, so installing it afterwards
    // left the recovery scan — the most expensive path a hostile file can force — unbounded.
    const deadline = opts.timeoutMs ? new Deadline(opts.timeoutMs) : Deadline.none();
    const doc = new PdfDocument(bytes, readXref(bytes, deadline), opts.password ?? "");
    doc.deadline = deadline;
    if (opts.decodeBudget !== undefined) doc.decodeBudget = opts.decodeBudget;
    return doc;
  }

  // ---- resolution ---------------------------------------------------------------------------

  /** Dereference once. Non-refs pass straight through, so callers can apply it unconditionally. */
  resolve(v: PdfValue | undefined): PdfValue | undefined {
    return isRef(v) ? this.obj(v.num) : v;
  }

  /** Fetch object `num`, parsing it on first touch. */
  obj(num: number): PdfValue {
    if (this.dirty.has(num)) return this.dirty.get(num)!;
    const hit = this.cache.get(num);
    if (hit !== undefined) return hit;
    if (num < 0 || num >= this.xref.capacity) return null;
    if (this.inFlight.has(num)) return null; // reference cycle through /Length or similar
    this.inFlight.add(num);
    try {
      const v = this.parseObject(num);
      this.cache.set(num, v);
      return v;
    } finally {
      this.inFlight.delete(num);
    }
  }

  /** Object number -> offset, from a full scan. Built once, only if something needs repairing. */
  private repairIndex(): Map<number, number> {
    if (!this._repair) this._repair = scanObjectOffsets(this.buf);
    return this._repair;
  }

  /** Re-read an object at an offset found by scanning, when its xref entry was wrong.
   *
   * A file can have a valid trailer and Root while individual offsets are stale — several in the
   * Common Crawl set list ten page objects, none of which resolve. Returning null there loses the
   * pages without a word, so scan once and retry. */
  private parseAtScanned(num: number): PdfValue {
    const off = this.repairIndex().get(num);
    if (off === undefined || off >= this.buf.length) return null;
    const parser = new Parser(this.buf, off, {
      resolveLength: (v) => {
        const r = this.resolve(v);
        return isNum(r) ? r : null;
      },
    });
    if (this.decryptor) parser.cryptOwner = { num, gen: 0, dec: this.decryptor };
    const ind = parser.parseIndirect();
    if (!ind || ind.num !== num) return null;
    this.repairedObjects++;
    if (isStream(ind.value)) {
      ind.value.objNum = num;
      ind.value.objGen = ind.gen;
    }
    return ind.value;
  }

  private parseObject(num: number): PdfValue {
    const type = this.xref.type[num]!;
    if (type === ENTRY_NORMAL) {
      const off = this.xref.a[num]!;
      if (off <= 0 || off >= this.buf.length) return this.parseAtScanned(num);
      const parser = new Parser(this.buf, off, {
        resolveLength: (v) => {
          const r = this.resolve(v);
          return isNum(r) ? r : null;
        },
      });
      // Tag strings for lazy decryption before the body is parsed. Generation comes from the
      // xref rather than the header, matching what the key derivation expects.
      if (this.decryptor) {
        parser.cryptOwner = { num, gen: this.xref.b[num]!, dec: this.decryptor };
      }
      const ind = parser.parseIndirect();
      this.stats.objectsParsed++;
      // A mismatched header means the offset is stale. Rather than treating the object as missing,
      // fall back to the scanned index — the object usually exists, just not where xref claims.
      if (!ind || ind.num !== num) return this.parseAtScanned(num);
      if (isStream(ind.value)) {
        ind.value.objNum = num;
        ind.value.objGen = ind.gen;
      }
      return ind.value;
    }
    // An entry the xref does not describe at all may still exist in the file.
    if (type !== ENTRY_COMPRESSED) return this.parseAtScanned(num);
    if (type === ENTRY_COMPRESSED) {
      const stm = this.objStm(this.xref.a[num]!);
      if (!stm) return null;
      const idx = this.xref.b[num]!;
      if (idx >= stm.nums.length) return null;
      // Trust the index slot, but fall back to searching by object number if it disagrees.
      let slot = idx;
      if (stm.nums[slot] !== num) {
        slot = -1;
        for (let i = 0; i < stm.nums.length; i++)
          if (stm.nums[i] === num) {
            slot = i;
            break;
          }
        if (slot < 0) return null;
      }
      const start = stm.first + stm.offsets[slot]!;
      this.stats.objectsParsed++;
      return new Parser(stm.data, start).parseValue();
    }
    return null;
  }

  private objStm(num: number): ObjStmIndex | null {
    const hit = this.objStms.get(num);
    if (hit !== undefined) return hit;
    this.objStms.set(num, null); // guard against an ObjStm that contains itself
    const container = this.obj(num);
    if (!isStream(container)) return null;

    const data = this.streamData(container);
    const nRaw = this.resolve(container.get(N.N));
    const firstRaw = this.resolve(container.get(N.First));
    if (!isNum(nRaw) || !isNum(firstRaw)) return null;
    const count = Math.max(0, Math.min(nRaw, 1_000_000));

    const nums = new Int32Array(count);
    const offsets = new Int32Array(count);
    const lex = new Lexer(data, 0);
    for (let i = 0; i < count; i++) {
      if (lex.next() !== T.Int) {
        return this.finishObjStm(num, nums.subarray(0, i), offsets.subarray(0, i), data, firstRaw);
      }
      nums[i] = lex.num;
      if (lex.next() !== T.Int) {
        return this.finishObjStm(num, nums.subarray(0, i), offsets.subarray(0, i), data, firstRaw);
      }
      offsets[i] = lex.num;
    }
    return this.finishObjStm(num, nums, offsets, data, firstRaw);
  }

  private finishObjStm(
    num: number,
    nums: Int32Array,
    offsets: Int32Array,
    data: Uint8Array,
    first: number,
  ): ObjStmIndex {
    const idx: ObjStmIndex = { nums, offsets, data, first };
    this.objStms.set(num, idx);
    this.stats.objStmsDecoded++;
    return idx;
  }

  // ---- streams ------------------------------------------------------------------------------

  /** Should this stream's bytes be decrypted?
   *
   * Three exemptions, all of which produce garbage if ignored:
   *  - cross-reference streams, which must be readable before the handler exists;
   *  - a stream whose filter chain names /Crypt, which is the spec's opt-out — /DecodeParms /Name
   *    defaults to /Identity, so `/Filter /Crypt` alone means "already in the clear";
   *  - the document /Metadata stream when /EncryptMetadata is false.
   */
  private shouldDecrypt(s: PdfStream): boolean {
    if (!this.decryptor || s.rawOverride !== null) return false;
    if (s.get(N.Type) === N.XRef) return false;

    const filter = this.resolve(s.get(N.Filter) ?? s.get(N.F));
    const names = isArray(filter) ? filter : filter === undefined ? [] : [filter];
    for (const f of names) {
      if (this.resolve(f) !== N.Crypt) continue;
      // Named crypt filter: only a non-Identity name means "really encrypted".
      const parms = this.resolve(s.get(N.DecodeParms) ?? s.get(N.DP));
      const pd = isArray(parms) ? null : isDict(parms) ? parms : null;
      const named = pd ? this.resolve(pd.get(nCryptName)) : undefined;
      if (named === undefined || named === N.Identity) return false;
    }

    if (!this.decryptor.encryptMetadata && s.get(N.Type) === N.Metadata) return false;
    return true;
  }

  /** Decoded stream bytes, memoised on the stream object. Decryption happens *before* the filter
   * chain — the filters are applied to ciphertext-free bytes, never the other way round. */
  streamData(s: PdfStream): Uint8Array {
    const hit = s.cached();
    if (hit) return hit;
    if (this.decodeBudget <= 0) {
      this.budgetExhausted = true;
      return s.cache(new Uint8Array(0));
    }
    this.stats.streamsDecoded++;
    let raw = s.raw(this.buf);
    if (this.shouldDecrypt(s)) {
      raw = this.decryptor!.decryptStream(raw, s.objNum, s.objGen);
    }
    const { data, limitHit } = decodeStream(
      s,
      raw,
      (v) => this.resolve(v),
      Math.min(this.decodeBudget, MAX_DECODED_BYTES),
    );
    if (limitHit) this.budgetExhausted = true;
    this.decodeBudget = Math.max(0, this.decodeBudget - data.length);
    if (this.decodeBudget === 0) this.budgetExhausted = true;
    return s.cache(data);
  }

  // ---- typed accessors ----------------------------------------------------------------------

  dict(v: PdfValue | undefined): PdfDict | null {
    const r = this.resolve(v);
    return isDict(r) ? r : null;
  }

  array(v: PdfValue | undefined): PdfValue[] | null {
    const r = this.resolve(v);
    return isArray(r) ? r : null;
  }

  numberOf(v: PdfValue | undefined, dflt = 0): number {
    const r = this.resolve(v);
    return isNum(r) ? r : dflt;
  }

  str(v: PdfValue | undefined): PdfString | null {
    const r = this.resolve(v);
    return isString(r) ? r : null;
  }

  name(v: PdfValue | undefined): Name | null {
    const r = this.resolve(v);
    return isName(r) ? r : null;
  }

  stream(v: PdfValue | undefined): PdfStream | null {
    const r = this.resolve(v);
    return isStream(r) ? r : null;
  }

  ref(v: PdfValue | undefined): Ref | null {
    return isRef(v) ? v : null;
  }

  /** Walk /Parent for an inheritable attribute (PDF 32000-1 7.7.3.4 for pages, 12.7.3.2 for
   * form fields). Bounded, because /Parent cycles exist in the wild. */
  inherited(start: PdfDict | null, key: Name): PdfValue | undefined {
    let d: PdfDict | null = start;
    for (let hops = 0; d && hops < 64; hops++) {
      const v = d.get(key);
      if (v !== undefined) return v;
      d = this.dict(d.get(N.Parent));
    }
    return undefined;
  }

  // ---- document structure -------------------------------------------------------------------

  get catalog(): PdfDict | null {
    if (this._catalog !== undefined) return this._catalog;
    let cat = this.dict(this.trailer.get(N.Root));
    if (!cat) {
      const n = findCatalogNum(
        this.xref,
        (num) => this.obj(num),
        () => this.deadline.expired(),
      );
      cat = n >= 0 ? this.dict(this.obj(n)) : null;
    }
    return (this._catalog = cat);
  }

  get acroForm(): PdfDict | null {
    return this.dict(this.catalog?.get(N.AcroForm));
  }

  /** Page dictionaries in document order. Built once, on demand. */
  // ---- facade ---------------------------------------------------------------------------------

  /** A page by zero-based index. Out-of-range indices still return a `Page`; its accessors report
   * the document's defaults rather than throwing, matching how the free functions behave. */
  page(index: number): Page {
    return new Page(this, index);
  }

  /** Every page, as facades. */
  allPages(): Page[] {
    return this.pages().map((_, i) => new Page(this, i));
  }

  /** The AcroForm handle. Cheap — it builds its field index lazily. */
  form(): Form {
    return new Form(this);
  }

  get info(): DocumentInfo {
    return getInfo(this);
  }

  setInfo(info: DocumentInfo): void {
    setInfo(this, info);
  }

  get outline(): OutlineItem[] {
    return getOutline(this);
  }

  get attachments(): Attachment[] {
    return getAttachments(this);
  }

  get pageLabels(): string[] {
    return getPageLabels(this);
  }

  search(query: string, opts: SearchOptions = {}): SearchHit[] {
    return searchDocument(this, query, opts);
  }

  flatten(opts: { keepOtherAnnots?: boolean } = {}): FlattenResult {
    return flatten(this, opts);
  }

  /** Append the pending changes and return the new bytes. The original stays a verbatim prefix. */
  save(opts: SaveOptions = {}): SaveResult {
    return saveIncremental(this, opts);
  }

  pages(): PdfDict[] {
    if (this._pages) return this._pages;
    const out: PdfDict[] = [];
    const nums: number[] = [];
    const root = this.dict(this.catalog?.get(N.Pages));
    // Ancestors on the current path only. A global visited-set looks like cycle detection but
    // silently drops legitimately repeated nodes — several pdfium test files point /Kids at the
    // same page object more than once, and those are distinct pages.
    const path = new Set<PdfDict>();

    const walk = (ref: PdfValue | undefined, depth: number): void => {
      const node = this.dict(ref);
      if (!node || depth > 64 || path.has(node) || out.length > 100_000) return;
      if (this.deadline.expired()) return;
      const kids = this.array(node.get(N.Kids));
      if (!kids) {
        // A leaf. /Type is not required to reach this conclusion: the page tree is defined by
        // structure, and several files in pdfium's own test set have page dictionaries carrying
        // no /Type at all. Anything reached through /Kids that has no /Kids of its own is a page.
        // The root itself is excluded — a /Pages root with no kids has no pages, not one page.
        if (
          depth > 0 ||
          node.get(N.Type) === N.Page ||
          node.has(N.Contents) ||
          node.has(N.MediaBox)
        ) {
          out.push(node);
          nums.push(isRef(ref) ? ref.num : -1);
        }
        return;
      }
      path.add(node);
      for (const k of kids) walk(k, depth + 1);
      path.delete(node);
    };
    // The catalog's /Pages is itself a reference; walk from it so leaves keep their object numbers.
    walk(this.catalog?.get(N.Pages), 0);

    // Some damaged files have no usable page tree; fall back to scanning the object table. Accept
    // an untyped dictionary that looks like a page (content and a box, no kids) as well as an
    // explicitly typed one — recovery is exactly where /Type tends to be missing.
    if (out.length === 0) {
      for (let n = 1; n < this.xref.capacity; n++) {
        if (this.deadline.expired()) break;
        const v = this.obj(n);
        if (!isDict(v) || v.has(N.Kids)) continue;
        const typed = v.get(N.Type) === N.Page;
        const looksLikePage = v.has(N.Contents) && (v.has(N.MediaBox) || v.has(N.Parent));
        if (typed || looksLikePage) {
          out.push(v);
          nums.push(n);
        }
      }
    }

    // /Count is an upper bound when the walk found more leaves than it declares. That happens when
    // /Kids points at the same page object several times — legal to write, and readers disagree
    // about it, but the tree cannot hold more pages than the root says it does.
    const declared = this.numberOf(root?.get(N.Count), -1);
    if (declared > 0 && out.length > declared) {
      out.length = declared;
      nums.length = declared;
    }
    this._pageNums = nums;
    return (this._pages = out);
  }

  /** Object number of page `i`, or -1 when the page tree stored it directly rather than by
   * reference. The writer needs this to mark a mutated page dirty. */
  pageNum(i: number): number {
    this.pages();
    return this._pageNums[i] ?? -1;
  }

  get pageCount(): number {
    return this.pages().length;
  }

  /** Effective crop box for page `i`, normalised to [x0,y0,x1,y1]. Falls back to MediaBox, then
   * to US Letter, mirroring what pdfium reports. */
  cropBox(i: number): [number, number, number, number] {
    const page = this.pages()[i];
    if (!page) return [0, 0, 612, 792];
    const box =
      this.rect(this.inherited(page, N.CropBox)) ?? this.rect(this.inherited(page, N.MediaBox));
    return box ?? [0, 0, 612, 792];
  }

  rect(v: PdfValue | undefined): [number, number, number, number] | null {
    const a = this.array(v);
    if (!a || a.length < 4) return null;
    // Read the four slots by name rather than map-then-assert: the tuple is then inferred from
    // four `number` bindings instead of being asserted onto a `number[]`.
    const x0 = this.numberOf(a[0], NaN);
    const y0 = this.numberOf(a[1], NaN);
    const x1 = this.numberOf(a[2], NaN);
    const y1 = this.numberOf(a[3], NaN);
    if (Number.isNaN(x0) || Number.isNaN(y0) || Number.isNaN(x1) || Number.isNaN(y1)) return null;
    return [Math.min(x0, x1), Math.min(y0, y1), Math.max(x0, x1), Math.max(y0, y1)];
  }

  // ---- mutation -----------------------------------------------------------------------------

  /** A reference to an object number in this document. */
  refTo(num: number, gen = 0): PdfValue {
    return refOf(num, gen);
  }

  /** Drop the cached page list. Any structural edit to the page tree must call this, or `pages()`
   * keeps serving the tree as it was before the edit. */
  invalidatePages(): void {
    this._pages = null;
    this._pageNums = [];
  }

  /** Mark an existing object as changed. O(1) — no serialisation happens until save(). */
  update(num: number, value: PdfValue): void {
    this.dirty.set(num, value);
  }

  /** Mark the object that actually *holds* `v` as dirty.
   *
   * `dict()` and `array()` resolve through an indirect reference, so mutating what they hand back
   * changes an object the writer knows nothing about. Dirtying the parent is not enough — the
   * parent still holds the same `N 0 R`, and the array or dictionary behind it is never appended,
   * so the mutation silently vanishes on save. Returns true when `v` was indirect and got marked.
   */
  touch(v: PdfValue | undefined): boolean {
    if (!isRef(v)) return false;
    const resolved = this.resolve(v);
    if (resolved === undefined) return false;
    this.update(v.num, resolved);
    return true;
  }

  /** Allocate a fresh object number. */
  alloc(value: PdfValue): number {
    const num = this.nextFree++;
    this.dirty.set(num, value);
    return num;
  }

  get size(): number {
    return this.nextFree;
  }
}

export { PdfDict, PdfStream };
