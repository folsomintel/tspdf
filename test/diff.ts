/** Differential harness: pure-TS reader vs pdfium, field for field, over the whole corpus.
 *
 * pdfium is the oracle — the same one canopy-ts's own oracle.ts is built on — so "correct" here
 * means "indistinguishable from what canopy already trusts". This is the gate that makes a long
 * autonomous loop converge: it turns any PDF into a labelled test case with no hand-authoring.
 *
 * Imports canopy-ts's bindings read-only. Nothing in this folder writes to canopy-ts. */
import { readFileSync } from "node:fs";
import { RawDoc, type RawWidget } from "../../canopy-ts/src/pdf/pdfium.ts";
import { PdfDocument } from "../src/doc/doc.ts";
import { widgets, type ProtoWidget } from "../src/form/acroform.ts";
import { corpus, ROOT } from "./corpus.ts";

const RECT_TOL = 0.01; // pdfium hands back float32; we parse float64 from the file

interface Mismatch {
  file: string;
  page: number;
  idx: number;
  field: string;
  got: string;
  want: string;
}

function fmtRect(r: readonly number[]): string {
  return "[" + r.map((v) => v.toFixed(2)).join(", ") + "]";
}

function compare(
  file: string,
  page: number,
  mine: ProtoWidget[],
  theirs: RawWidget[],
  out: Mismatch[],
): void {
  if (mine.length !== theirs.length) {
    out.push({
      file,
      page,
      idx: -1,
      field: "widget count",
      got: String(mine.length),
      want: String(theirs.length),
    });
    return; // index-wise comparison is meaningless once the counts diverge
  }
  for (let i = 0; i < mine.length; i++) {
    const a = mine[i]!,
      b = theirs[i]!;
    const push = (field: string, got: unknown, want: unknown): void => {
      out.push({ file, page, idx: i, field, got: String(got), want: String(want) });
    };
    if (a.fieldName !== b.fieldName) push("fieldName", a.fieldName, b.fieldName);
    if (a.fieldType !== b.fieldType) push("fieldType", a.fieldType, b.fieldType);
    if (a.flags !== b.flags) push("flags", a.flags, b.flags);
    if (a.alternateName !== b.alternateName)
      push("alternateName", a.alternateName, b.alternateName);
    if (a.maxLen !== b.maxLen) push("maxLen", a.maxLen, b.maxLen);
    for (let k = 0; k < 4; k++) {
      if (Math.abs(a.rect[k]! - b.rect[k]!) > RECT_TOL) {
        push("rect", fmtRect(a.rect), fmtRect(b.rect));
        break;
      }
    }
    if (a.options.join("") !== b.options.join("")) {
      push("options", JSON.stringify(a.options), JSON.stringify(b.options));
    }
    for (const k of ["format", "validate", "calculate"] as const) {
      if (a.js[k] !== b.js[k]) push(`js.${k}`, JSON.stringify(a.js[k]), JSON.stringify(b.js[k]));
    }
  }
}

const files = corpus();
const mismatches: Mismatch[] = [];
let comparedFiles = 0,
  comparedWidgets = 0;
const errors: string[] = [];

for (const path of files) {
  const rel = path.slice(ROOT.length + 1);
  const bytes = new Uint8Array(readFileSync(path));

  let raw: RawDoc | null = null;
  try {
    raw = await RawDoc.open(bytes);
    const doc = PdfDocument.open(bytes);
    const n = Math.min(raw.nPages, doc.pageCount);
    if (raw.nPages !== doc.pageCount) {
      mismatches.push({
        file: rel,
        page: -1,
        idx: -1,
        field: "pageCount",
        got: String(doc.pageCount),
        want: String(raw.nPages),
      });
    }
    for (let p = 0; p < n; p++) {
      const mine = widgets(doc, p);
      const theirs = raw.page(p).widgets();
      comparedWidgets += theirs.length;
      compare(rel, p, mine, theirs, mismatches);
    }
    comparedFiles++;
  } catch (e) {
    errors.push(`${rel}: ${(e as Error).message}`);
  } finally {
    raw?.destroy();
  }
}

// ---- report ---------------------------------------------------------------------------------

const byField = new Map<string, Mismatch[]>();
for (const m of mismatches) {
  const list = byField.get(m.field) ?? [];
  list.push(m);
  byField.set(m.field, list);
}

console.log(`compared ${comparedFiles} files / ${comparedWidgets} pdfium widgets\n`);

if (errors.length) {
  console.log(`errors (${errors.length}):`);
  for (const e of errors.slice(0, 10)) console.log(`  ${e}`);
  console.log();
}

if (mismatches.length === 0) {
  console.log("no mismatches — pure-TS reader agrees with pdfium on every field");
} else {
  console.log(`${mismatches.length} mismatches across ${byField.size} field kinds:\n`);
  const sorted = [...byField.entries()].sort((a, b) => b[1].length - a[1].length);
  for (const [field, list] of sorted) {
    console.log(`  ${field}  (${list.length})`);
    for (const m of list.slice(0, 4)) {
      console.log(`     ${m.file} p${m.page}#${m.idx}`);
      console.log(`       mine:   ${m.got.slice(0, 100)}`);
      console.log(`       pdfium: ${m.want.slice(0, 100)}`);
    }
    if (list.length > 4) console.log(`     … ${list.length - 4} more`);
    console.log();
  }
}

process.exit(mismatches.length === 0 && errors.length === 0 ? 0 : 1);
