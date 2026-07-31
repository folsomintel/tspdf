/** Does the generated /AP actually render?
 *
 * Rendered with mupdf, not pdfium: FPDF_RenderPageBitmap does not draw widget annotations without
 * an FPDF_FFLDraw pass (canopy-ts/test/unit/fill.test.ts:4). mupdf draws appearance streams
 * directly, so it is both the right renderer here and an independent check — it is rasterising
 * content this prototype wrote, using its own parser.
 *
 * Four variants per file, all rendered identically and compared to the untouched original:
 *   AP     proto fill with appearance generation
 *   noAP   proto fill with /NeedAppearances only
 *   mupdf  canopy's existing fill(), as the reference for "how much ink should appear"
 */
import { readFileSync } from "node:fs";
import * as mupdf from "mupdf";
import { fill } from "../../canopy-ts/src/fill/fill.ts";
import { Form } from "../src/form/form.ts";
import { widgets } from "../src/form/acroform.ts";
import { corpus, ROOT } from "./corpus.ts";
import { N } from "../src/core/names.ts";

const SCALE = 2;
const MAX_FIELDS = 12;

function renderInk(
  bytes: Uint8Array,
  page: number,
): { ink: number; px: Uint8Array; w: number; h: number } {
  const d = mupdf.PDFDocument.openDocument(bytes, "application/pdf") as InstanceType<
    typeof mupdf.PDFDocument
  >;
  try {
    const p = d.loadPage(page);
    const pix = p.toPixmap(
      mupdf.Matrix.scale(SCALE, SCALE),
      mupdf.ColorSpace.DeviceRGB,
      false,
      true,
    );
    const px = pix.getPixels();
    const w = pix.getWidth(),
      h = pix.getHeight();
    let ink = 0;
    for (let i = 0; i < px.length; i += 3)
      if (px[i]! < 250 || px[i + 1]! < 250 || px[i + 2]! < 250) ink++;
    return { ink, px: new Uint8Array(px), w, h };
  } finally {
    d.destroy();
  }
}

/** Changed pixels, restricted to a mask.
 *
 * The mask matters. Setting /NeedAppearances makes mupdf regenerate appearances for *every* widget
 * on the page, not just the ones we filled — on EmptySample_JPMKYC1 that repaints 7422 pixels
 * outside any targeted field, which swamped the comparison and made our (correct) output look 56%
 * short. Counting only inside the boxes we actually filled compares like with like. */
function diffPixels(a: Uint8Array, b: Uint8Array, mask: Uint8Array): number {
  if (a.length !== b.length) return -1;
  let n = 0;
  for (let p = 0, i = 0; i < a.length; i += 3, p++) {
    if (!mask[p]) continue;
    if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2]) n++;
  }
  return n;
}

/** Pixel mask covering the targeted widget rects, with a small margin for antialiasing. */
function rectMask(
  rects: Array<[number, number, number, number]>,
  w: number,
  h: number,
): Uint8Array {
  const m = new Uint8Array(w * h);
  const pageH = h / SCALE;
  for (const r of rects) {
    const x0 = Math.max(0, Math.floor((r[0] - 1) * SCALE));
    const x1 = Math.min(w - 1, Math.ceil((r[2] + 1) * SCALE));
    const y0 = Math.max(0, Math.floor((pageH - r[3] - 1) * SCALE));
    const y1 = Math.min(h - 1, Math.ceil((pageH - r[1] + 1) * SCALE));
    for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) m[y * w + x] = 1;
  }
  return m;
}

console.log(
  `${"file".padEnd(38)} ${"ap/ref".padStart(5)} ${"base ink".padStart(9)} ` +
    `${"AP Δ".padStart(8)} ${"noAP Δ".padStart(8)} ${"mupdf Δ".padStart(8)}  AP/mu  verdict`,
);

let checked = 0,
  good = 0;
for (const path of corpus()) {
  const rel = path.slice(ROOT.length + 6);
  const bytes = new Uint8Array(readFileSync(path));

  let form: Form;
  try {
    form = Form.open(bytes);
  } catch {
    continue;
  }

  // Only page-0 fields: we render page 0, so a field on page 3 contributes no ink and would look
  // like a failure. (The IRS 1099 forms put their first fillable copy on a later page.)
  const onPage0 = new Set(widgets(form.doc, 0).map((w) => w.fieldName));
  const targets: string[] = [];
  const targetRects: Array<[number, number, number, number]> = [];
  for (const name of form.fieldNames()) {
    if (targets.length >= MAX_FIELDS) break;
    if (!onPage0.has(name)) continue;
    const e = form.get(name);
    if (e?.fieldType !== "/Tx" || e.widgets.length === 0) continue;
    const r = form.doc.rect(e.widgets[0]!.dict.get(N.Rect));
    if (!r || r[2] - r[0] < 40 || r[3] - r[1] < 6) continue;
    targets.push(name);
    targetRects.push(r);
  }
  if (targets.length < 3) continue;

  const values = new Map<string, string>();
  for (const [i, n] of targets.entries()) values.set(n, `Sample${i}`);

  let apBytes: Uint8Array, noApBytes: Uint8Array, mupdfBytes: Uint8Array;
  try {
    const a = Form.open(bytes);
    // force: this gate exercises appearance generation on every text field, including read-only
    // ones, which mupdf also fills. Without it the two sides set different field counts and the
    // ink comparison means nothing.
    for (const [n, v] of values) a.setText(n, v, { allowRestricted: true, force: true });
    apBytes = a.save().bytes;

    const b = Form.open(bytes);
    for (const [n, v] of values)
      b.setText(n, v, { appearance: false, allowRestricted: true, force: true });
    b.setNeedAppearances();
    noApBytes = b.save().bytes;

    mupdfBytes = fill(bytes, Object.fromEntries(values)).bytes;
  } catch (e) {
    console.log(`  ${rel}: fill failed — ${(e as Error).message}`);
    continue;
  }

  // How many values did each side actually manage to set? Comparing total ink is meaningless when
  // the two fillers set different numbers of fields — and they do: mupdf's setTextValue silently
  // fails on many XFA forms, landing anywhere from 0/12 to 5/12 while the prototype sets all.
  const countSet = (b: Uint8Array): number => {
    const d = mupdf.PDFDocument.openDocument(b, "application/pdf") as InstanceType<
      typeof mupdf.PDFDocument
    >;
    try {
      let got = 0;
      for (let p = 0; p < d.countPages(); p++) {
        for (const w of d.loadPage(p).getWidgets()) {
          const want = values.get(w.getName());
          if (want !== undefined && w.getValue() === want) got++;
        }
      }
      return got;
    } finally {
      d.destroy();
    }
  };
  const setAp = countSet(apBytes);
  const setRef = countSet(mupdfBytes);

  try {
    const base = renderInk(bytes, 0);
    const ap = renderInk(apBytes, 0);
    const noAp = renderInk(noApBytes, 0);
    const ref = renderInk(mupdfBytes, 0);

    const mask = rectMask(targetRects, base.w, base.h);
    const dAp = diffPixels(base.px, ap.px, mask);
    const dNo = diffPixels(base.px, noAp.px, mask);
    const dRef = diffPixels(base.px, ref.px, mask);

    // The right reference is `noAP`: identical /V values, appearances generated by mupdf itself
    // via /NeedAppearances. Comparing dAp against that is a true like-for-like — our appearance
    // stream vs mupdf's, for the same text in the same boxes.
    //
    // The `mupdf fill` column stays for information but is a poor reference: it sets a different
    // number of fields (0/12 to 5/12 on the XFA forms, where setTextValue silently does not take),
    // so its ink is not comparable.
    const ratio = dNo > 0 ? dAp / dNo : 0;
    const ok = dNo > 0 ? dAp > 0 && ratio > 0.75 && ratio < 1.4 : dAp > 0;
    checked++;
    if (ok) good++;

    console.log(
      `${rel.padEnd(38)} ${String(setAp).padStart(2)}/${String(setRef).padStart(2)} ` +
        `${String(base.ink).padStart(9)} ${String(dAp).padStart(8)} ${String(dNo).padStart(8)} ` +
        `${String(dRef).padStart(8)}  ${(dNo > 0 ? ratio.toFixed(2) : "  -  ").padStart(5)}  ` +
        `${ok ? "ok" : "CHECK"}`,
    );
  } catch (e) {
    console.log(`  ${rel}: render failed — ${(e as Error).message}`);
  }
}

console.log(`\n${good}/${checked} files within the expected ink band vs mupdf`);
// Fail closed. This printed its tally and exited 0 regardless, and gates.spec.ts only grepped for
// the phrase — so "0/43" would have passed the gate exactly like "43/43".
if (checked === 0) {
  console.log("FAIL: no files were checked — the corpus is missing");
  process.exitCode = 1;
} else if (good !== checked) {
  console.log(`FAIL: ${checked - good} file(s) outside the expected ink band`);
  process.exitCode = 1;
}
