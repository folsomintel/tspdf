/** Open + full AcroForm walk: pure TS vs pdfium vs mupdf.
 *
 * Fairness notes, since these are not identical workloads by default:
 *   - proto and pdfium both produce the *complete* widget record (qualified name, /TU, flags,
 *     rect, /MaxLen, /Opt, and the three /AA JavaScript actions). test/diff.ts proves they agree.
 *   - mupdf is asked only for widget names, which is strictly less work — it is included as the
 *     lower bound canopy's fill path actually pays, not as a like-for-like comparison.
 *
 * Cold start is NOT measured here — in-process "first call" timings conflate JIT warmup with
 * module instantiation and are not comparable across engines. Use bench/cold/run.sh, which spawns
 * a fresh process per engine and measures time-to-first-result. */
import { readFileSync } from "node:fs";
import * as mupdf from "mupdf";
import { RawDoc } from "../../canopy-ts/src/pdf/pdfium.ts";
import { PdfDocument } from "../src/doc/doc.ts";
import { allWidgets } from "../src/form/acroform.ts";
import { corpus, ROOT } from "../test/corpus.ts";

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

// ---- steady state -----------------------------------------------------------------------------

const files = corpus().filter((f) => {
  const b = new Uint8Array(readFileSync(f));
  try {
    return allWidgets(PdfDocument.open(b)).some((w) => w.length > 0);
  } catch {
    return false;
  }
});

console.log("open + full widget walk, per file (median of 10)");
console.log(
  "  file                                        size   widgets    proto    pdfium     mupdf*",
);

let sumProto = 0,
  sumPdfium = 0,
  sumMupdf = 0;
for (const f of files) {
  const bytes = new Uint8Array(readFileSync(f));
  const nW = allWidgets(PdfDocument.open(bytes)).reduce((a, w) => a + w.length, 0);

  const protoMs = await t(10, () => allWidgets(PdfDocument.open(bytes)));
  const pdfiumMs = await t(10, async () => {
    const d = await RawDoc.open(bytes);
    for (let p = 0; p < d.nPages; p++) d.page(p).widgets();
    d.destroy();
  });
  const mupdfMs = await t(10, () => {
    const d = mupdf.PDFDocument.openDocument(bytes, "application/pdf") as InstanceType<
      typeof mupdf.PDFDocument
    >;
    for (let p = 0; p < d.countPages(); p++)
      d.loadPage(p)
        .getWidgets()
        .map((w) => w.getName());
    d.destroy();
  });

  sumProto += protoMs;
  sumPdfium += pdfiumMs;
  sumMupdf += mupdfMs;
  console.log(
    `  ${f.slice(ROOT.length + 6).padEnd(40)} ${String(Math.round(bytes.length / 1024)).padStart(5)}K ` +
      `${String(nW).padStart(6)}  ${protoMs.toFixed(2).padStart(7)}ms ${pdfiumMs.toFixed(2).padStart(7)}ms ` +
      `${mupdfMs.toFixed(2).padStart(8)}ms`,
  );
}

console.log(
  `\n  ${"TOTAL".padEnd(40)} ${"".padStart(5)} ${"".padStart(6)}  ` +
    `${sumProto.toFixed(2).padStart(7)}ms ${sumPdfium.toFixed(2).padStart(7)}ms ${sumMupdf.toFixed(2).padStart(8)}ms`,
);
console.log(
  `\n  vs pdfium: ${(sumPdfium / sumProto).toFixed(2)}x   vs mupdf*: ${(sumMupdf / sumProto).toFixed(2)}x`,
);
console.log("  * mupdf column is names-only — less work than the other two columns");
