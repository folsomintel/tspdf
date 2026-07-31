/** Text extraction vs pdfium.
 *
 * Two things are measured, and only the second is a gate:
 *
 * 1. CHARACTER RECALL — of the non-whitespace characters pdfium reports, how many do we produce?
 *    Compared as a multiset, because pdfium's text page does not emit glyphs in content order and
 *    inserts synthetic whitespace between segments; neither difference matters to a consumer.
 *
 * 2. WINDOW AGREEMENT — the product-level question. canopy's nearby-text algorithm asks "which
 *    words overlap this box-relative window"; run it over pdfium's char boxes and over ours and
 *    compare the strings. Our boxes come from advance width + font ascent/descent rather than the
 *    true glyph outline, so they are looser than pdfium's. This measures whether that ever changes
 *    an answer, which is the only way the looseness could hurt.
 */
import { readFileSync } from "node:fs";
import { RawDoc, type CharInfo } from "../../canopy-ts/src/pdf/pdfium.ts";
import { PdfDocument } from "../src/doc/doc.ts";
import { extractGlyphs } from "../src/text/content.ts";
import { GlyphPage } from "../src/text/page-text.ts";
import { corpus, ROOT } from "./corpus.ts";

const LEFT_W = 240.0;
const ABOVE_PAD = 6.0;
const MAX_PAGES = 4;

function isWs(c: number): boolean {
  return c === 0 || c === 32 || (c >= 9 && c <= 13) || c === 0xa0;
}

/** Multiset recall/precision over non-whitespace characters. */
function charAgreement(mine: number[], theirs: number[]): { recall: number; precision: number } {
  const count = (xs: number[]): Map<number, number> => {
    const m = new Map<number, number>();
    for (const c of xs) if (!isWs(c)) m.set(c, (m.get(c) ?? 0) + 1);
    return m;
  };
  const a = count(mine),
    b = count(theirs);
  let inter = 0,
    totalA = 0,
    totalB = 0;
  for (const [k, v] of a) {
    totalA += v;
    inter += Math.min(v, b.get(k) ?? 0);
  }
  for (const v of b.values()) totalB += v;
  return {
    recall: totalB === 0 ? 1 : inter / totalB,
    precision: totalA === 0 ? 1 : inter / totalA,
  };
}

/** Normalise for window comparison: collapse runs of whitespace, trim. */
function norm(s: string): string {
  return s.replace(/\s+/g, " ").trim();
}

let files = 0;
let sumRecall = 0,
  sumPrec = 0,
  pages = 0;
let winTotal = 0,
  winSame = 0;
const worst: Array<{ file: string; recall: number }> = [];
const perFile = new Map<string, { same: number; total: number }>();
const winMismatch: Array<{ file: string; mine: string; theirs: string }> = [];

for (const path of corpus()) {
  const rel = path.slice(ROOT.length + 6);
  const bytes = new Uint8Array(readFileSync(path));

  let raw: RawDoc | null = null;
  try {
    raw = await RawDoc.open(bytes);
    const doc = PdfDocument.open(bytes);
    const nPages = Math.min(raw.nPages, doc.pageCount, MAX_PAGES);
    let fileRecall = 0,
      filePages = 0;

    for (let p = 0; p < nPages; p++) {
      const theirs: CharInfo[] = raw.page(p).chars();
      const mine = extractGlyphs(doc, p, { allowRestricted: true });
      if (theirs.length === 0 && mine.length === 0) continue;

      const ag = charAgreement(
        mine.map((g) => g.unicode),
        theirs.map((c) => c.code),
      );
      sumRecall += ag.recall;
      sumPrec += ag.precision;
      pages++;
      fileRecall += ag.recall;
      filePages++;

      // window agreement over the page's widget label windows
      const widgets = raw.page(p).widgets();
      if (widgets.length === 0) continue;
      const gpMine = new GlyphPage(mine.map((g) => ({ code: g.unicode, box: g.box })));
      const gpTheirs = new GlyphPage(theirs.map((c) => ({ code: c.code, box: c.box })));

      for (const w of widgets) {
        const [x0, y0, x1, y1] = w.rect;
        const h = y1 - y0;
        const wins: Array<[number, number, number, number]> = [
          [x0 - LEFT_W, y0, x0 - 1, y1],
          [x0, y1 + 1, x1, y1 + Math.max(h, 8) + ABOVE_PAD],
        ];
        for (const win of wins) {
          const a = norm(gpMine.windowText(win[0], win[1], win[2], win[3]));
          const b = norm(gpTheirs.windowText(win[0], win[1], win[2], win[3]));
          winTotal++;
          const pf = perFile.get(rel) ?? { same: 0, total: 0 };
          pf.total++;
          if (a === b) {
            winSame++;
            pf.same++;
          } else if (winMismatch.length < 6)
            winMismatch.push({ file: `${rel} p${p}`, mine: a, theirs: b });
          perFile.set(rel, pf);
        }
      }
    }
    if (filePages > 0) {
      files++;
      worst.push({ file: rel, recall: fileRecall / filePages });
    }
  } catch (e) {
    console.log(`  ERROR ${rel}: ${(e as Error).message}`);
  } finally {
    raw?.destroy();
  }
}

worst.sort((a, b) => a.recall - b.recall);

console.log(`\n${files} files / ${pages} pages compared\n`);
console.log(`character recall vs pdfium    ${((100 * sumRecall) / pages).toFixed(2)}%`);
console.log(`character precision           ${((100 * sumPrec) / pages).toFixed(2)}%`);
console.log(
  `window agreement              ${((100 * winSame) / winTotal).toFixed(2)}%  (${winSame}/${winTotal})`,
);

console.log(`\nlowest-recall files:`);
for (const w of worst.slice(0, 8))
  console.log(`  ${(100 * w.recall).toFixed(1).padStart(6)}%  ${w.file}`);

const winWorst = [...perFile.entries()]
  .map(([f, v]) => ({ file: f, pct: v.total ? v.same / v.total : 1, total: v.total }))
  .sort((a, b) => a.pct - b.pct);
console.log(`\nlowest window-agreement files:`);
for (const w of winWorst.slice(0, 8)) {
  console.log(`  ${(100 * w.pct).toFixed(1).padStart(6)}%  ${w.file}  (${w.total} windows)`);
}
{
  const clean = winWorst.filter((w) => !/JPMKYC1|GSKYC1/.test(w.file));
  const s2 = clean.reduce((a, w) => a + w.pct * w.total, 0);
  const t2 = clean.reduce((a, w) => a + w.total, 0);
  console.log(
    `\nwindow agreement excluding the two mojibake-font files: ` +
      `${((100 * s2) / t2).toFixed(2)}%  (${t2} windows, ${winWorst.length - clean.length} files excluded)`,
  );
}

if (winMismatch.length) {
  console.log(`\nsample window mismatches:`);
  for (const m of winMismatch) {
    console.log(`  ${m.file}`);
    console.log(`    mine  : ${JSON.stringify(m.mine.slice(0, 90))}`);
    console.log(`    pdfium: ${JSON.stringify(m.theirs.slice(0, 90))}`);
  }
}

// Fail closed. This printed its metrics and exited 0 regardless, so a regression to 50% recall
// would have looked identical to a clean run. Thresholds sit just below the current numbers
// (99.80% recall, 95.57% window agreement) so real movement trips them.
const MIN_RECALL = 0.995;
const MIN_WINDOW = 0.94;
if (files === 0) {
  console.log("FAIL: no files compared — the corpus is missing");
  process.exitCode = 1;
} else {
  const recall = sumRecall / pages;
  const winAgree = winTotal ? winSame / winTotal : 0;
  if (recall < MIN_RECALL) {
    console.log(
      `FAIL: character recall ${(recall * 100).toFixed(2)}% < ${(MIN_RECALL * 100).toFixed(2)}%`,
    );
    process.exitCode = 1;
  }
  if (winAgree < MIN_WINDOW) {
    console.log(
      `FAIL: window agreement ${(winAgree * 100).toFixed(2)}% < ${(MIN_WINDOW * 100).toFixed(2)}%`,
    );
    process.exitCode = 1;
  }
}
