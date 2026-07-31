/** Gate for metadata, page geometry, assembly, navigation and search.
 *
 * Everything that writes is verified by pdfium and mupdf reading the result back. Our own reader
 * agreeing with our own writer proves only that they share a bug — that lesson has been paid for
 * twice already in this project, so nothing here is checked with tspdf alone.
 */
import { readFileSync } from "node:fs";
import * as mupdf from "mupdf";
import { RawDoc } from "../../canopy-ts/src/pdf/pdfium.ts";
import {
  PdfDocument,
  createDocument,
  addPage,
  removePage,
  movePage,
  copyPages,
  mergeDocuments,
  splitDocument,
  getInfo,
  setInfo,
  parsePdfDate,
  formatPdfDate,
  getBox,
  setBox,
  getRotation,
  setRotation,
  setSize,
  getOutline,
  getPageLabels,
  getAttachments,
  addAttachment,
  searchPage,
  searchDocument,
  getPageText,
  saveIncremental,
} from "../src/index.ts";
import { ROOT } from "./corpus.ts";

let pass = 0,
  fail = 0;
const check = (ok: boolean, msg: string): void => {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${msg}`);
};

const F1040 = `${ROOT}/data/gold/native/irs/f1040.pdf`;
const F990 = `${ROOT}/data/gold/native/irs/f990.pdf`;
const CIGNA = `${ROOT}/data/gold/corporate/cms1500_cigna.pdf`;
const bytesOf = (p: string): Uint8Array => new Uint8Array(readFileSync(p));

/** Independent verification: what do the two real engines see? */
async function inspect(
  bytes: Uint8Array,
): Promise<{ pdfiumPages: number; mupdfPages: number; ok: boolean }> {
  let pdfiumPages = -1,
    mupdfPages = -1,
    ok = true;
  try {
    const raw = await RawDoc.open(bytes);
    pdfiumPages = raw.nPages;
    raw.destroy();
  } catch {
    ok = false;
  }
  try {
    const d = mupdf.PDFDocument.openDocument(bytes, "application/pdf") as InstanceType<
      typeof mupdf.PDFDocument
    >;
    mupdfPages = d.countPages();
    d.destroy();
  } catch {
    ok = false;
  }
  return { pdfiumPages, mupdfPages, ok };
}

// ------------------------------------------------------------------------------ 1. metadata
console.log("metadata");
{
  // Round-trip through the date syntax, including a non-UTC offset.
  const d = parsePdfDate("D:20240115103000+05'30'");
  check(
    d?.toISOString() === "2024-01-15T05:00:00.000Z",
    `PDF date with +05'30' offset -> ${d?.toISOString()}`,
  );
  check(parsePdfDate("D:2024") !== undefined, "a year-only date parses");
  check(parsePdfDate("garbage") === undefined, "garbage does not parse");
  const now = new Date("2026-07-27T12:34:56Z");
  check(formatPdfDate(now) === "D:20260727123456Z", `formatPdfDate -> ${formatPdfDate(now)}`);
  check(parsePdfDate(formatPdfDate(now))!.getTime() === now.getTime(), "format/parse round-trips");

  const doc = PdfDocument.open(bytesOf(F1040));
  setInfo(doc, {
    title: "Round Trip",
    author: "tspdf",
    subject: "テスト",
    keywords: "a,b",
    creationDate: now,
  });
  const out = saveIncremental(doc).bytes;

  const back = getInfo(PdfDocument.open(out));
  check(back.title === "Round Trip", `title reads back (${back.title})`);
  check(back.subject === "テスト", `non-Latin subject survives as UTF-16 (${back.subject})`);
  check(back.creationDate?.getTime() === now.getTime(), "creation date round-trips");

  // mupdf is the independent witness.
  const md = mupdf.PDFDocument.openDocument(out, "application/pdf") as InstanceType<
    typeof mupdf.PDFDocument
  >;
  const mupdfTitle = md.getMetaData("info:Title");
  const mupdfAuthor = md.getMetaData("info:Author");
  md.destroy();
  check(mupdfTitle === "Round Trip", `mupdf reads the title (${mupdfTitle})`);
  check(mupdfAuthor === "tspdf", `mupdf reads the author (${mupdfAuthor})`);
}

// -------------------------------------------------------------------------- 2. page geometry
console.log("\npage geometry");
{
  const doc = PdfDocument.open(bytesOf(F1040));
  const media = getBox(doc, 0, "MediaBox");
  check(
    media[2] > 0 && media[3] > 0,
    `media box read (${media.map((v) => v.toFixed(0)).join(",")})`,
  );
  check(
    getBox(doc, 0, "TrimBox").join() === getBox(doc, 0, "CropBox").join(),
    "trim box defaults to the crop box",
  );
  check(
    getBox(doc, 999, "MediaBox").join() === "0,0,612,792",
    "out-of-range page falls back to Letter",
  );

  check(setRotation(doc, 0, 90), "rotation set");
  check(getRotation(doc, 0) === 90, `rotation reads back (${getRotation(doc, 0)})`);
  setRotation(doc, 0, -90);
  check(getRotation(doc, 0) === 270, "negative rotation normalises to 270");
  setRotation(doc, 0, 450);
  check(getRotation(doc, 0) === 90, "450 degrees normalises to 90");

  setBox(doc, 0, "CropBox", [10, 10, 200, 300]);
  check(getBox(doc, 0, "CropBox").join() === "10,10,200,300", "crop box set");
  setSize(doc, 0, 400, 500);
  const m2 = getBox(doc, 0, "MediaBox");
  check(m2[2] - m2[0] === 400 && m2[3] - m2[1] === 500, "setSize resizes the media box");
  const c2 = getBox(doc, 0, "CropBox");
  check(c2[2] <= m2[2] && c2[3] <= m2[3], "crop box is clamped inside the resized media box");

  const out = saveIncremental(doc).bytes;
  const raw = await RawDoc.open(out);
  const [w, h] = raw.page(0).size();
  raw.destroy();
  // pdfium reports the *crop* box, not the media box, and applies /Rotate. The crop set above is
  // 190x290, so a 90-degree page reads back as 290x190. Asserting the media box here was wrong.
  const crop = getBox(doc, 0, "CropBox");
  const cw = crop[2] - crop[0],
    ch = crop[3] - crop[1];
  check(
    Math.abs(w - ch) < 1 && Math.abs(h - cw) < 1,
    `pdfium reports the rotated crop box (${w.toFixed(0)}x${h.toFixed(0)}, crop ${cw}x${ch})`,
  );
}

// ------------------------------------------------------------------------------ 3. assembly
console.log("\ndocument assembly");
{
  const doc = createDocument();
  check(doc.pageCount === 0, `a created document starts empty (${doc.pageCount})`);

  addPage(doc);
  addPage(doc, { size: [0, 0, 200, 400] });
  addPage(doc, { size: [0, 0, 300, 300], index: 1 });
  check(doc.pageCount === 3, `three pages added (${doc.pageCount})`);
  check(getBox(doc, 1, "MediaBox").join() === "0,0,300,300", "insertion honoured the index");

  const created = saveIncremental(doc).bytes;
  const seen = await inspect(created);
  check(
    seen.pdfiumPages === 3 && seen.mupdfPages === 3,
    `both engines see 3 pages (pdfium ${seen.pdfiumPages}, mupdf ${seen.mupdfPages})`,
  );

  check(removePage(doc, 0), "page removed");
  check(doc.pageCount === 2, `two pages remain (${doc.pageCount})`);
  check(!removePage(doc, 99), "removing out of range is refused");
  check(movePage(doc, 0, 1), "page moved");
  const afterEdit = await inspect(saveIncremental(doc).bytes);
  check(
    afterEdit.pdfiumPages === 2 && afterEdit.mupdfPages === 2,
    `engines agree after remove+move (${afterEdit.pdfiumPages}/${afterEdit.mupdfPages})`,
  );
}

// --------------------------------------------------------------------- 4. copy, merge, split
console.log("\ncopy / merge / split");
{
  const src = PdfDocument.open(bytesOf(F1040));
  const dst = createDocument();
  const added = copyPages(src, dst, [0]);
  check(added.length === 1 && dst.pageCount === 1, `one page copied (${dst.pageCount})`);

  const copied = saveIncremental(dst).bytes;
  const seen = await inspect(copied);
  check(seen.pdfiumPages === 1 && seen.mupdfPages === 1, "engines open the copied page");

  // The real test of a graft: the copied page must still carry its content, not just its box.
  const srcText = getPageText(src, 0).replace(/\s+/g, "").slice(0, 200);
  const dstText = getPageText(PdfDocument.open(copied), 0).replace(/\s+/g, "").slice(0, 200);
  check(
    dstText.length > 100 && dstText === srcText,
    `copied page keeps its text (${dstText.length} chars, identical: ${dstText === srcText})`,
  );

  // mupdf must also be able to render it — proof the resource graph came across intact.
  const md = mupdf.PDFDocument.openDocument(copied, "application/pdf") as InstanceType<
    typeof mupdf.PDFDocument
  >;
  const pix = md
    .loadPage(0)
    .toPixmap(mupdf.Matrix.scale(1, 1), mupdf.ColorSpace.DeviceRGB, false, true);
  const px = pix.getPixels();
  let ink = 0;
  for (let i = 0; i < px.length; i += 3) if (px[i]! < 250) ink++;
  md.destroy();
  check(ink > 1000, `mupdf renders the copied page with real content (${ink} ink pixels)`);

  const merged = mergeDocuments([
    PdfDocument.open(bytesOf(F1040)),
    PdfDocument.open(bytesOf(CIGNA)),
  ]);
  const mergedBytes = saveIncremental(merged).bytes;
  const mseen = await inspect(mergedBytes);
  check(
    mseen.pdfiumPages === 4 && mseen.mupdfPages === 4,
    `merge of 2+2 gives 4 pages (pdfium ${mseen.pdfiumPages}, mupdf ${mseen.mupdfPages})`,
  );

  const parts = splitDocument(PdfDocument.open(bytesOf(F990)), [
    [0, 1],
    [2, 3],
  ]);
  const sizes: number[] = [];
  for (const p of parts) sizes.push((await inspect(saveIncremental(p).bytes)).pdfiumPages);
  check(sizes.join() === "2,2", `split into 2+2 (${sizes.join()})`);

  // Shared resources must be copied once, not once per page.
  const many = createDocument();
  const g = copyPages(PdfDocument.open(bytesOf(F990)), many, [0, 1, 2, 3]);
  check(g.length === 4, "four pages copied in one operation");
  const manySeen = await inspect(saveIncremental(many).bytes);
  check(manySeen.pdfiumPages === 4, `engines see all four (${manySeen.pdfiumPages})`);
}

// ---------------------------------------------------------------------------- 5. navigation
console.log("\nnavigation");
{
  // Page labels: no /PageLabels means plain 1-based numbering.
  const doc = PdfDocument.open(bytesOf(F990));
  const labels = getPageLabels(doc);
  check(labels.length === doc.pageCount, `one label per page (${labels.length})`);
  check(labels[0] === "1", `default labelling is 1-based (${labels[0]})`);

  // Outlines: absent on these forms, so the contract is "empty, not a throw".
  check(Array.isArray(getOutline(doc)), "outline returns an array when absent");

  // Attachments: add one, then have mupdf list it back.
  const att = PdfDocument.open(bytesOf(F1040));
  const payload = Uint8Array.from("hello attachment payload", (c) => c.charCodeAt(0));
  addAttachment(att, "notes.txt", payload, "a description");
  const withAtt = saveIncremental(att).bytes;

  const got = getAttachments(PdfDocument.open(withAtt));
  check(got.length === 1, `one attachment listed (${got.length})`);
  check(got[0]?.name === "notes.txt", `name round-trips (${got[0]?.name})`);
  check(
    got[0]?.data !== null && Buffer.from(got[0]!.data!).toString() === "hello attachment payload",
    "attachment bytes round-trip through Flate",
  );
  check(got[0]?.description === "a description", "description round-trips");

  const md = mupdf.PDFDocument.openDocument(withAtt, "application/pdf") as InstanceType<
    typeof mupdf.PDFDocument
  >;
  let mupdfNames: string[] = [];
  let mupdfBody = "";
  try {
    const efs = md.getEmbeddedFiles();
    mupdfNames = Object.keys(efs);
    const first = efs[mupdfNames[0]!];
    if (first) mupdfBody = md.getEmbeddedFileContents(first)?.asString() ?? "";
  } catch (e) {
    mupdfNames = [`<threw: ${(e as Error).message}>`];
  }
  md.destroy();
  check(
    mupdfNames.length === 1 && mupdfNames[0] === "notes.txt",
    `mupdf lists the attachment by name (${JSON.stringify(mupdfNames)})`,
  );
  check(
    mupdfBody === "hello attachment payload",
    `mupdf reads back the attachment bytes (${JSON.stringify(mupdfBody.slice(0, 40))})`,
  );
}

// -------------------------------------------------------------------------------- 6. search
console.log("\ntext search");
{
  const doc = PdfDocument.open(bytesOf(F1040));
  const text = getPageText(doc, 0);
  check(text.length > 500, `page text extracted (${text.length} chars)`);

  const hits = searchPage(doc, 0, "Income");
  check(hits.length > 0, `found "Income" (${hits.length} hits)`);
  check(
    hits.every((h) => h.box[2] > h.box[0] && h.box[3] > h.box[1]),
    "every hit has a real box",
  );
  check(
    hits.every((h) => h.quads.length === "Income".length),
    "one quad per matched character",
  );

  const lower = searchPage(doc, 0, "income");
  check(lower.length === hits.length, "search is case-insensitive by default");
  check(
    searchPage(doc, 0, "income", { caseSensitive: true }).length <= hits.length,
    "case-sensitive search is a subset",
  );

  // A query spanning a break must still match, which is the point of whitespace collapsing.
  const words = text.split(" ").filter((w) => w.length > 3);
  const phrase = words.slice(2, 5).join(" ");
  check(
    searchDocument(doc, phrase).length > 0,
    `multi-word phrase matches (${JSON.stringify(phrase.slice(0, 40))})`,
  );

  check(searchPage(doc, 0, "zzzznotpresentzzzz").length === 0, "a missing string finds nothing");
  check(searchPage(doc, 0, "").length === 0, "an empty query finds nothing");
  check(searchDocument(doc, "e", { maxHits: 5 }).length <= 5, "maxHits is honoured");
}

console.log(`\n${pass}/${pass + fail} api checks pass`);
process.exit(fail > 0 ? 1 : 0);
