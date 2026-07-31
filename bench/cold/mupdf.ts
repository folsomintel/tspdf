import { readFileSync } from "node:fs";
import * as mupdf from "mupdf";
const bytes = new Uint8Array(readFileSync(process.argv[2]!));
const d = mupdf.PDFDocument.openDocument(bytes, "application/pdf") as InstanceType<
  typeof mupdf.PDFDocument
>;
let n = 0;
for (let p = 0; p < d.countPages(); p++)
  n += d
    .loadPage(p)
    .getWidgets()
    .map((w) => w.getName()).length;
console.log(JSON.stringify({ ms: performance.now(), widgets: n }));
d.destroy();
