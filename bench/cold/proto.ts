/** Time-to-first-result in a fresh process: pure TS. performance.now() is relative to process
 * start, so this covers module load + parse + full widget walk. */
import { readFileSync } from "node:fs";
import { PdfDocument } from "../../src/doc/doc.ts";
import { allWidgets } from "../../src/form/acroform.ts";
const bytes = new Uint8Array(readFileSync(process.argv[2]!));
const n = allWidgets(PdfDocument.open(bytes)).reduce((a, w) => a + w.length, 0);
console.log(JSON.stringify({ ms: performance.now(), widgets: n }));
