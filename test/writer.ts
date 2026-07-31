/** Writer gate: synthesize → fill every field kind → flatten, verified by pdfium and mupdf.
 *
 * Covers what canopy's mupdf writer does and this prototype previously did not: checkboxes, radio
 * groups, choice fields, widget authoring, and flattening. The field contract is canopy's
 * SynthField, so a passing run here means the two writers are interchangeable.
 *
 * Verification is always by a foreign engine. Our own reader agreeing with our own writer proves
 * nothing. */
import { readFileSync } from "node:fs";
import * as mupdf from "mupdf";
import { RawDoc } from "../../canopy-ts/src/pdf/pdfium.ts";
import { Form } from "../src/form/form.ts";
import { PdfDocument } from "../src/doc/doc.ts";
import { type SynthField } from "../src/form/synthesize.ts";
import { corpus, ROOT } from "./corpus.ts";
import { N } from "../src/core/names.ts";

const FLAT = `${ROOT}/data/gold/manual/bill_of_lading_template.pdf`;

function mkFields(page = 0): SynthField[] {
  const row = (i: number): [number, number, number, number] => [
    40,
    700 - i * 22,
    260,
    700 - i * 22 + 16,
  ];
  return [
    { key: "name", label: "Full name", bbox: row(0), page, valueType: "text" },
    { key: "notes", label: "Notes", bbox: row(1), page, valueType: "text", multiline: true },
    { key: "ssn", label: "SSN", bbox: row(2), page, valueType: "text", maxlen: 9, segmented: true },
    { key: "locked", label: "Locked", bbox: row(3), page, valueType: "text", readOnly: true },
    { key: "agree", label: "I agree", bbox: [300, 700, 316, 716], page, valueType: "bool" },
    {
      key: "state",
      label: "State",
      bbox: row(4),
      page,
      valueType: "choice",
      options: ["California", "New York", "Texas"],
    },
    { key: "sig", label: "Signature", bbox: row(5), page, valueType: "signature" },
    {
      key: "contact",
      label: "Preferred contact",
      bbox: [0, 0, 0, 0],
      page,
      valueType: "choice",
      radioOptions: [
        { value: "Email", bbox: [300, 660, 316, 676] },
        { value: "Phone", bbox: [340, 660, 356, 676] },
        { value: "Post", bbox: [380, 660, 396, 676] },
      ],
    },
  ];
}

let failures = 0;
const say = (ok: boolean, msg: string): void => {
  if (!ok) failures++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${msg}`);
};

// ---------------------------------------------------------------- 1. synthesize into a flat PDF
console.log("synthesize into a flat document");
const flatBytes = new Uint8Array(readFileSync(FLAT));
const f1 = Form.open(flatBytes);
const synth = f1.synthesize(mkFields(), { allowRestricted: true });
const synthBytes = f1.save().bytes;

say(synth.written.length === 7, `wrote ${synth.written.length}/7 fields`);
say(
  synth.skipped.length === 1 && synth.skipped[0]!.reason === "signature not emitted",
  `skipped signature (${synth.skipped.map((s) => s.reason).join("; ") || "none"})`,
);

{
  const raw = await RawDoc.open(synthBytes);
  const w = raw.page(0).widgets();
  const byName = new Map(w.map((x) => [x.fieldName, x]));
  raw.destroy();
  say(w.length === 9, `pdfium sees ${w.length} widgets (6 single + 3 radio kids)`);
  say(byName.get("name")?.fieldType === "/Tx", `name is /Tx (${byName.get("name")?.fieldType})`);
  say(
    byName.get("agree")?.fieldType === "/Btn",
    `agree is /Btn (${byName.get("agree")?.fieldType})`,
  );
  say(byName.get("state")?.fieldType === "/Ch", `state is /Ch (${byName.get("state")?.fieldType})`);
  say(
    byName.get("state")?.options.join(",") === "California,New York,Texas",
    `state options round-trip (${byName.get("state")?.options.join(",")})`,
  );
  say(byName.get("ssn")?.maxLen === 9, `ssn /MaxLen=9 (${byName.get("ssn")?.maxLen})`);
  say(byName.get("contact") !== undefined, "radio group present");
  say((byName.get("locked")?.flags ?? 0) & 1 ? true : false, "locked has read-only flag");
  say(
    byName.get("notes") !== undefined && ((byName.get("notes")!.flags >> 12) & 1) === 1,
    "notes has multiline flag",
  );
}

// refuses to double-synthesize
{
  const f = Form.open(synthBytes);
  let refused = false;
  try {
    f.synthesize(mkFields(), { allowRestricted: true });
  } catch {
    refused = true;
  }
  say(refused, "refuses to synthesize over live widgets");
}

// ---------------------------------------------------------------------------- 2. fill each kind
console.log("\nfill every field kind");
const f2 = Form.open(synthBytes);
// The fixture is unrestricted, but every write here opts in explicitly so the test exercises the
// same path a caller working on a permission-locked document would have to take.
const setR = (n: string, v: string | boolean) => f2.set(n, v, { allowRestricted: true });
const results = {
  name: setR("name", "Ada Lovelace"),
  notes: setR("notes", "First line of a longer note that should wrap across the box."),
  ssn: setR("ssn", "123456789"),
  agree: setR("agree", true),
  state: setR("state", "New York"),
  contact: setR("contact", "Phone"),
  locked: setR("locked", "nope"),
  badState: setR("state", "Atlantis"),
  badRadio: setR("contact", "Carrier pigeon"),
};
const filledBytes = f2.save().bytes;

say(results.name.ok, "set text");
say(results.notes.ok, "set multiline");
say(results.ssn.ok, "set comb");
say(results.agree.ok, "set checkbox");
say(results.state.ok, "set choice");
say(results.contact.ok, "set radio");
say(!results.locked.ok, `read-only rejected (${results.locked.reason})`);
say(!results.badState.ok, `invalid choice rejected (${results.badState.reason})`);
say(!results.badRadio.ok, `invalid radio option rejected (${results.badRadio.reason})`);

{
  const d = mupdf.PDFDocument.openDocument(filledBytes, "application/pdf") as InstanceType<
    typeof mupdf.PDFDocument
  >;
  const vals = new Map<string, string>();
  const checks = new Map<string, string>();
  for (const w of d.loadPage(0).getWidgets()) {
    vals.set(w.getName(), w.getValue());
    checks.set(w.getName(), String(w.getFieldType?.() ?? ""));
  }
  d.destroy();
  say(
    vals.get("name") === "Ada Lovelace",
    `mupdf reads name = ${JSON.stringify(vals.get("name"))}`,
  );
  say(vals.get("ssn") === "123456789", `mupdf reads ssn = ${JSON.stringify(vals.get("ssn"))}`);
  say(vals.get("state") === "New York", `mupdf reads state = ${JSON.stringify(vals.get("state"))}`);
  say(vals.get("agree") === "Yes", `mupdf reads agree = ${JSON.stringify(vals.get("agree"))}`);
  say(
    vals.get("contact") === "Phone",
    `mupdf reads radio = ${JSON.stringify(vals.get("contact"))}`,
  );
}

// ------------------------------------------------------------------------------- 3. render check
console.log("\nrender (mupdf rasterises our appearances)");
{
  const ink = (b: Uint8Array): number => {
    const d = mupdf.PDFDocument.openDocument(b, "application/pdf") as InstanceType<
      typeof mupdf.PDFDocument
    >;
    const pix = d
      .loadPage(0)
      .toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceRGB, false, true);
    const px = pix.getPixels();
    let n = 0;
    for (let i = 0; i < px.length; i += 3)
      if (px[i]! < 250 || px[i + 1]! < 250 || px[i + 2]! < 250) n++;
    d.destroy();
    return n;
  };
  const before = ink(synthBytes);
  const after = ink(filledBytes);
  say(after > before, `filled page has more ink (${before} → ${after})`);
}

// ------------------------------------------------------------------------------------ 4. flatten
console.log("\nflatten");
{
  const f3 = Form.open(filledBytes);
  const fr = f3.flatten({ allowRestricted: true });
  const flatOut = f3.save().bytes;
  say(
    fr.baked >= 6,
    `baked ${fr.baked} widgets (dropped ${fr.dropped}, skipped ${fr.skipped.length})`,
  );

  const raw = await RawDoc.open(flatOut);
  const remaining = raw.page(0).widgets().length;
  const formType = raw.formType();
  raw.destroy();
  say(remaining === 0, `pdfium sees ${remaining} widgets after flatten`);
  say(formType === 0, `pdfium form type ${formType} (0 = none)`);

  const inkOf = (b: Uint8Array): number => {
    const d = mupdf.PDFDocument.openDocument(b, "application/pdf") as InstanceType<
      typeof mupdf.PDFDocument
    >;
    const pix = d
      .loadPage(0)
      .toPixmap(mupdf.Matrix.scale(2, 2), mupdf.ColorSpace.DeviceRGB, false, true);
    const px = pix.getPixels();
    let n = 0;
    for (let i = 0; i < px.length; i += 3)
      if (px[i]! < 250 || px[i + 1]! < 250 || px[i + 2]! < 250) n++;
    d.destroy();
    return n;
  };
  const inkFilled = inkOf(filledBytes);
  const inkFlat = inkOf(flatOut);
  const ratio = inkFilled > 0 ? inkFlat / inkFilled : 0;
  // The values must still be visible after the form is gone — that is the whole point.
  say(
    ratio > 0.9 && ratio < 1.1,
    `ink preserved through flatten (${inkFilled} → ${inkFlat}, ${ratio.toFixed(3)}x)`,
  );
}

// --------------------------------------------------- 5. flatten every real form in the corpus
console.log("\nflatten across the corpus");
{
  let ok = 0,
    bad = 0;
  for (const path of corpus()) {
    const bytes = new Uint8Array(readFileSync(path));
    try {
      const f = Form.open(bytes);
      if (f.doc.encrypted && !f.doc.cryptHandler) continue;
      const before = countWidgets(f.doc);
      if (before === 0) continue;
      const fr = f.flatten({ allowRestricted: true });
      const out = f.save().bytes;
      const raw = await RawDoc.open(out);
      let after = 0;
      for (let p = 0; p < raw.nPages; p++) after += raw.page(p).widgets().length;
      raw.destroy();
      // The gate is that the form is GONE. An empty form has nothing to bake — every IRS form in
      // the corpus ships without /AP — so `baked > 0` would be the wrong assertion.
      if (after === 0) ok++;
      else {
        bad++;
        console.log(
          `    ${path.slice(ROOT.length + 6)}: ${before} annots → ${after} widgets remain (baked ${fr.baked}, dropped ${fr.dropped})`,
        );
      }
    } catch (e) {
      bad++;
      console.log(`    ${path.slice(ROOT.length + 6)}: ${(e as Error).message}`);
    }
  }
  say(bad === 0, `${ok} forms flattened clean, ${bad} problems`);
}

function countWidgets(doc: PdfDocument): number {
  let n = 0;
  for (const p of doc.pages()) {
    const a = doc.array(p.get(N.Annots));
    if (a) n += a.length;
  }
  return n;
}

console.log(`\n${failures === 0 ? "all writer checks passed" : `${failures} FAILURES`}`);
process.exit(failures > 0 ? 1 : 0);
