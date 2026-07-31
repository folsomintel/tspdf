/** Text-window benchmark: struct-of-arrays + grid vs. the object-array approach currently in
 * a straight per-character walk of pdfium's text page.
 *
 * Both sides are fed the *same* pdfium char boxes, so this isolates the query layer — it is not a
 * claim about text extraction, which the prototype does not implement. The baseline below is a
 * direct transcription of the existing wordsFor()/windowText() so the comparison is honest, and
 * every query's output is asserted identical before any timing is reported.
 *
 * Query set is realistic: the label windows text.ts derives for each widget on the page, which is
 * exactly what the agent's inspect() drives. */
import { readFileSync } from "node:fs";
import { RawDoc, type CharInfo } from "../test/pdfium.ts";
import { GlyphPage } from "../src/text/page-text.ts";
import { ROOT } from "../test/corpus.ts";

const LEFT_W = 240.0;
const ABOVE_PAD = 6.0;

// ---- baseline: a straight per-character walk of pdfium's text page ------------------------

interface Word {
  text: string;
  boxes: CharInfo["box"][];
}

function wordsForBaseline(chars: CharInfo[]): Word[] {
  const words: Word[] = [];
  let cur: Word | null = null;
  for (const c of chars) {
    const ch = String.fromCodePoint(c.code);
    if (/\s/.test(ch) || c.code === 0) {
      cur = null;
      continue;
    }
    if (!cur) {
      cur = { text: "", boxes: [] };
      words.push(cur);
    }
    cur.text += ch;
    cur.boxes.push(c.box);
  }
  return words;
}

function overlaps(box: CharInfo["box"], win: readonly [number, number, number, number]): boolean {
  return !(box[2] < win[0] || box[0] > win[2] || box[3] < win[1] || box[1] > win[3]);
}

function windowTextBaseline(words: Word[], win: [number, number, number, number]): string {
  return words
    .filter((w) => w.boxes.some((b) => overlaps(b, win)))
    .map((w) => w.text)
    .join(" ");
}

// ---- fixture ---------------------------------------------------------------------------------

const file = process.argv[2] ?? `${ROOT}/data/gold/native/irs/f990.pdf`;
const bytes = new Uint8Array(readFileSync(file));
const raw = await RawDoc.open(bytes);

let page = 0,
  chars: CharInfo[] = [],
  widgets = raw.page(0).widgets();
for (let p = 0; p < raw.nPages; p++) {
  // pick the busiest page
  const c = raw.page(p).chars();
  if (c.length > chars.length) {
    chars = c;
    page = p;
    widgets = raw.page(p).widgets();
  }
}

// label windows, per text.ts
const queries: [number, number, number, number][] = [];
for (const w of widgets) {
  const [x0, y0, x1, y1] = w.rect;
  const h = y1 - y0;
  queries.push([x0 - LEFT_W, y0, x0 - 1, y1]); // left
  queries.push([x0, y1 + 1, x1, y1 + Math.max(h, 8) + ABOVE_PAD]); // above
}
if (queries.length === 0) {
  console.log("no widgets on this file; nothing to query");
  process.exit(0);
}

console.log(
  `${file.slice(ROOT.length + 1)} page ${page}: ${chars.length} glyphs, ` +
    `${widgets.length} widgets, ${queries.length} queries\n`,
);

// ---- correctness first -----------------------------------------------------------------------

const baseWords = wordsForBaseline(chars);
const soa = new GlyphPage(chars);

let diffs = 0;
for (const q of queries) {
  const a = windowTextBaseline(baseWords, q);
  const b = soa.windowText(q[0], q[1], q[2], q[3]);
  if (a !== b) {
    if (diffs < 3) {
      console.log(`  MISMATCH win=${JSON.stringify(q.map((v) => +v.toFixed(1)))}`);
      console.log(`    baseline: ${JSON.stringify(a.slice(0, 90))}`);
      console.log(`    soa     : ${JSON.stringify(b.slice(0, 90))}`);
    }
    diffs++;
  }
}
console.log(
  diffs === 0
    ? `output identical on all ${queries.length} queries\n`
    : `${diffs}/${queries.length} MISMATCHED — timings below are meaningless\n`,
);

// ---- timing ------------------------------------------------------------------------------------

function med(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}
function t(n: number, fn: () => unknown): number {
  for (let i = 0; i < 3; i++) fn();
  const ts: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = performance.now();
    fn();
    ts.push(performance.now() - a);
  }
  return med(ts);
}

const buildBase = t(10, () => wordsForBaseline(chars));
const buildSoa = t(10, () => new GlyphPage(chars));

const wb = wordsForBaseline(chars);
const ws = new GlyphPage(chars);
const queryBase = t(10, () => {
  for (const q of queries) windowTextBaseline(wb, q);
});
const querySoa = t(10, () => {
  for (const q of queries) ws.windowText(q[0], q[1], q[2], q[3]);
});

const fmt = (v: number) => v.toFixed(3).padStart(9);
console.log("                        baseline        SoA+grid      speedup");
console.log(
  `  build (once/page)  ${fmt(buildBase)} ms ${fmt(buildSoa)} ms   ${(buildBase / buildSoa).toFixed(1)}x`,
);
console.log(
  `  ${String(queries.length).padStart(4)} queries        ${fmt(queryBase)} ms ${fmt(querySoa)} ms   ${(queryBase / querySoa).toFixed(1)}x`,
);
console.log(
  `  build + queries    ${fmt(buildBase + queryBase)} ms ${fmt(buildSoa + querySoa)} ms   ` +
    `${((buildBase + queryBase) / (buildSoa + querySoa)).toFixed(1)}x`,
);

raw.destroy();
