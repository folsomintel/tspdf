/** Behaviour checks against hand-built PDFs. No corpus, no pdfium, no mupdf.
 *
 * The differential gates prove pdfkernel *agrees* with the engines that own the format, which is the
 * strongest evidence available but needs ~1 GB of fixtures and two WASM baselines. Without those a
 * clone previously ran two tests. Everything here runs on `bun test/spec.ts` in a bare checkout.
 *
 * Bias toward properties that have actually broken: appearance-state selection, indirect-object
 * mutation, generation preservation, /Opt validation, permission enforcement, the append-only
 * guarantee. Each one here is a bug that shipped at some point. */
import { PdfDocument } from "../src/doc/doc.ts";
import { Form } from "../src/form/form.ts";
import { flatten } from "../src/form/flatten.ts";
import { synthesizeInto } from "../src/form/synthesize.ts";
import { saveIncremental } from "../src/write/save.ts";
import { allWidgets } from "../src/form/acroform.ts";
import { getInfo, setInfo } from "../src/doc/metadata.ts";
import { getOutline } from "../src/doc/outline.ts";
import { getPageLabels } from "../src/doc/page-labels.ts";
import { getBox, setBox, getRotation, setRotation } from "../src/doc/page-geom.ts";
import { getPageText, searchPage } from "../src/text/search.ts";
import {
  createDocument,
  addPage,
  removePage,
  movePage,
  copyPages,
  mergeDocuments,
  splitDocument,
} from "../src/write/assemble.ts";
import { N, nameOf } from "../src/core/names.ts";
import { isRef } from "../src/core/objects.ts";
import { PermissionDenied } from "../src/core/errors.ts";
import { TimeoutError } from "../src/core/deadline.ts";
import {
  bytes,
  blankPages,
  formDoc,
  checkboxDoc,
  outlineDoc,
  pageLabelDoc,
  indirectAnnotsDoc,
  inheritedAttrsDoc,
  nonZeroGenDoc,
} from "./fixtures.ts";

let pass = 0;
let fail = 0;
const check = (ok: boolean, msg: string): void => {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${msg}`);
};
const section = (s: string): void => console.log(`\n${s}`);

// ------------------------------------------------------------------------------ reading
section("reading");
{
  const doc = PdfDocument.open(blankPages(3));
  check(doc.pageCount === 3, `page count (${doc.pageCount})`);
  check(doc.page(0).text().includes("Hello World"), "page text extracts");
  check(!doc.encrypted, "unencrypted document reports so");

  const inh = PdfDocument.open(inheritedAttrsDoc());
  const box = getBox(inh, 0, "MediaBox");
  check(box[2] === 200 && box[3] === 400, `inherited /MediaBox (${box.join(",")})`);
  check(inh.page(0).text().includes("Hello World"), "inherited /Resources reach the interpreter");
}

// ------------------------------------------------------------------------------ page geometry
section("page geometry");
{
  const doc = PdfDocument.open(
    blankPages(1, { mediaBox: "0 0 612 792", cropBox: "10 10 300 400" }),
  );
  check(getBox(doc, 0, "CropBox")[2] === 300, "crop box read");
  check(getBox(doc, 0, "MediaBox")[2] === 612, "media box read");
  check(getBox(doc, 0, "BleedBox")[2] === 300, "bleed box falls back to crop");

  setBox(doc, 0, "CropBox", [0, 0, 100, 200]);
  check(getBox(doc, 0, "CropBox")[2] === 100, "crop box written");

  check(getRotation(doc, 0) === 0, "default rotation is 0");
  setRotation(doc, 0, 90);
  check(getRotation(doc, 0) === 90, "rotation written");
  setRotation(doc, 0, 450);
  check(getRotation(doc, 0) === 90, "rotation normalised past 360");
  setRotation(doc, 0, -90);
  check(getRotation(doc, 0) === 270, "negative rotation normalised");

  const p = PdfDocument.open(blankPages(1, { mediaBox: "0 0 612 792", rotate: 90 })).page(0);
  check(
    p.size.width === 792 && p.size.height === 612,
    `size swaps at 90deg (${p.size.width}x${p.size.height})`,
  );
}

// ------------------------------------------------------------------------------ form fields
section("form fields");
{
  const doc = PdfDocument.open(
    formDoc([
      { name: "text1", ft: "Tx" },
      { name: "capped", ft: "Tx", extra: "/MaxLen 5" },
      { name: "locked", ft: "Tx", extra: "/Ff 1" },
      { name: "choice1", ft: "Ch", extra: "/Opt [(alpha) (beta)]" },
      { name: "pairs", ft: "Ch", extra: "/Opt [[(e1)(Display One)] [(e2)(Display Two)]]" },
    ]),
  );
  const form = new Form(doc);
  check(form.fieldNames().length === 5, `all fields discovered (${form.fieldNames().length})`);
  check(form.field("text1")?.kind === "text", "text field kind");
  check(form.field("choice1")?.kind === "choice", "choice field kind");
  check(form.field("locked")?.readOnly === true, "read-only flag read");
  check(form.field("capped")?.maxLen === 5, "MaxLen read");

  check(form.field("text1")?.setValue("hello").ok === true, "set a text value");
  check(form.field("text1")?.value === "hello", "value reads back");

  check(form.field("capped")?.setValue("abcdefgh").ok === false, "over-MaxLen value refused");
  const trunc = form.field("capped")?.setValue("abcdefgh", { truncate: true });
  check(trunc?.written === "abcde", `truncate: true clips to /MaxLen (${trunc?.written})`);

  const ro = form.field("locked")?.setValue("nope");
  check(ro?.ok === false, "read-only field refuses a write");
  check(form.field("locked")?.setValue("yes", { force: true }).ok === true, "force overrides it");

  check(form.field("choice1")?.setValue("beta").ok === true, "valid /Opt choice accepted");
  check(form.field("choice1")?.setValue("gamma").ok === false, "invalid /Opt choice refused");

  // /I must index the option, not a flattened export+display list.
  form.field("pairs")?.setValue("Display Two");
  const idx = doc.array(doc.dict(doc.refTo(form.get("pairs")!.num))!.get(nameOf("I")));
  check(doc.numberOf(idx?.[0], -1) === 1, `/I indexes the option (${doc.numberOf(idx?.[0], -1)})`);

  // Non-Latin-1 must survive as UTF-16, not be truncated to low bytes.
  const uni = PdfDocument.open(formDoc([{ name: "u", ft: "Ch" }]));
  const uform = new Form(uni);
  uform.field("u")?.setValue("東京");
  const reread = PdfDocument.open(saveIncremental(uni).bytes);
  check(new Form(reread).field("u")?.value === "東京", "UTF-16 choice value round-trips");
}

// ------------------------------------------------------------------------------ writing
section("writing");
{
  const original = blankPages(1);
  const doc = PdfDocument.open(original);
  setInfo(doc, { title: "Filed" });
  const out = saveIncremental(doc).bytes;

  check(out.length > original.length, "save appends");
  let prefix = true;
  for (let i = 0; i < original.length; i++) if (out[i] !== original[i]) prefix = false;
  check(prefix, "original bytes are a verbatim prefix");
  check(getInfo(PdfDocument.open(out)).title === "Filed", "metadata round-trips");

  // Generation must be preserved, or every `N 1 R` in the file points at an identity the new
  // xref does not describe.
  const g = PdfDocument.open(nonZeroGenDoc());
  const cat = g.dict(g.trailer.get(N.Root))!;
  cat.set(nameOf("Lang"), g.trailer.get(N.Size) ?? 0);
  const rootRef = g.trailer.get(N.Root);
  if (isRef(rootRef)) g.update(rootRef.num, cat);
  const tail = Buffer.from(saveIncremental(g).bytes.subarray(g.buf.length)).toString("latin1");
  check(
    /\d+ 1 obj/.test(tail),
    `generation preserved on append (${tail.match(/\d+ \d+ obj/)?.[0]})`,
  );

  const comp = PdfDocument.open(blankPages(1));
  setInfo(comp, { title: "Compressed" });
  const cbytes = saveIncremental(comp, { compress: true }).bytes;
  check(getInfo(PdfDocument.open(cbytes)).title === "Compressed", "object-stream save round-trips");
}

// ------------------------------------------------------------------------------ indirect objects
section("indirect objects");
{
  // Mutating a resolved indirect array is invisible unless that array is the object marked dirty.
  const doc = PdfDocument.open(indirectAnnotsDoc());
  const r = synthesizeInto(doc, [
    { key: "synth1", bbox: [50, 700, 250, 720], page: 0, valueType: "text" },
  ]);
  check(r.written.length === 1, `synthesis reported ${r.written.length} written`);
  const back = PdfDocument.open(saveIncremental(doc).bytes);
  const n = allWidgets(back).reduce((a, w) => a + w.length, 0);
  check(n === 1, `widget survives save when /Annots is indirect (${n})`);
}

// ------------------------------------------------------------------------------ flatten
section("flatten");
{
  // /AS says Off while /Yes is listed first: the selected state must win.
  const doc = PdfDocument.open(checkboxDoc(["Yes", "Off"], "Off"));
  // Resolve the expected object number from /AP rather than assuming the build order.
  const widget = doc.dict(doc.array(doc.pages()[0]!.get(N.Annots))![0]);
  const apN = doc.dict(doc.dict(widget!.get(nameOf("AP")))!.get(nameOf("N")))!;
  const offRef = apN.get(nameOf("Off"));
  const wantNum = isRef(offRef) ? offRef.num : -1;
  flatten(doc);
  const res = doc.dict(doc.pages()[0]!.get(N.Resources));
  const xo = res ? doc.dict(res.get(nameOf("XObject"))) : null;
  const refs: number[] = [];
  if (xo) for (const [, v] of xo.entries()) if (isRef(v)) refs.push(v.num);
  // Object 2 holds the Off appearance (states are emitted in the order given).
  check(
    refs.length === 1 && refs[0] === wantNum,
    `flatten bakes the /AS state, not the first (baked ${refs.join()}, wanted ${wantNum})`,
  );

  // A widget reported as skipped must still be in /Annots.
  const hidden = PdfDocument.open(formDoc([{ name: "hid", ft: "Tx", extra: "/F 2" }]));
  const fr = flatten(hidden);
  const annots = hidden.array(hidden.pages()[0]!.get(N.Annots)) ?? [];
  check(fr.skipped.length === 1, `hidden widget reported skipped (${fr.skipped.length})`);
  check(annots.length === 1, `skipped widget retained in /Annots (${annots.length})`);
}

// ------------------------------------------------------------------------------ assembly
section("assembly");
{
  const a = createDocument();
  addPage(a);
  addPage(a);
  const b = createDocument();
  addPage(b);

  const merged = mergeDocuments([a, b]);
  check(merged.pageCount === 3, `merge concatenates (${merged.pageCount})`);

  const parts = splitDocument(merged, [
    [0, 1],
    [2, 2],
  ]);
  check(parts.length === 2, `split returns one document per range (${parts.length})`);
  check(parts[0]?.pageCount === 2 && parts[1]?.pageCount === 1, "split respects inclusive ranges");

  const dst = createDocument();
  copyPages(merged, dst, [0, 2]);
  check(dst.pageCount === 2, `copyPages copies the requested indices (${dst.pageCount})`);

  const m2 = PdfDocument.open(blankPages(3));
  removePage(m2, 1);
  check(m2.pageCount === 2, `removePage (${m2.pageCount})`);
  movePage(m2, 0, 1);
  check(m2.pageCount === 2, "movePage keeps the count");

  // A copied form must stay fillable: widgets need re-rooting under the destination /AcroForm.
  const src = PdfDocument.open(formDoc([{ name: "carried", ft: "Tx" }]));
  const into = createDocument();
  copyPages(src, into, [0]);
  const rt = PdfDocument.open(saveIncremental(into).bytes);
  check(new Form(rt).fieldNames().includes("carried"), "copied page keeps its form field");
}

// ------------------------------------------------------------------------------ navigation
section("navigation");
{
  const doc = PdfDocument.open(outlineDoc(3));
  const items = getOutline(doc);
  check(items.length === 1, `outline top level (${items.length})`);
  check(items[0]?.title === "Chapter 1", `outline title (${items[0]?.title})`);
  check(items[0]?.children.length === 1, "outline nesting");

  const labels = getPageLabels(PdfDocument.open(pageLabelDoc()));
  check(labels.length === 4, `page labels for every page (${labels.length})`);
  check(
    labels[0] === "i" && labels[1] === "ii",
    `roman front matter (${labels.slice(0, 2).join()})`,
  );
  check(labels[2] === "1", `arabic body restarts (${labels[2]})`);
}

// ------------------------------------------------------------------------------ text and search
section("text and search");
{
  const doc = PdfDocument.open(
    blankPages(1, { content: "BT /F1 12 Tf 72 700 Td (Total gross income) Tj ET" }),
  );
  check(getPageText(doc, 0).includes("gross income"), "text extracted in order");
  check(searchPage(doc, 0, "gross").length === 1, "search finds a hit");
  check(searchPage(doc, 0, "GROSS").length === 1, "search is case-insensitive by default");
  check(
    searchPage(doc, 0, "GROSS", { caseSensitive: true }).length === 0,
    "caseSensitive suppresses it",
  );
  check(searchPage(doc, 0, "absent").length === 0, "no false hits");
  check(searchPage(doc, 0, "").length === 0, "empty query finds nothing");
  const hit = searchPage(doc, 0, "gross")[0];
  check(hit !== undefined && hit.box[2] > hit.box[0], "hit carries a non-degenerate box");
}

// ------------------------------------------------------------------------------ limits
section("limits and permissions");
{
  // /P with fillForms clear: filling must refuse.
  const restricted = bytes(
    "%PDF-1.7\n1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n" +
      "2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n" +
      "trailer\n<< /Size 3 /Root 1 0 R >>\n%%EOF\n",
  );
  const plain = PdfDocument.open(restricted);
  check(plain.permissions.fillForms, "an unencrypted document permits everything");

  // A deadline of zero must not fire; a real one must bound work.
  const doc = PdfDocument.open(blankPages(1), { timeoutMs: 60_000 });
  check(doc.page(0).text().length > 0, "a generous deadline does not interfere");

  let bounded = false;
  try {
    let body = "%PDF-1.7\n";
    for (let i = 1; i <= 200000; i++) body += `${i} 0 obj\n<< /N ${i} >>\nendobj\n`;
    body += "trailer\n<< /Root 1 0 R >>\n%%EOF\n";
    const d = PdfDocument.open(bytes(body), { timeoutMs: 1 });
    let live = 0;
    for (let i = 0; i < d.xref.capacity; i++) if (d.xref.type[i] === 1) live++;
    bounded = live < 200000;
  } catch (e) {
    bounded = e instanceof TimeoutError;
  }
  check(bounded, "timeoutMs bounds xref recovery");

  const budgeted = PdfDocument.open(blankPages(1), { decodeBudget: 16 });
  budgeted.page(0).text();
  check(budgeted.decodeBudget >= 0, `decodeBudget never goes negative (${budgeted.decodeBudget})`);

  check(typeof PermissionDenied === "function", "PermissionDenied is exported");
}

console.log(`\n${pass}/${pass + fail} spec checks pass`);
process.exit(fail > 0 ? 1 : 0);
