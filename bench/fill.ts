/** Fill benchmark — the headline claim.
 *
 * 200 synthesized widgets on the bill-of-lading template, filled two ways by pdfkernel:
 *
 *   "stateless"  — open + set + save per call, i.e. apples-to-apples with a one-shot filler
 *   "live handle"— open once, then time only set + save, i.e. what the API shape unlocks
 *
 * The baseline is mupdf doing the same work the only way it can: open, `setTextValue` per field,
 * and a full rewrite on save. That full rewrite is the point of the comparison, not an unfair
 * handicap — it is what every non-incremental writer pays.
 *
 * Correctness is checked at the end: the saved bytes are re-read by pdfium and mupdf, because a
 * fast writer that emits an unreadable file is not fast, it is broken. */
import { readFileSync } from "node:fs";
import * as mupdf from "mupdf";
import { synthesizeInto, type SynthField } from "../src/form/synthesize.ts";
import { saveIncremental } from "../src/write/save.ts";
import { PdfDocument } from "../src/doc/doc.ts";
import { RawDoc } from "../test/pdfium.ts";
import { Form } from "../src/form/form.ts";
import { ROOT } from "../test/corpus.ts";

/** The baseline: mupdf's own fill path, open → set → full rewrite. */
function mupdfFill(bytes: Uint8Array, values: Record<string, string>): Uint8Array {
  const d = mupdf.PDFDocument.openDocument(bytes, "application/pdf") as InstanceType<
    typeof mupdf.PDFDocument
  >;
  try {
    for (let p = 0; p < d.countPages(); p++) {
      for (const w of d.loadPage(p).getWidgets()) {
        const v = values[w.getName()];
        if (v !== undefined) w.setTextValue(v);
      }
    }
    return new Uint8Array(d.saveToBuffer("incremental=no").asUint8Array());
  } finally {
    d.destroy();
  }
}

function med(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}
async function t(n: number, fn: () => unknown): Promise<number> {
  for (let i = 0; i < 3; i++) await fn(); // warm
  const ts: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = performance.now();
    await fn();
    ts.push(performance.now() - a);
  }
  return med(ts);
}

const base = new Uint8Array(readFileSync(`${ROOT}/data/gold/manual/bill_of_lading_template.pdf`));
const fields: SynthField[] = Array.from({ length: 200 }, (_, i) => ({
  key: `f${i}`,
  bbox: [40, Math.max(20, 740 - i * 3.5), 290, Math.max(20, 740 - i * 3.5) + 3] as [
    number,
    number,
    number,
    number,
  ],
  page: 0,
  valueType: i % 9 === 0 ? ("bool" as const) : ("text" as const),
}));
const synthDoc = PdfDocument.open(base);
synthesizeInto(synthDoc, fields);
const synth = saveIncremental(synthDoc).bytes;

const allValues: Record<string, string> = {};
for (const f of fields) if (f.valueType === "text") allValues[f.key] = `v${f.key}`;
const textKeys = Object.keys(allValues);

console.log(
  `fixture: ${(synth.length / 1024).toFixed(0)}KB, ${fields.length} widgets ` +
    `(${textKeys.length} text)\n`,
);

// ---- (1) cost vs. number of values set ------------------------------------------------------
console.log("cost vs. number of values set");
console.log("  n     mupdf fill()   proto stateless   proto live handle    appended");
for (const n of [1, 10, 50, 200]) {
  const keys = textKeys.slice(0, n);
  const subset: Record<string, string> = {};
  for (const k of keys) subset[k] = allValues[k]!;

  const mupdfMs = await t(5, () => mupdfFill(synth, subset));
  const statelessMs = await t(5, () => {
    const form = Form.open(synth);
    for (const k of keys) form.setText(k, subset[k]!, { allowRestricted: true });
    form.setNeedAppearances();
    return form.save().bytes;
  });

  const live = Form.open(synth);
  live.fieldNames(); // build the index once, as a long-lived handle would
  let appended = 0;
  const liveMs = await t(20, () => {
    for (const k of keys) live.setText(k, subset[k]!, { allowRestricted: true });
    const r = live.save();
    appended = r.appended;
    return r.bytes;
  });

  console.log(
    `  ${String(n).padStart(3)}   ${mupdfMs.toFixed(2).padStart(8)} ms   ` +
      `${statelessMs.toFixed(2).padStart(10)} ms   ${liveMs.toFixed(3).padStart(13)} ms   ` +
      `${(appended / 1024).toFixed(1).padStart(7)} KB`,
  );
}

// ---- (2) output size ------------------------------------------------------------------------
console.log("\noutput size for a 1-value fill");
{
  const one = { [textKeys[0]!]: "hello" };
  const mupdfOut = mupdfFill(synth, one);
  const form = Form.open(synth);
  form.setText(textKeys[0]!, "hello", { allowRestricted: true });
  const protoOut = form.save();
  console.log(`  mupdf full rewrite   ${(mupdfOut.length / 1024).toFixed(0)} KB total`);
  console.log(
    `  proto append-only    ${(protoOut.bytes.length / 1024).toFixed(0)} KB total ` +
      `(${protoOut.appended} bytes appended, ${protoOut.objectsWritten} objects)`,
  );
}

// ---- (3) correctness: can the real engines read what we wrote? ------------------------------
console.log("\nround-trip check on proto output");
{
  const form = Form.open(synth);
  for (const k of textKeys.slice(0, 50)) form.setText(k, `filled-${k}`, { allowRestricted: true });
  form.setNeedAppearances();
  const out = form.save().bytes;

  const raw = await RawDoc.open(out);
  const wCount = raw.page(0).widgets().length;
  const namesOk = raw
    .page(0)
    .widgets()
    .slice(0, 3)
    .map((w) => w.fieldName);
  raw.destroy();

  const d = mupdf.PDFDocument.openDocument(out, "application/pdf") as InstanceType<
    typeof mupdf.PDFDocument
  >;
  const widgets = d.loadPage(0).getWidgets();
  let matched = 0;
  for (const w of widgets) {
    const name = w.getName();
    if (name.startsWith("f") && w.getValue() === `filled-${name}`) matched++;
  }
  d.destroy();

  console.log(`  pdfium: ${wCount} widgets, first names ${JSON.stringify(namesOk)}`);
  console.log(`  mupdf : ${matched}/50 values read back correctly`);
  console.log(matched === 50 && wCount === 200 ? "  OK" : "  MISMATCH");
}
