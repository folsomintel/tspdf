/** Vitest wrapper over the gate scripts.
 *
 * The gates are standalone programs on purpose — they print tables a human reads while iterating,
 * and several take a corpus directory. Wrapping rather than rewriting keeps that, while giving CI
 * and `vitest --watch` a single entry point with per-gate reporting.
 *
 * Gates needing the pdfium/mupdf baselines or ../data are skipped when those are absent, so a
 * fresh clone still runs everything that can run.
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { DATA } from "./corpus.ts";

const hasCorpus = existsSync(DATA);
const hasBaselines = existsSync(new URL("../node_modules/mupdf", import.meta.url).pathname);

function runGate(script: string): { code: number; out: string } {
  const r = spawnSync("bun", [script], {
    encoding: "utf8",
    cwd: new URL("..", import.meta.url).pathname,
  });
  return { code: r.status ?? 1, out: (r.stdout ?? "") + (r.stderr ?? "") };
}

describe("self-contained gates", () => {
  it("crypto fallbacks match node:crypto", () => {
    const { code, out } = runGate("test/crypto.ts");
    expect(out, out).toMatch(/crypto checks pass/);
    expect(code).toBe(0);
  });

  it("behaviour against hand-built PDFs", () => {
    const { code, out } = runGate("test/spec.ts");
    expect(out, out).toMatch(/(\d+)\/\1 spec checks pass/);
    expect(code).toBe(0);
  });

  it("content grammar: /DA parsing, formatting, escaping", () => {
    const { code, out } = runGate("test/contentops.ts");
    expect(out, out).toMatch(/content-grammar checks pass/);
    expect(code).toBe(0);
  });

  it.runIf(hasCorpus && hasBaselines)("metadata, geometry, assembly, navigation, search", () => {
    const { code, out } = runGate("test/api.ts");
    expect(out, out).toMatch(/api checks pass/);
    expect(code).toBe(0);
  });

  it("hand-built spec edge cases", () => {
    const { code, out } = runGate("test/synthetic.ts");
    // Match the pass/total shape rather than a fixed count, so adding a case is not a test edit.
    expect(out, out).toMatch(/(\d+)\/\1 edge cases pass/);
    expect(code).toBe(0);
  });

  it.runIf(hasCorpus)("security limits actually fire", () => {
    const { code, out } = runGate("test/security.ts");
    expect(out, out).toMatch(/security checks pass/);
    expect(code).toBe(0);
  });

  it.runIf(hasCorpus)("fuzzing finds no untyped failures and properties hold", () => {
    const { code, out } = runGate("test/fuzz.ts");
    expect(out, out).toMatch(/UNTYPED FAILURES\s+0/);
    expect(out, out).toMatch(/property checks pass/);
    expect(out, out).not.toMatch(/FAILURES PRESENT/);
    expect(code).toBe(0);
  });

  it.runIf(hasCorpus)("opens the whole corpus", () => {
    const { code, out } = runGate("test/smoke.ts");
    expect(out, out).toMatch(/0 failed/);
    expect(code).toBe(0);
  });
});

describe.runIf(hasCorpus && hasBaselines)("differential gates (need pdfium + mupdf)", () => {
  it("reader agrees with pdfium on every field", () => {
    const { code, out } = runGate("test/diff.ts");
    expect(out, out).toMatch(/no mismatches/);
    expect(code).toBe(0);
  });

  it("writer round-trips through pdfium and mupdf", () => {
    const { code, out } = runGate("test/roundtrip.ts");
    expect(out, out).toMatch(/0 failing/);
    expect(code).toBe(0);
  });

  it("synthesize, fill every kind, flatten", () => {
    const { code, out } = runGate("test/writer.ts");
    expect(out, out).toMatch(/all writer checks passed/);
    expect(code).toBe(0);
  });

  it("generated appearances match mupdf's own", () => {
    const { code, out } = runGate("test/appearance.ts");
    expect(out, out).toMatch(/within the expected ink band/);
    expect(code).toBe(0);
  });
});
