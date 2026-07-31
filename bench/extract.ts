/** Text extraction speed: pure-TS content-stream interpreter vs pdfium's text page.
 *
 * pdfium's API costs two WASM boundary crossings per character — FPDFText_GetUnicode and
 * FPDFText_GetCharBox — plus a malloc'd out-param per call. canopy-ts/src/pdf/pdfium.ts:200 does
 * exactly that loop. Interpreting the content stream in-process has no boundary to cross.
 *
 * Not a like-for-like victory lap: pdfium builds a richer text page (it sorts into reading order
 * and derives its boxes from real glyph outlines). test/text-diff.ts is where correctness is
 * measured; this is only about throughput. */
import { readFileSync } from "node:fs";
import { RawDoc } from "../../canopy-ts/src/pdf/pdfium.ts";
import { PdfDocument } from "../src/doc/doc.ts";
import { extractGlyphs } from "../src/text/content.ts";
import { corpus, ROOT } from "./../test/corpus.ts";

function med(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}
async function t(n: number, fn: () => unknown): Promise<number> {
  for (let i = 0; i < 2; i++) await fn();
  const ts: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = performance.now();
    await fn();
    ts.push(performance.now() - a);
  }
  return med(ts);
}

const MAX_PAGES = 4;
console.log("text extraction, first 4 pages (median of 8)");
console.log("  file                                     glyphs     proto     pdfium   speedup");

let sumMine = 0,
  sumTheirs = 0,
  sumGlyphs = 0;
for (const path of corpus()) {
  const rel = path.slice(ROOT.length + 6);
  const bytes = new Uint8Array(readFileSync(path));

  const doc0 = PdfDocument.open(bytes);
  const nPages = Math.min(doc0.pageCount, MAX_PAGES);
  const glyphs = (() => {
    let n = 0;
    for (let p = 0; p < nPages; p++) n += extractGlyphs(doc0, p, { allowRestricted: true }).length;
    return n;
  })();
  if (glyphs === 0) continue;

  // Each iteration opens the document, so both columns include parse cost — that is the shape a
  // caller actually pays, and it is the same shape on both sides.
  const mine = await t(8, () => {
    const d = PdfDocument.open(bytes);
    for (let p = 0; p < nPages; p++) extractGlyphs(d, p, { allowRestricted: true });
  });
  const theirs = await t(8, async () => {
    const d = await RawDoc.open(bytes);
    for (let p = 0; p < Math.min(d.nPages, MAX_PAGES); p++) d.page(p).chars();
    d.destroy();
  });

  sumMine += mine;
  sumTheirs += theirs;
  sumGlyphs += glyphs;
  console.log(
    `  ${rel.padEnd(38)} ${String(glyphs).padStart(7)} ${mine.toFixed(2).padStart(8)}ms ` +
      `${theirs.toFixed(2).padStart(8)}ms   ${(theirs / mine).toFixed(2)}x`,
  );
}

console.log(
  `\n  ${"TOTAL".padEnd(38)} ${String(sumGlyphs).padStart(7)} ` +
    `${sumMine.toFixed(2).padStart(8)}ms ${sumTheirs.toFixed(2).padStart(8)}ms   ` +
    `${(sumTheirs / sumMine).toFixed(2)}x`,
);
