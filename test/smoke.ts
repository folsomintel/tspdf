/** Does it open real files at all? Walks every PDF in ../data and reports structure. No oracle
 * here — this only catches hard failures (throws, zero pages, needless reconstruction). */
import { readFileSync } from "node:fs";
import { PdfDocument } from "../src/doc/doc.ts";
import { allWidgets } from "../src/form/acroform.ts";
import { corpus, ROOT } from "./corpus.ts";

let ok = 0,
  failed = 0,
  recon = 0;
const rows: string[] = [];

for (const path of corpus()) {
  const rel = path.slice(ROOT.length + 1);
  try {
    const bytes = new Uint8Array(readFileSync(path));
    const t0 = performance.now();
    const doc = PdfDocument.open(bytes);
    const pages = doc.pageCount;
    const w = allWidgets(doc).reduce((n, ws) => n + ws.length, 0);
    const ms = performance.now() - t0;
    if (doc.reconstructed) recon++;
    if (pages === 0) throw new Error("0 pages");
    ok++;
    rows.push(
      `  ok   ${rel.padEnd(52)} ${String(pages).padStart(3)}p ${String(w).padStart(4)}w  ` +
        `${ms.toFixed(1).padStart(6)}ms  parsed=${doc.stats.objectsParsed}` +
        `${doc.reconstructed ? "  [RECONSTRUCTED]" : ""}`,
    );
  } catch (e) {
    failed++;
    rows.push(`  FAIL ${rel.padEnd(52)} ${(e as Error).message}`);
  }
}

console.log(rows.join("\n"));
console.log(`\n${ok} ok, ${failed} failed, ${recon} needed reconstruction`);
// Fail closed on an empty corpus: "0 ok, 0 failed" is not a pass, it is a missing fixture set.
if (ok + failed === 0) {
  console.log("FAIL: no PDFs found under ../data");
  process.exit(1);
}
process.exit(failed > 0 ? 1 : 0);
