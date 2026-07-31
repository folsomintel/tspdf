import { readFileSync } from "node:fs";
import { RawDoc } from "../../../canopy-ts/src/pdf/pdfium.ts";
const bytes = new Uint8Array(readFileSync(process.argv[2]!));
const d = await RawDoc.open(bytes);
let n = 0;
for (let p = 0; p < d.nPages; p++) n += d.page(p).widgets().length;
console.log(JSON.stringify({ ms: performance.now(), widgets: n }));
d.destroy();
