/** Coverage over obscure, hostile, and otherwise unrepresentative PDFs.
 *
 * The gold corpus is 46 well-formed government forms — it exercises almost none of the format.
 * This runs against two collections built from files that broke a real parser:
 *
 *   mozilla/pdf.js  test/pdfs   — ~677 files, each attached to a bug report
 *   chromium/pdfium testing/resources — ~255 files written to stress a parser deliberately
 *
 * Four phases, each isolating a different failure mode:
 *   1. survive  — does anything throw, hang, or return nonsense structure?
 *   2. agree    — page count and widget records vs pdfium, file by file
 *   3. text     — does extraction run without crashing, and produce plausible output?
 *   4. write    — fill + save + reparse, on every file that has fields
 *
 * Run with a directory argument, or with no arguments to use the scratchpad download.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { RawDoc } from "../../canopy-ts/src/pdf/pdfium.ts";
import { PdfDocument } from "../src/doc/doc.ts";
import { widgets } from "../src/form/acroform.ts";
import { extractGlyphs } from "../src/text/content.ts";
import { Form } from "../src/form/form.ts";

const ROOTS = process.argv.slice(2);
if (ROOTS.length === 0) {
  console.error("usage: bun test/wild.ts <dir> [dir...]");
  process.exit(2);
}

function findPdfs(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(d);
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(p);
      else if (e.toLowerCase().endsWith(".pdf")) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}

const files: string[] = [];
for (const r of ROOTS) files.push(...findPdfs(r));
console.log(`${files.length} files\n`);

interface Row {
  file: string;
  bytes: number;
  ourPages: number;
  theirPages: number;
  ourWidgets: number;
  theirWidgets: number;
  enc: boolean;
  recon: boolean;
  ms: number;
  error: string | null;
  textGlyphs: number;
  textError: string | null;
}

const rows: Row[] = [];
const SLOW_MS = 2000;

// ---------------------------------------------------------------- phases 1–3, per file
for (const path of files) {
  const short = path.split("/").slice(-2).join("/");
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(readFileSync(path));
  } catch {
    continue;
  }

  const row: Row = {
    file: short,
    bytes: bytes.length,
    ourPages: -1,
    theirPages: -1,
    ourWidgets: -1,
    theirWidgets: -1,
    enc: false,
    recon: false,
    ms: 0,
    error: null,
    textGlyphs: -1,
    textError: null,
  };

  const t0 = performance.now();
  let doc: PdfDocument | null = null;
  try {
    doc = PdfDocument.open(bytes);
    row.ourPages = doc.pageCount;
    row.enc = doc.encrypted;
    row.recon = doc.reconstructed;
    let w = 0;
    for (let p = 0; p < Math.min(doc.pageCount, 50); p++) w += widgets(doc, p).length;
    row.ourWidgets = w;
  } catch (e) {
    row.error = `open: ${(e as Error).message.slice(0, 80)}`;
  }
  row.ms = performance.now() - t0;

  // text extraction is a separate failure surface
  if (doc && !row.error) {
    try {
      let g = 0;
      for (let p = 0; p < Math.min(doc.pageCount, 3); p++)
        g += extractGlyphs(doc, p, { allowRestricted: true }).length;
      row.textGlyphs = g;
    } catch (e) {
      row.textError = (e as Error).message.slice(0, 80);
    }
  }

  // pdfium reference. It can legitimately refuse files we accept and vice versa.
  let raw: RawDoc | null = null;
  try {
    raw = await RawDoc.open(bytes);
    row.theirPages = raw.nPages;
    let w = 0;
    for (let p = 0; p < Math.min(raw.nPages, 50); p++) w += raw.page(p).widgets().length;
    row.theirWidgets = w;
  } catch {
    row.theirPages = -1;
  } finally {
    try {
      raw?.destroy();
    } catch {
      /* pdfium teardown on a broken doc */
    }
  }

  rows.push(row);
}

// ------------------------------------------------------------------------------- report
const opened = rows.filter((r) => r.error === null && r.ourPages > 0);
const threw = rows.filter((r) => r.error !== null);
const zeroPages = rows.filter((r) => r.error === null && r.ourPages === 0);
const theirsOpened = rows.filter((r) => r.theirPages > 0);
const bothOpened = rows.filter((r) => r.ourPages > 0 && r.theirPages > 0);

console.log("=== phase 1: survival ===");
console.log(`  opened by us       ${opened.length}/${rows.length}`);
console.log(`  opened by pdfium   ${theirsOpened.length}/${rows.length}`);
console.log(`  threw              ${threw.length}`);
console.log(`  zero pages         ${zeroPages.length}`);
console.log(`  needed recovery    ${rows.filter((r) => r.recon).length}`);
console.log(`  encrypted          ${rows.filter((r) => r.enc).length}`);

const weOnly = rows.filter((r) => r.ourPages > 0 && r.theirPages <= 0);
const theyOnly = rows.filter((r) => r.ourPages <= 0 && r.theirPages > 0);
console.log(`  we open, pdfium does not   ${weOnly.length}`);
console.log(`  pdfium opens, we do not    ${theyOnly.length}`);

if (threw.length) {
  console.log("\n  throws:");
  for (const r of threw.slice(0, 15)) console.log(`    ${r.file}  ${r.error}`);
  if (threw.length > 15) console.log(`    … ${threw.length - 15} more`);
}
if (theyOnly.length) {
  console.log("\n  pdfium opens, we return nothing:");
  for (const r of theyOnly.slice(0, 15)) {
    console.log(
      `    ${r.file}  (${r.bytes}B, pdfium ${r.theirPages}p)${r.recon ? " [recovered]" : ""}`,
    );
  }
  if (theyOnly.length > 15) console.log(`    … ${theyOnly.length - 15} more`);
}

console.log("\n=== phase 2: agreement with pdfium ===");
const pageAgree = bothOpened.filter((r) => r.ourPages === r.theirPages);
const widgetAgree = bothOpened.filter((r) => r.ourWidgets === r.theirWidgets);
console.log(
  `  page count agrees    ${pageAgree.length}/${bothOpened.length}` +
    `  (${((100 * pageAgree.length) / Math.max(1, bothOpened.length)).toFixed(1)}%)`,
);
console.log(
  `  widget count agrees  ${widgetAgree.length}/${bothOpened.length}` +
    `  (${((100 * widgetAgree.length) / Math.max(1, bothOpened.length)).toFixed(1)}%)`,
);

const pageDiff = bothOpened.filter((r) => r.ourPages !== r.theirPages);
if (pageDiff.length) {
  console.log("\n  page-count disagreements:");
  for (const r of pageDiff.slice(0, 12))
    console.log(`    ${r.file}  ours=${r.ourPages} pdfium=${r.theirPages}`);
  if (pageDiff.length > 12) console.log(`    … ${pageDiff.length - 12} more`);
}
const wDiff = bothOpened.filter((r) => r.ourWidgets !== r.theirWidgets);
if (wDiff.length) {
  console.log("\n  widget-count disagreements:");
  for (const r of wDiff.slice(0, 12))
    console.log(`    ${r.file}  ours=${r.ourWidgets} pdfium=${r.theirWidgets}`);
  if (wDiff.length > 12) console.log(`    … ${wDiff.length - 12} more`);
}

console.log("\n=== phase 3: text extraction ===");
const textOk = rows.filter((r) => r.textError === null && r.textGlyphs >= 0);
const textThrew = rows.filter((r) => r.textError !== null);
console.log(`  ran without throwing  ${textOk.length}/${opened.length}`);
console.log(`  threw                 ${textThrew.length}`);
console.log(
  `  total glyphs          ${textOk.reduce((a, r) => a + r.textGlyphs, 0).toLocaleString()}`,
);
if (textThrew.length) {
  for (const r of textThrew.slice(0, 10)) console.log(`    ${r.file}  ${r.textError}`);
}

const slow = rows.filter((r) => r.ms > SLOW_MS).sort((a, b) => b.ms - a.ms);
if (slow.length) {
  console.log(`\n  slowest (>${SLOW_MS}ms):`);
  for (const r of slow.slice(0, 8))
    console.log(`    ${r.ms.toFixed(0)}ms  ${r.file} (${(r.bytes / 1024).toFixed(0)}KB)`);
}

// ------------------------------------------------------------------ phase 4: write round-trip
console.log("\n=== phase 4: write round-trip ===");
let wrote = 0,
  writeFail = 0,
  verified = 0,
  notPrefix = 0;
const writeErrors: string[] = [];
for (const path of files) {
  const short = path.split("/").slice(-2).join("/");
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(readFileSync(path));
  } catch {
    continue;
  }
  let form: Form;
  try {
    form = Form.open(bytes);
    if (form.doc.encrypted && !form.doc.cryptHandler) continue;
    if (form.doc.startxref < 0) continue; // recovery path: append is unsafe by design
  } catch {
    continue;
  }

  let targets: string[] = [];
  try {
    targets = form
      .fieldNames()
      .filter((n) => form.kindOf(n) === "text")
      .slice(0, 5);
  } catch {
    continue;
  }
  if (targets.length === 0) continue;

  try {
    for (const [i, n] of targets.entries())
      form.set(n, `W${i}`, { truncate: true, force: true, allowRestricted: true });
    const out = form.save().bytes;
    wrote++;

    // append-only invariant
    let prefix = out.length > bytes.length;
    if (prefix)
      for (let i = 0; i < bytes.length; i++)
        if (out[i] !== bytes[i]) {
          prefix = false;
          break;
        }
    if (!prefix) {
      notPrefix++;
      writeErrors.push(`${short}: output is not a prefix-extension`);
    }

    // re-read with pdfium: the widget count must not REGRESS. Asserting `after > 0` would be
    // wrong — pdfium reports no widgets on some of these files to begin with, and the write is
    // not responsible for that.
    let before = 0;
    try {
      const pre = await RawDoc.open(bytes);
      for (let p = 0; p < Math.min(pre.nPages, 50); p++) before += pre.page(p).widgets().length;
      pre.destroy();
    } catch {
      /* pdfium refuses the original; nothing to compare against */
    }
    const raw = await RawDoc.open(out);
    let after = 0;
    for (let p = 0; p < Math.min(raw.nPages, 50); p++) after += raw.page(p).widgets().length;
    raw.destroy();
    if (after >= before) verified++;
    else writeErrors.push(`${short}: pdfium widgets ${before} → ${after} after write`);
  } catch (e) {
    writeFail++;
    if (writeErrors.length < 20) writeErrors.push(`${short}: ${(e as Error).message.slice(0, 70)}`);
  }
}
console.log(`  files with text fields written  ${wrote}`);
console.log(`  pdfium widget count preserved   ${verified}`);
console.log(`  append-only violations          ${notPrefix}`);
console.log(`  write threw                     ${writeFail}`);
if (writeErrors.length) {
  console.log("  issues:");
  for (const e of writeErrors.slice(0, 15)) console.log(`    ${e}`);
  if (writeErrors.length > 15) console.log(`    … ${writeErrors.length - 15} more`);
}
