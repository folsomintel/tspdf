/** Document information dictionary and XMP.
 *
 * /Info is the old, universally-read place for title/author/dates; XMP is the newer stream-based
 * one. Readers disagree about which wins, so we read /Info first and expose the XMP bytes raw
 * rather than pretending to reconcile them. */
import { N, nameOf } from "../core/names.ts";
import { PdfDict, pdfText, isRef, isString, isStream } from "../core/objects.ts";
import type { PdfDocument } from "./doc.ts";

const nTitle = /* @__PURE__ */ nameOf("Title");
const nAuthor = /* @__PURE__ */ nameOf("Author");
const nSubject = /* @__PURE__ */ nameOf("Subject");
const nKeywords = /* @__PURE__ */ nameOf("Keywords");
const nCreator = /* @__PURE__ */ nameOf("Creator");
const nProducer = /* @__PURE__ */ nameOf("Producer");
const nCreationDate = /* @__PURE__ */ nameOf("CreationDate");
const nModDate = /* @__PURE__ */ nameOf("ModDate");

export interface DocumentInfo {
  title?: string;
  author?: string;
  subject?: string;
  keywords?: string;
  creator?: string;
  producer?: string;
  creationDate?: Date;
  modificationDate?: Date;
}

const KEYS = [
  ["title", nTitle],
  ["author", nAuthor],
  ["subject", nSubject],
  ["keywords", nKeywords],
  ["creator", nCreator],
  ["producer", nProducer],
] as const;

/** PDF date syntax: `D:YYYYMMDDHHmmSSOHH'mm'` (PDF 32000-1 7.9.4). Everything after the year is
 * optional, and the offset may be `Z`, `+`, or `-`. */
export function parsePdfDate(s: string): Date | undefined {
  const m =
    /^D?:?(\d{4})(\d{2})?(\d{2})?(\d{2})?(\d{2})?(\d{2})?(?:([+-Z])(\d{2})'?(\d{2})?)?/.exec(
      s.trim(),
    );
  if (!m) return undefined;
  const [, y, mo, d, h, mi, sec, sign, oh, om] = m;
  let ms = Date.UTC(+y!, mo ? +mo - 1 : 0, d ? +d : 1, h ? +h : 0, mi ? +mi : 0, sec ? +sec : 0);
  if (sign && sign !== "Z") {
    const offset = ((oh ? +oh : 0) * 60 + (om ? +om : 0)) * 60_000;
    ms += sign === "+" ? -offset : offset; // the string is local time; convert to UTC
  }
  const dt = new Date(ms);
  return Number.isNaN(dt.getTime()) ? undefined : dt;
}

/** Zero-padded field, per the `D:YYYYMMDDHHmmSS` grammar in ISO 32000-1 7.9.4. */
const pad = (n: number, w = 2): string => String(n).padStart(w, "0");

export function formatPdfDate(d: Date): string {
  return (
    `D:${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}` +
    `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`
  );
}

function infoDict(doc: PdfDocument): { dict: PdfDict | null; num: number } {
  const raw = doc.trailer.get(N.Info);
  const dict = doc.dict(raw);
  return { dict, num: isRef(raw) ? raw.num : -1 };
}

export function getInfo(doc: PdfDocument): DocumentInfo {
  const { dict } = infoDict(doc);
  const out: DocumentInfo = {};
  if (!dict) return out;
  for (const [prop, key] of KEYS) {
    const v = doc.resolve(dict.get(key));
    if (isString(v)) out[prop] = v.text;
  }
  const cd = doc.resolve(dict.get(nCreationDate));
  if (isString(cd)) {
    const parsed = parsePdfDate(cd.text);
    if (parsed) out.creationDate = parsed;
  }
  const md = doc.resolve(dict.get(nModDate));
  if (isString(md)) {
    const parsed = parsePdfDate(md.text);
    if (parsed) out.modificationDate = parsed;
  }
  return out;
}

/** Merge `info` into /Info, creating the dictionary if the document has none.
 *
 * An explicit `undefined` leaves a field alone; to clear one, pass an empty string. */
export function setInfo(doc: PdfDocument, info: DocumentInfo): void {
  const { dict, num } = infoDict(doc);
  const d = dict ?? new PdfDict();

  for (const [prop, key] of KEYS) {
    const v = info[prop];
    if (v !== undefined) d.set(key, pdfText(v));
  }
  if (info.creationDate) d.set(nCreationDate, pdfText(formatPdfDate(info.creationDate)));
  if (info.modificationDate) d.set(nModDate, pdfText(formatPdfDate(info.modificationDate)));

  if (num >= 0) doc.update(num, d);
  else {
    // No /Info yet: allocate one and point the trailer at it. The trailer is rewritten on save,
    // so it needs no dirty marking of its own.
    doc.trailer.set(N.Info, doc.refTo(doc.alloc(d)));
  }
}

/** The raw XMP packet, if the catalog carries one. Returned as bytes because XMP is XML and
 * reconciling it with /Info is the caller's policy decision, not ours. */
export function getXmpMetadata(doc: PdfDocument): Uint8Array | null {
  const cat = doc.catalog;
  const m = cat ? doc.resolve(cat.get(N.Metadata)) : undefined;
  return isStream(m) ? doc.streamData(m) : null;
}
