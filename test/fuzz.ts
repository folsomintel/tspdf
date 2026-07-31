/** Mutation fuzzing and property-based round-trip testing.
 *
 * The corpora prove the library handles files that broke *other* parsers. They cannot prove it
 * handles files nobody has written yet. This mutates real documents and asserts two things:
 *
 *   1. NO UNTYPED FAILURES. The library may refuse work — PermissionDenied, TimeoutError,
 *      DecodeLimitExceeded, SynthesisRefused — but a raw TypeError or RangeError means an
 *      unchecked index or a null deref reached the surface, which is a bug every time.
 *   2. BOUNDED WORK. Every mutant runs under a deadline and a decode budget; exceeding either is
 *      reported rather than silently tolerated.
 *
 * Then the invariants that must hold for any document we can open at all, checked on the corpus
 * rather than on mutants, because they describe correct behaviour rather than survival.
 *
 * Deterministic: a seed reproduces the exact mutation sequence, and failures print the seed and
 * mutation index needed to replay one.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { PdfDocument } from "../src/doc/doc.ts";
import { Form } from "../src/form/form.ts";
import { widgets } from "../src/form/acroform.ts";
import { extractGlyphs } from "../src/text/content.ts";
import { PermissionDenied } from "../src/core/errors.ts";
import { TimeoutError } from "../src/core/deadline.ts";
import { DecodeLimitExceeded } from "../src/codec/inflate.ts";
import { SynthesisRefused } from "../src/form/synthesize.ts";
import { corpus, ROOT } from "./corpus.ts";
import { N } from "../src/core/names.ts";
import { isString } from "../src/core/objects.ts";

const SEED = Number(process.env["FUZZ_SEED"] ?? 0x5eed);
const ITERATIONS = Number(process.env["FUZZ_N"] ?? 3000);
const TIMEOUT_MS = 5_000;
const BUDGET = 64 * 1024 * 1024;
const SAVE_DIR = process.env["FUZZ_OUT"] ?? "";

/** xorshift32 — small, fast, and exactly reproducible from a seed. */
let state = SEED >>> 0 || 1;
function rnd(): number {
  state ^= state << 13;
  state >>>= 0;
  state ^= state >> 17;
  state ^= state << 5;
  state >>>= 0;
  return state;
}
const pick = <T>(xs: T[]): T => xs[rnd() % xs.length]!;
const upto = (n: number): number => (n <= 0 ? 0 : rnd() % n);

// ---------------------------------------------------------------------------------- mutators

type Mutator = { name: string; apply: (b: Uint8Array) => Uint8Array };

const MUTATORS: Mutator[] = [
  {
    name: "bitflip",
    apply: (b) => {
      const o = b.slice();
      for (let i = 0, n = 1 + upto(16); i < n; i++) {
        const p = upto(o.length);
        o[p] = o[p]! ^ (1 << upto(8));
      }
      return o;
    },
  },
  {
    name: "byteset",
    apply: (b) => {
      const o = b.slice();
      for (let i = 0, n = 1 + upto(8); i < n; i++) o[upto(o.length)] = upto(256);
      return o;
    },
  },
  { name: "truncate", apply: (b) => b.slice(0, Math.max(1, upto(b.length))) },
  { name: "chop-tail", apply: (b) => b.slice(0, Math.max(1, b.length - 1 - upto(2048))) },
  {
    name: "delete-chunk",
    apply: (b) => {
      const at = upto(b.length),
        len = Math.min(b.length - at, 1 + upto(4096));
      const o = new Uint8Array(b.length - len);
      o.set(b.subarray(0, at));
      o.set(b.subarray(at + len), at);
      return o;
    },
  },
  {
    name: "dup-chunk",
    apply: (b) => {
      const at = upto(b.length),
        len = Math.min(b.length - at, 1 + upto(2048));
      const o = new Uint8Array(b.length + len);
      o.set(b.subarray(0, at + len));
      o.set(b.subarray(at, at + len), at + len);
      o.set(b.subarray(at + len), at + 2 * len);
      return o;
    },
  },
  {
    name: "zero-run",
    apply: (b) => {
      const o = b.slice();
      const at = upto(o.length),
        len = Math.min(o.length - at, 1 + upto(512));
      o.fill(0, at, at + len);
      return o;
    },
  },
  // Structure-aware: corrupt the tokens a parser keys on, which reaches deeper than random noise.
  {
    name: "break-keyword",
    apply: (b) => {
      const o = b.slice();
      const kw = pick([
        "startxref",
        "trailer",
        "endstream",
        "endobj",
        "stream",
        "xref",
        "/Length",
        "/Root",
        "/Encrypt",
        "ObjStm",
      ]);
      const pat = Uint8Array.from(kw, (c) => c.charCodeAt(0));
      const hits: number[] = [];
      outer: for (let i = 0; i + pat.length <= o.length; i++) {
        for (let j = 0; j < pat.length; j++) if (o[i + j] !== pat[j]) continue outer;
        hits.push(i);
        if (hits.length > 400) break;
      }
      if (hits.length) {
        const at = hits[upto(hits.length)]!;
        o[at + upto(pat.length)] = upto(256);
      }
      return o;
    },
  },
  {
    name: "scramble-digits",
    apply: (b) => {
      const o = b.slice();
      for (let i = 0, n = 1 + upto(32); i < n; i++) {
        const p = upto(o.length);
        if (o[p]! >= 0x30 && o[p]! <= 0x39) o[p] = 0x30 + upto(10);
      }
      return o;
    },
  },
];

// ------------------------------------------------------------------------------ what we allow

const EXPECTED_ERRORS = [PermissionDenied, TimeoutError, DecodeLimitExceeded, SynthesisRefused];

function classify(e: unknown): "expected" | "timeout" | "bug" {
  if (e instanceof TimeoutError) return "timeout";
  for (const E of EXPECTED_ERRORS) if (e instanceof E) return "expected";
  // Anything the library throws deliberately is a plain Error with a message we wrote. A TypeError
  // or RangeError is the machine complaining, which is always our fault.
  if (e instanceof TypeError || e instanceof RangeError) return "bug";
  if (
    e instanceof Error &&
    /Cannot read|undefined is not|is not a function|Maximum call stack/i.test(e.message)
  )
    return "bug";
  return "expected";
}

/** Everything a consumer would plausibly do with an untrusted file. */
function exercise(bytes: Uint8Array): void {
  const doc = PdfDocument.open(bytes, { timeoutMs: TIMEOUT_MS, decodeBudget: BUDGET });
  const n = Math.min(doc.pageCount, 8);
  for (let p = 0; p < n; p++) {
    widgets(doc, p);
    doc.cropBox(p);
    try {
      extractGlyphs(doc, p, { allowRestricted: true });
    } catch (e) {
      if (classify(e) === "bug") throw e;
    }
  }
  const form = new Form(doc);
  const names = form.fieldNames().slice(0, 10);
  for (const name of names) {
    try {
      form.set(name, "x", { truncate: true, force: true, allowRestricted: true });
    } catch (e) {
      if (classify(e) === "bug") throw e;
    }
  }
  if (doc.startxref >= 0 && !doc.encrypted) {
    try {
      form.save();
    } catch (e) {
      if (classify(e) === "bug") throw e;
    }
  }
}

// ------------------------------------------------------------------------------------- fuzz

// FUZZ_CORPUS points at extra seed directories. The obscure corpora make far better mutation
// seeds than well-formed forms: they already sit near the edges of the format.
const seedDirs = (process.env["FUZZ_CORPUS"] ?? "").split(":").filter(Boolean);
const seeds = [...corpus(), ...seedDirs.flatMap((d) => corpus(d))].filter((p) => {
  try {
    return readFileSync(p).length < 3_000_000;
  } catch {
    return false;
  }
});
if (seeds.length === 0) {
  // Seeds come from the corpus. Without it this gate verifies nothing, so say so and fail rather
  // than exiting 0 and looking like a pass.
  console.log("FAIL: no corpus available, nothing to fuzz");
  process.exit(1);
}

console.log(
  `fuzzing: seed=0x${SEED.toString(16)} iterations=${ITERATIONS} corpus=${seeds.length} files\n`,
);

const counts = new Map<string, number>();
let bugs = 0,
  timeouts = 0,
  opened = 0,
  refused = 0;
const failures: Array<{ seed: number; i: number; file: string; mutator: string; err: string }> = [];

const t0 = performance.now();
for (let i = 0; i < ITERATIONS; i++) {
  const file = seeds[upto(seeds.length)]!;
  const base = new Uint8Array(readFileSync(file));
  const m = pick(MUTATORS);
  // Stack 1–3 mutations: single-edit files are usually rejected at the first check.
  let mutant: Uint8Array = base;
  const applied: string[] = [];
  for (let k = 0, rounds = 1 + upto(3); k < rounds; k++) {
    const mm = k === 0 ? m : pick(MUTATORS);
    mutant = mm.apply(mutant);
    applied.push(mm.name);
  }
  counts.set(m.name, (counts.get(m.name) ?? 0) + 1);

  try {
    exercise(mutant);
    opened++;
  } catch (e) {
    const kind = classify(e);
    if (kind === "bug") {
      bugs++;
      const rec = {
        seed: SEED,
        i,
        file: file.slice(ROOT.length + 1),
        mutator: applied.join("+"),
        err: `${(e as Error).constructor.name}: ${(e as Error).message.slice(0, 120)}`,
      };
      failures.push(rec);
      if (SAVE_DIR) {
        mkdirSync(SAVE_DIR, { recursive: true });
        writeFileSync(`${SAVE_DIR}/crash-${SEED.toString(16)}-${i}.pdf`, mutant);
      }
    } else if (kind === "timeout") timeouts++;
    else refused++;
  }
}
const elapsed = (performance.now() - t0) / 1000;

console.log(
  `  ${ITERATIONS} mutants in ${elapsed.toFixed(1)}s (${(ITERATIONS / elapsed).toFixed(0)}/s)`,
);
console.log(`  processed cleanly      ${opened}`);
console.log(`  refused (typed error)  ${refused}`);
console.log(`  hit the deadline       ${timeouts}`);
console.log(`  UNTYPED FAILURES       ${bugs}`);
if (failures.length) {
  console.log(`\n  reproduce with FUZZ_SEED=0x${SEED.toString(16)}:`);
  for (const f of failures.slice(0, 12)) {
    console.log(`    #${f.i} ${f.file} [${f.mutator}]\n       ${f.err}`);
  }
  if (failures.length > 12) console.log(`    … ${failures.length - 12} more`);
}

// -------------------------------------------------------------------------------- properties

console.log(`\nproperties over ${seeds.length} real documents`);
let pOk = 0,
  pBad = 0;
const prop = (ok: boolean, name: string, detail = ""): void => {
  if (ok) pOk++;
  else {
    pBad++;
    console.log(`  FAIL ${name} ${detail}`);
  }
};

for (const path of seeds) {
  const bytes = new Uint8Array(readFileSync(path));
  const rel = path.slice(ROOT.length + 6);
  let doc: PdfDocument;
  try {
    doc = PdfDocument.open(bytes);
  } catch {
    continue;
  }
  if (doc.startxref < 0) continue;
  // A document whose security handler we cannot build is one we deliberately refuse to write —
  // emitting plaintext into it would be worse than failing. Not a property violation.
  if (doc.encryptionUnsupported) continue;
  const restricted = { allowRestricted: true } as const;

  // P1 — a save is append-only: the original is a byte-exact prefix of the result.
  try {
    const f = Form.open(bytes);
    const names = f
      .fieldNames()
      .filter((n) => f.kindOf(n) === "text")
      .slice(0, 5);
    if (names.length) {
      // Record what was actually written: /MaxLen truncates, so the requested value is not
      // necessarily the stored one. Comparing against the request would fail correct behaviour.
      const wrote = new Map<string, string>();
      for (const [i, n] of names.entries()) {
        const r = f.set(n, `p1-${i}`, { ...restricted, truncate: true, force: true });
        if (r.ok && r.written !== undefined) wrote.set(n, r.written);
      }
      const out = f.save().bytes;
      let ok = out.length > bytes.length;
      if (ok)
        for (let i = 0; i < bytes.length; i++)
          if (out[i] !== bytes[i]) {
            ok = false;
            break;
          }
      prop(ok, "P1 append-only", rel);

      // P2 — what was written reads back, through a fresh parse.
      const back = Form.open(out);
      let match = 0;
      for (const [n, expect] of wrote) {
        const e = back.get(n);
        const v = e ? back.doc.resolve(e.dict.get(N.V)) : undefined;
        if (isString(v) && v.text === expect) match++;
      }
      prop(match === wrote.size, "P2 write/read round-trip", `${rel} ${match}/${wrote.size}`);

      // P3 — compressed and plain saves are observationally identical.
      const g = Form.open(bytes);
      for (const [i, n] of names.entries())
        g.set(n, `p1-${i}`, { ...restricted, truncate: true, force: true });
      const comp = Form.open(g.save({ compress: true }).bytes);
      const a = widgets(back.doc, 0)
        .map((x) => `${x.fieldName}|${x.fieldType}|${x.flags}`)
        .join(";");
      const b = widgets(comp.doc, 0)
        .map((x) => `${x.fieldName}|${x.fieldType}|${x.flags}`)
        .join(";");
      prop(a === b, "P3 compressed == plain", rel);
    }
  } catch (e) {
    prop(false, "P1-P3 threw", `${rel}: ${(e as Error).message.slice(0, 60)}`);
  }

  // P4 — a no-op save changes nothing observable.
  try {
    const f = Form.open(bytes);
    const before = widgets(f.doc, 0)
      .map((x) => x.fieldName)
      .join(";");
    const out = f.save().bytes;
    const after = widgets(Form.open(out).doc, 0)
      .map((x) => x.fieldName)
      .join(";");
    prop(before === after, "P4 no-op save is observationally neutral", rel);
  } catch (e) {
    prop(false, "P4 threw", `${rel}: ${(e as Error).message.slice(0, 60)}`);
  }

  // P5 — flatten leaves no live widgets behind.
  try {
    if (doc.permissions.modify) {
      const f = Form.open(bytes);
      f.flatten();
      const out = f.save().bytes;
      let left = 0;
      const re = Form.open(out);
      for (let p = 0; p < re.doc.pageCount; p++) left += widgets(re.doc, p).length;
      prop(left === 0, "P5 flatten removes every widget", `${rel} ${left} left`);
    }
  } catch (e) {
    prop(false, "P5 threw", `${rel}: ${(e as Error).message.slice(0, 60)}`);
  }
}

console.log(`  ${pOk}/${pOk + pBad} property checks pass`);
console.log(`\n${bugs === 0 && pBad === 0 ? "clean" : "FAILURES PRESENT"}`);
process.exit(bugs > 0 || pBad > 0 ? 1 : 0);
