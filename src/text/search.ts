/** Text search over extracted glyphs.
 *
 * Built on the same struct-of-arrays glyph store the nearby-text queries use, so a search costs a
 * scan of the page's codepoints rather than a re-extraction. Matching is done on a normalised
 * projection of the page text with an index back to the originating glyph, because the thing a
 * caller wants is the *box*, not the offset. */
import { extractGlyphs, type TextGlyph } from "./content.ts";
import type { PdfDocument } from "../doc/doc.ts";

export interface SearchHit {
  page: number;
  /** Bounding box of the whole match, in PDF page space. */
  box: [number, number, number, number];
  /** Per-glyph boxes, so a caller can draw a tight highlight across a line wrap. */
  quads: Array<[number, number, number, number]>;
  /** The matched text as it appears in the document. */
  text: string;
}

export interface SearchOptions {
  caseSensitive?: boolean;
  /** Treat any run of whitespace in the page text as matching a single space in the query. This is
   * on by default: PDFs break words across text-showing operators constantly, so a literal match
   * finds far less than a user expects. */
  collapseWhitespace?: boolean;
  maxHits?: number;
  /** Search reads page text, so it needs /P copy. Off by default, like every other restricted
   * operation in the library. */
  allowRestricted?: boolean;
}

const isSpace = (c: number): boolean =>
  c === 32 || (c >= 9 && c <= 13) || c === 0xa0 || c === 0 || (c >= 0x2000 && c <= 0x200a);

/** Search one page. */
export function searchPage(
  doc: PdfDocument,
  pageIndex: number,
  query: string,
  opts: SearchOptions = {},
): SearchHit[] {
  if (!query) return [];
  const glyphs = extractGlyphs(doc, pageIndex, {
    allowRestricted: opts.allowRestricted === true,
  });
  return searchGlyphs(glyphs, pageIndex, query, opts);
}

/** Search every page. */
export function searchDocument(
  doc: PdfDocument,
  query: string,
  opts: SearchOptions = {},
): SearchHit[] {
  const out: SearchHit[] = [];
  const max = opts.maxHits ?? 1000;
  for (let p = 0; p < doc.pageCount && out.length < max; p++) {
    out.push(...searchPage(doc, p, query, { ...opts, maxHits: max - out.length }));
  }
  return out;
}

/** The matching core, separated so a caller holding glyphs already need not re-extract. */
export function searchGlyphs(
  glyphs: TextGlyph[],
  pageIndex: number,
  query: string,
  opts: SearchOptions = {},
): SearchHit[] {
  const caseSensitive = opts.caseSensitive ?? false;
  const collapse = opts.collapseWhitespace ?? true;
  const max = opts.maxHits ?? 1000;

  // Project the page into a searchable string, remembering which glyph produced each character.
  // Whitespace runs collapse to one space so a query can span a line break.
  let text = "";
  const origin: number[] = [];
  let pendingSpace = false;
  for (let i = 0; i < glyphs.length; i++) {
    const u = glyphs[i]!.unicode;
    if (u <= 0) continue;
    if (isSpace(u)) {
      if (collapse) pendingSpace = true;
      else {
        text += " ";
        origin.push(i);
      }
      continue;
    }
    if (pendingSpace && text.length > 0) {
      text += " ";
      origin.push(i);
    }
    pendingSpace = false;
    text += String.fromCodePoint(u);
    origin.push(i);
  }

  const hay = caseSensitive ? text : text.toLowerCase();
  const needleRaw = collapse ? query.replace(/\s+/g, " ").trim() : query;
  const needle = caseSensitive ? needleRaw : needleRaw.toLowerCase();
  if (!needle) return [];

  const hits: SearchHit[] = [];
  let from = 0;
  for (;;) {
    const at = hay.indexOf(needle, from);
    if (at < 0 || hits.length >= max) break;
    from = at + 1; // overlapping matches are legitimate; step by one

    const quads: Array<[number, number, number, number]> = [];
    let x0 = Infinity,
      y0 = Infinity,
      x1 = -Infinity,
      y1 = -Infinity;
    for (let k = at; k < at + needle.length; k++) {
      const g = glyphs[origin[k]!];
      if (!g) continue;
      quads.push(g.box);
      if (g.box[0] < x0) x0 = g.box[0];
      if (g.box[1] < y0) y0 = g.box[1];
      if (g.box[2] > x1) x1 = g.box[2];
      if (g.box[3] > y1) y1 = g.box[3];
    }
    if (quads.length === 0) continue;
    hits.push({
      page: pageIndex,
      box: [x0, y0, x1, y1],
      quads,
      text: text.slice(at, at + needle.length),
    });
  }
  return hits;
}

/** The page's text as a single string, whitespace-collapsed. The common convenience wrapper. */
export function getPageText(
  doc: PdfDocument,
  pageIndex: number,
  opts: { allowRestricted?: boolean } = {},
): string {
  // Was hard-coded to allowRestricted: true, which quietly bypassed the /P copy check that
  // extractGlyphs enforces — the restriction applied or not depending on which entry point you
  // happened to call.
  const glyphs = extractGlyphs(doc, pageIndex, { allowRestricted: opts.allowRestricted === true });
  let out = "";
  let space = false;
  for (const g of glyphs) {
    if (g.unicode <= 0) continue;
    if (isSpace(g.unicode)) {
      space = true;
      continue;
    }
    if (space && out) out += " ";
    space = false;
    out += String.fromCodePoint(g.unicode);
  }
  return out;
}
