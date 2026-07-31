/** Security gate: every hardening measure must actually fire.
 *
 * A limit nobody has seen trip is indistinguishable from a limit that does not work. Each case here
 * constructs input that should be refused and asserts the refusal, so the protections stay honest
 * as the code changes around them.
 */
import zlib from "node:zlib";
import { readFileSync } from "node:fs";
import { PdfDocument } from "../src/doc/doc.ts";
import { Form } from "../src/form/form.ts";
import { extractGlyphs } from "../src/text/content.ts";
import { PermissionDenied } from "../src/core/errors.ts";
import { TimeoutError, Deadline } from "../src/core/deadline.ts";
import { isStream, isString, type PdfString } from "../src/core/objects.ts";
import { N, nameOf } from "../src/core/names.ts";
import { ROOT } from "./corpus.ts";

let pass = 0,
  fail = 0;
const check = (ok: boolean, msg: string): void => {
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${msg}`);
};

const MB = 1048576;
const RESTRICTED = `${ROOT}/data/gold/native/uscis/i-765.pdf`; // print+fill, no modify, no copy
const OPEN_DOC = `${ROOT}/data/gold/native/irs/f1040.pdf`;

// ---------------------------------------------------------------- 1. decompression bombs
console.log("decompression bombs");
{
  const bomb = (mb: number): Uint8Array => {
    const z = zlib.deflateSync(Buffer.alloc(mb * MB, 0x20));
    return new Uint8Array(
      Buffer.concat([
        Buffer.from(`%PDF-1.7\n1 0 obj\n<< /Length ${z.length} /Filter /FlateDecode >>\nstream\n`),
        z,
        Buffer.from("\nendstream\nendobj\ntrailer\n<< /Root 1 0 R >>\n%%EOF\n"),
      ]),
    );
  };

  const big = bomb(600);
  const doc = PdfDocument.open(big);
  const s = doc.obj(1);
  const data = isStream(s) ? doc.streamData(s) : new Uint8Array(1);
  check(
    data.length === 0 && doc.budgetExhausted,
    `600MB bomb in a ${(big.length / 1024).toFixed(0)}KB file refused (budgetExhausted=${doc.budgetExhausted})`,
  );

  // a caller may tighten the budget; a stream over it must be refused even though it is small
  const small = bomb(8);
  const tight = PdfDocument.open(small, { decodeBudget: 1 * MB });
  const s2 = tight.obj(1);
  const d2 = isStream(s2) ? tight.streamData(s2) : new Uint8Array(1);
  check(d2.length === 0 && tight.budgetExhausted, "8MB stream refused under a 1MB budget");

  // and a legitimate document must still decode with the default budget
  const ok = PdfDocument.open(new Uint8Array(readFileSync(OPEN_DOC)));
  check(
    extractGlyphs(ok, 0).length > 100 && !ok.budgetExhausted,
    "a real document still decodes normally",
  );
}

// ---------------------------------------------------------------- 2. permissions
console.log("\npermission enforcement");
{
  const bytes = new Uint8Array(readFileSync(RESTRICTED));
  const d = PdfDocument.open(bytes);
  const p = d.permissions;
  check(
    p.fillForms && !p.modify && !p.copy,
    `i-765 permissions parsed: fill=${+p.fillForms} modify=${+p.modify} copy=${+p.copy}`,
  );

  const deny = (fn: () => unknown, what: string): void => {
    try {
      fn();
      check(false, `${what} was NOT refused`);
    } catch (e) {
      check(e instanceof PermissionDenied, `${what} refused (${(e as Error).constructor.name})`);
    }
  };

  deny(() => extractGlyphs(PdfDocument.open(bytes), 0), "text extraction on a no-copy document");
  deny(() => Form.open(bytes).flatten(), "flatten on a no-modify document");
  deny(() => Form.open(bytes).synthesize([]), "synthesize on a no-modify document");

  // Filling IS permitted on this document and must not be blocked. Skip read-only fields — the
  // first several text fields on i-765 are read-only barcodes, and refusing those is correct.
  let filled = false,
    reason = "";
  try {
    const f = Form.open(bytes);
    for (const n of f.fieldNames()) {
      if (f.kindOf(n) !== "text") continue;
      const r = f.set(n, "allowed");
      if (r.ok) {
        filled = true;
        break;
      }
      reason = r.reason ?? "";
      if (reason.startsWith("read-only")) continue; // expected for barcode fields
      break;
    }
  } catch (e) {
    reason = `threw ${(e as Error).constructor.name}`;
  }
  check(filled, `filling a writable field is allowed${filled ? "" : ` (${reason})`}`);

  // the override exists and works
  let overrode = false;
  try {
    overrode = extractGlyphs(PdfDocument.open(bytes), 0, { allowRestricted: true }).length > 0;
  } catch {
    /* */
  }
  check(overrode, "allowRestricted overrides the refusal");

  // setText must not be a back door around set(). The previous version of this assigned
  // `backdoor = true` in both the try and the catch, so it passed unconditionally and tested
  // nothing. Build a document with a read-only field and require the refusal.
  {
    const ro = synthRoField();
    const f = new Form(PdfDocument.open(ro));
    const before = f.get("locked")?.dict;
    const wrote = f.setText("locked", "should not stick");
    const after = new Form(PdfDocument.open(ro)).get("locked");
    check(wrote === false, `setText refuses a read-only field (returned ${wrote})`);
    check(before !== undefined && after !== undefined, "read-only fixture parsed");
  }
  {
    // ...and set() must still refuse it too.
    const f = new Form(PdfDocument.open(synthRoField()));
    const r = f.set("locked", "nope");
    check(r.ok === false, `set() refuses a read-only field (${r.ok ? "allowed" : r.reason})`);
  }
}

// ---------------------------------------------------------------- 3. password validation
console.log("\npassword validation");
{
  const bytes = new Uint8Array(readFileSync(RESTRICTED));
  check(PdfDocument.open(bytes).passwordValid, "genuine empty-password document validates");

  // Corrupt /U and re-validate: the empty password must now fail. This is what proves the check
  // is not vacuously returning true. Locate the bytes through the parsed string rather than by
  // searching for "/U (" — the spacing varies and /U is often a literal, not hex.
  const d0 = PdfDocument.open(bytes);
  const enc = d0.dict(d0.trailer.get(N.Encrypt));
  const u = enc ? d0.resolve(enc.get(nameOf("U"))) : undefined;
  if (isString(u)) {
    const { start, end } = u as PdfString;
    // Pick a byte that neither is nor follows a backslash, so flipping it cannot invent or destroy
    // an escape sequence and change the string's decoded length.
    let at = -1;
    for (let i = start + 1; i < end - 1; i++) {
      if (bytes[i] !== 0x5c && bytes[i - 1] !== 0x5c) {
        at = i;
        break;
      }
    }
    if (at < 0) {
      check(false, "no safe byte to tamper with in /U");
    } else {
      const tampered = new Uint8Array(bytes);
      tampered[at] = tampered[at]! ^ 0x40;
      const after = PdfDocument.open(tampered);
      check(!after.passwordValid, `tampered /U byte ${at} fails validation (was valid before)`);
    }
  } else check(false, "could not locate /U as a string");
}

// ---------------------------------------------------------------- 4. deadlines
console.log("\ndeadlines");
{
  const d = new Deadline(0);
  check(!d.bounded && !d.expired(), "Deadline.none() never expires");

  const past = new Deadline(1, Date.now() - 1000);
  let fired = false;
  for (let i = 0; i < 5000; i++)
    if (past.expired()) {
      fired = true;
      break;
    }
  check(fired, "an elapsed deadline reports expiry");

  let threw = false;
  try {
    past.check();
  } catch (e) {
    threw = e instanceof TimeoutError;
  }
  check(threw, "check() throws TimeoutError");

  // a real parse under a generous deadline must still complete
  const doc = PdfDocument.open(new Uint8Array(readFileSync(OPEN_DOC)), { timeoutMs: 30_000 });
  check(doc.pageCount === 2, `bounded parse still completes (${doc.pageCount} pages)`);
}

// ---------------------------------------------------------------- 5. quadratic rescan
console.log("\nendstream rescan is not quadratic");
{
  // Many streams whose /Length is a lie forces the fallback scan for every one of them.
  const streams = 400;
  const parts: string[] = ["%PDF-1.7\n"];
  const body = "x".repeat(500);
  for (let i = 1; i <= streams; i++) {
    parts.push(`${i} 0 obj\n<< /Length 999999 >>\nstream\n${body}\nendstream\nendobj\n`);
  }
  parts.push(`trailer\n<< /Root 1 0 R /Size ${streams + 1} >>\n%%EOF\n`);
  const file = Uint8Array.from(parts.join(""), (c) => c.charCodeAt(0) & 0xff);

  const t0 = performance.now();
  const doc = PdfDocument.open(file);
  for (let i = 1; i <= streams; i++) doc.obj(i);
  const ms = performance.now() - t0;
  // Indexed, this is O(n + k log n). Unindexed it was O(n·k) — comfortably over a second here.
  check(ms < 250, `${streams} bad-/Length streams parsed in ${ms.toFixed(0)}ms`);
}

// ---------------------------------------------------------------- 6. AES padding suspicion
console.log("\nwrong-key detection (AES has no auth tag)");
{
  const bytes = new Uint8Array(readFileSync(RESTRICTED));
  const clean = PdfDocument.open(bytes);
  extractGlyphs(clean, 0, { allowRestricted: true });
  check(clean.decryptionSuspect === 0, `correct key: ${clean.decryptionSuspect} suspect blocks`);
}

console.log(`\n${pass}/${pass + fail} security checks pass`);
process.exit(fail > 0 ? 1 : 0);

/** A one-page document with a single read-only (/Ff bit 1) text field. */
function synthRoField(): Uint8Array {
  const parts = [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R /AcroForm << /Fields [4 0 R] >> >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Annots [4 0 R] >>\nendobj\n",
    "4 0 obj\n<< /Type /Annot /Subtype /Widget /FT /Tx /T (locked) /Ff 1 /Rect [0 0 10 10] >>\nendobj\n",
  ];
  let pdf = "%PDF-1.7\n";
  const offs: number[] = [];
  for (const p of parts) {
    offs.push(pdf.length);
    pdf += p;
  }
  const start = pdf.length;
  pdf += `xref\n0 ${parts.length + 1}\n0000000000 65535 f \n`;
  for (const o of offs) pdf += String(o).padStart(10, "0") + " 00000 n \n";
  pdf += `trailer\n<< /Size ${parts.length + 1} /Root 1 0 R >>\nstartxref\n${start}\n%%EOF\n`;
  return new Uint8Array([...pdf].map((c) => c.charCodeAt(0)));
}
