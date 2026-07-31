/** Hand-built edge cases, plus a coverage census of what the downloaded corpora actually exercise.
 *
 * A corpus tells you what real producers emit; it does not tell you what the *spec* allows. These
 * files are written byte by byte to hit constructs that are legal, rare, and easy to get wrong —
 * the kind a corpus may contain zero of. Each one has a known expected reading, so a wrong answer
 * is a failure rather than a difference of opinion.
 *
 * The census at the end reports which filters, xref flavours, and encryption revisions the corpora
 * cover, so "we tested broadly" is a measurement rather than a claim. */
import { readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { PdfDocument } from "../src/doc/doc.ts";

import { widgets } from "../src/form/acroform.ts";
import { extractGlyphs } from "../src/text/content.ts";
import { N, nameOf } from "../src/core/names.ts";
import { isStream, isDict, type PdfStream } from "../src/core/objects.ts";
import { ENTRY_NORMAL } from "../src/doc/xref.ts";

// ---------------------------------------------------------------- a tiny PDF builder

/** Objects are strings; the builder lays them out and writes whichever xref flavour is asked for. */
class Build {
  objs: string[] = []; // 1-based; objs[i] is object i+1
  add(body: string): number {
    this.objs.push(body);
    return this.objs.length;
  }

  /** Classic table. `mangle` can corrupt offsets to force recovery. */
  classic(
    rootNum: number,
    opts: { noXref?: boolean; badOffsets?: boolean; eol?: string } = {},
  ): Uint8Array {
    const eol = opts.eol ?? "\n";
    let out = `%PDF-1.7${eol}%\xE2\xE3\xCF\xD3${eol}`;
    const offsets: number[] = [];
    for (let i = 0; i < this.objs.length; i++) {
      offsets.push(out.length);
      out += `${i + 1} 0 obj${eol}${this.objs[i]}${eol}endobj${eol}`;
    }
    if (opts.noXref) {
      out += `trailer${eol}<< /Size ${this.objs.length + 1} /Root ${rootNum} 0 R >>${eol}%%EOF${eol}`;
      return bytes(out);
    }
    const xrefAt = out.length;
    out += `xref${eol}0 ${this.objs.length + 1}${eol}0000000000 65535 f \n`;
    for (const o of offsets) {
      const v = opts.badOffsets ? 999999 : o;
      out += `${String(v).padStart(10, "0")} 00000 n \n`;
    }
    out +=
      `trailer${eol}<< /Size ${this.objs.length + 1} /Root ${rootNum} 0 R >>${eol}` +
      `startxref${eol}${xrefAt}${eol}%%EOF${eol}`;
    return bytes(out);
  }

  /** Cross-reference stream, with the entries themselves Flate+PNG-predictor encoded. */
  async xrefStream(rootNum: number): Promise<Uint8Array> {
    let out = `%PDF-1.7\n%\xE2\xE3\xCF\xD3\n`;
    const offsets: number[] = [];
    for (let i = 0; i < this.objs.length; i++) {
      offsets.push(out.length);
      out += `${i + 1} 0 obj\n${this.objs[i]}\nendobj\n`;
    }
    const xrefNum = this.objs.length + 1;
    const xrefAt = out.length;

    // W [1 4 2], one row per object including the free head and the xref stream itself
    const rows = xrefNum + 1;
    const raw = new Uint8Array(rows * 7);
    const put = (i: number, t: number, a: number, b: number): void => {
      const o = i * 7;
      raw[o] = t;
      raw[o + 1] = (a >>> 24) & 255;
      raw[o + 2] = (a >>> 16) & 255;
      raw[o + 3] = (a >>> 8) & 255;
      raw[o + 4] = a & 255;
      raw[o + 5] = (b >>> 8) & 255;
      raw[o + 6] = b & 255;
    };
    put(0, 0, 0, 65535);
    offsets.forEach((o, i) => put(i + 1, 1, o, 0));
    put(xrefNum, 1, xrefAt, 0);

    // PNG "Up" prediction (filter type 2) row by row — Predictor 12
    const stride = 8;
    const pred = new Uint8Array(rows * stride);
    for (let r = 0; r < rows; r++) {
      pred[r * stride] = 2;
      for (let c = 0; c < 7; c++) {
        const cur = raw[r * 7 + c]!;
        const up = r === 0 ? 0 : raw[(r - 1) * 7 + c]!;
        pred[r * stride + 1 + c] = (cur - up) & 255;
      }
    }
    const zlib = await import("node:zlib");
    const deflated = new Uint8Array(zlib.deflateSync(pred));

    const head =
      `${xrefNum} 0 obj\n<< /Type /XRef /Size ${xrefNum + 1} /W [1 4 2] ` +
      `/Root ${rootNum} 0 R /Filter /FlateDecode ` +
      `/DecodeParms << /Predictor 12 /Columns 7 >> /Length ${deflated.length} >>\nstream\n`;
    const pre = bytes(out + head);
    const post = bytes(`\nendstream\nendobj\nstartxref\n${xrefAt}\n%%EOF\n`);
    const all = new Uint8Array(pre.length + deflated.length + post.length);
    all.set(pre, 0);
    all.set(deflated, pre.length);
    all.set(post, pre.length + deflated.length);
    return all;
  }
}

function bytes(s: string): Uint8Array {
  return Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
}

function concat(...xs: Uint8Array[]): Uint8Array {
  let n = 0;
  for (const x of xs) n += x.length;
  const o = new Uint8Array(n);
  let p = 0;
  for (const x of xs) {
    o.set(x, p);
    p += x.length;
  }
  return o;
}

/** A one-page document with one text field named `fieldName`, plus a bit of page text. */
function basicDoc(
  b: Build,
  opts: { pageType?: boolean; fieldName?: string; content?: string } = {},
): number {
  const fieldName = opts.fieldName ?? "(field1)";
  const content = opts.content ?? "BT /F1 12 Tf 72 700 Td (Hello World) Tj ET";
  const font = b.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const stream = b.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  const widget = b.add(
    `<< /Type /Annot /Subtype /Widget /FT /Tx /T ${fieldName} /Rect [72 600 300 620] ` +
      `/F 4 /DA (/Helv 0 Tf 0 g) /V () >>`,
  );
  const page = b.add(
    `<< ${opts.pageType === false ? "" : "/Type /Page "}/Parent 5 0 R /MediaBox [0 0 612 792] ` +
      `/Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${stream} 0 R /Annots [${widget} 0 R] >>`,
  );
  const pages = b.add(`<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`);
  const root = b.add(
    `<< /Type /Catalog /Pages ${pages} 0 R ` +
      `/AcroForm << /Fields [${widget} 0 R] /DA (/Helv 0 Tf 0 g) >> >>`,
  );
  return root;
}

// ------------------------------------------------------------------------ the cases

interface Case {
  name: string;
  make: () => Uint8Array | Promise<Uint8Array>;
  /** expected: pages, field name, and whether "Hello World" should extract */
  pages?: number;
  field?: string | null;
  text?: string;
  expectRecovery?: boolean;
}

const cases: Case[] = [
  {
    name: "classic xref",
    make: () => {
      const b = new Build();
      return b.classic(basicDoc(b));
    },
    pages: 1,
    field: "field1",
    text: "Hello World",
  },

  {
    name: "xref stream + PNG predictor 12",
    make: async () => {
      const b = new Build();
      return b.xrefStream(basicDoc(b));
    },
    pages: 1,
    field: "field1",
    text: "Hello World",
  },

  {
    name: "no xref at all (forces recovery)",
    make: () => {
      const b = new Build();
      return b.classic(basicDoc(b), { noXref: true });
    },
    pages: 1,
    field: "field1",
    text: "Hello World",
    expectRecovery: true,
  },

  {
    name: "every xref offset wrong (forces recovery)",
    make: () => {
      const b = new Build();
      return b.classic(basicDoc(b), { badOffsets: true });
    },
    pages: 1,
    field: "field1",
    text: "Hello World",
    expectRecovery: true,
  },

  {
    name: "CR-only line endings",
    make: () => {
      const b = new Build();
      return b.classic(basicDoc(b), { eol: "\r" });
    },
    pages: 1,
    field: "field1",
    text: "Hello World",
  },

  {
    name: "page dict with no /Type",
    make: () => {
      const b = new Build();
      return b.classic(basicDoc(b, { pageType: false }));
    },
    pages: 1,
    field: "field1",
    text: "Hello World",
  },

  {
    name: "field name with #xx escapes in a name key",
    make: () => {
      const b = new Build();
      const root = basicDoc(b);
      // rewrite the widget to use an escaped /Subtype spelling — legal, and lexers get it wrong
      b.objs[2] = b.objs[2]!.replace("/Subtype /Widget", "/Sub#74ype /Wid#67et");
      return b.classic(root);
    },
    pages: 1,
    field: "field1",
  },

  {
    name: "string escapes: octal, nested parens, continuation",
    make: () => {
      const b = new Build();
      const root = basicDoc(b, { fieldName: "(a\\(b\\)c\\\ndef\\101)" });
      return b.classic(root);
    },
    pages: 1,
    field: "a(b)cdefA",
  },

  {
    name: "UTF-16BE field name",
    make: () => {
      const b = new Build();
      return b.classic(basicDoc(b, { fieldName: "<FEFF0066006F006F>" }));
    },
    pages: 1,
    field: "foo",
  },

  {
    name: "hex string with odd digit count",
    make: () => {
      const b = new Build();
      return b.classic(basicDoc(b, { fieldName: "<616263A>" })); // "abc" + 0xA0
      // 0xA0 is the Euro sign in PDFDocEncoding, NOT the NBSP it would be in Latin-1. The first
      // expectation written here was "abc\u00a0" and it was the test that was wrong, not the decoder.
    },
    pages: 1,
    field: "abc\u20ac",
  },

  {
    name: "/Length too small (must scan for endstream)",
    make: () => {
      const b = new Build();
      const root = basicDoc(b);
      b.objs[1] = b.objs[1]!.replace(/\/Length \d+/, "/Length 3");
      return b.classic(root);
    },
    pages: 1,
    text: "Hello World",
  },

  // pdfium's FindStreamEndPos accepts `endobj` as a stream terminator too. Without that fallback
  // a stream missing `endstream` swallows the rest of the file, taking every later object with it.
  {
    name: "no endstream keyword at all",
    make: () => {
      const b = new Build();
      const root = basicDoc(b);
      b.objs[1] = b.objs[1]!.replace(/\/Length \d+/, "/Length 99999").replace("\nendstream", "");
      return b.classic(root);
    },
    pages: 1,
    field: "field1",
  },

  {
    name: "/Length far too large",
    make: () => {
      const b = new Build();
      const root = basicDoc(b);
      b.objs[1] = b.objs[1]!.replace(/\/Length \d+/, "/Length 99999");
      return b.classic(root);
    },
    pages: 1,
    text: "Hello World",
  },

  {
    name: "/Length as an indirect reference",
    make: () => {
      const b = new Build();
      const content = "BT /F1 12 Tf 72 700 Td (Hello World) Tj ET";
      const lenNum = b.add(`${content.length}`);
      const font = b.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
      const stream = b.add(`<< /Length ${lenNum} 0 R >>\nstream\n${content}\nendstream`);
      const page = b.add(
        `<< /Type /Page /Parent 5 0 R /MediaBox [0 0 612 792] ` +
          `/Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${stream} 0 R >>`,
      );
      const pages = b.add(`<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`);
      const root = b.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`);
      return b.classic(root);
    },
    pages: 1,
    text: "Hello World",
  },

  {
    name: "ASCIIHexDecode content",
    make: () => {
      const b = new Build();
      const content = "BT /F1 12 Tf 72 700 Td (Hello World) Tj ET";
      const hex =
        [...content].map((c) => c.charCodeAt(0).toString(16).padStart(2, "0")).join("") + ">";
      const font = b.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
      const stream = b.add(
        `<< /Length ${hex.length} /Filter /ASCIIHexDecode >>\nstream\n${hex}\nendstream`,
      );
      const page = b.add(
        `<< /Type /Page /Parent 5 0 R /MediaBox [0 0 612 792] ` +
          `/Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${stream} 0 R >>`,
      );
      const pages = b.add(`<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`);
      return b.classic(b.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`));
    },
    pages: 1,
    text: "Hello World",
  },

  {
    name: "RunLengthDecode content",
    make: () => {
      const b = new Build();
      const content = "BT /F1 12 Tf 72 700 Td (Hello World) Tj ET";
      // one literal run, then EOD
      let rl = "";
      for (let i = 0; i < content.length; i += 100) {
        const chunk = content.slice(i, i + 100);
        rl += String.fromCharCode(chunk.length - 1) + chunk;
      }
      rl += String.fromCharCode(128);
      const font = b.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
      const stream = b.add(
        `<< /Length ${rl.length} /Filter /RunLengthDecode >>\nstream\n${rl}\nendstream`,
      );
      const page = b.add(
        `<< /Type /Page /Parent 5 0 R /MediaBox [0 0 612 792] ` +
          `/Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${stream} 0 R >>`,
      );
      const pages = b.add(`<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`);
      return b.classic(b.add(`<< /Type /Catalog /Pages ${pages} 0 R >>`));
    },
    pages: 1,
    text: "Hello World",
  },

  {
    name: "comments between every token",
    make: () => {
      const b = new Build();
      const root = basicDoc(b);
      b.objs[4] = b.objs[4]!.replace("/Kids", "%c1\n/Kids").replace("/Count", "%c2\n/Count");
      return b.classic(root);
    },
    pages: 1,
    field: "field1",
  },

  {
    name: "deeply nested page tree with inherited MediaBox",
    make: () => {
      const b = new Build();
      const font = b.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
      const content = "BT /F1 12 Tf 72 700 Td (Hello World) Tj ET";
      const stream = b.add(`<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
      // page inherits /MediaBox and /Resources from three levels up
      const page = b.add(`<< /Type /Page /Parent 4 0 R /Contents ${stream} 0 R >>`);
      const mid = b.add(`<< /Type /Pages /Parent 5 0 R /Kids [${page} 0 R] /Count 1 >>`);
      const top = b.add(
        `<< /Type /Pages /Kids [${mid} 0 R] /Count 1 /MediaBox [0 0 612 792] ` +
          `/Resources << /Font << /F1 ${font} 0 R >> >> >>`,
      );
      return b.classic(b.add(`<< /Type /Catalog /Pages ${top} 0 R >>`));
    },
    pages: 1,
    text: "Hello World",
  },

  {
    name: "incremental updates, three generations",
    make: () => {
      const b = new Build();
      const base = b.classic(basicDoc(b));
      // two appended updates, each replacing the widget's /V
      let cur = base;
      for (const v of ["first", "second"]) {
        const prevStart = Number(
          new TextDecoder().decode(cur.slice(-60)).match(/startxref\s+(\d+)/)?.[1] ?? 0,
        );
        const objStart = cur.length + 1;
        const body =
          `3 0 obj\n<< /Type /Annot /Subtype /Widget /FT /Tx /T (field1) ` +
          `/Rect [72 600 300 620] /F 4 /DA (/Helv 0 Tf 0 g) /V (${v}) >>\nendobj\n`;
        const xrefAt = objStart + body.length;
        const tail =
          `xref\n3 1\n${String(objStart).padStart(10, "0")} 00000 n \n` +
          `trailer\n<< /Size 7 /Root 6 0 R /Prev ${prevStart} >>\nstartxref\n${xrefAt}\n%%EOF\n`;
        cur = concat(cur, bytes("\n"), bytes(body), bytes(tail));
      }
      return cur;
    },
    pages: 1,
    field: "field1",
  },
];

// --------------------------------------------------------------------------- run them

let pass = 0,
  fail = 0;
const OUT = process.env["SYNTH_OUT"];
if (OUT) mkdirSync(OUT, { recursive: true });

console.log("hand-built edge cases\n");
for (const c of cases) {
  let msg = "";
  let ok = true;
  try {
    const buf = await c.make();
    if (OUT) writeFileSync(join(OUT, `${c.name.replace(/[^a-z0-9]+/gi, "_")}.pdf`), buf);

    const doc = PdfDocument.open(buf);
    const parts: string[] = [`${doc.pageCount}p`];

    if (c.pages !== undefined && doc.pageCount !== c.pages) {
      ok = false;
      parts.push(`EXPECTED ${c.pages}p`);
    }
    if (c.expectRecovery && !doc.reconstructed) {
      ok = false;
      parts.push("expected recovery, got none");
    }
    if (doc.reconstructed) parts.push("recovered");

    if (c.field !== undefined) {
      const w = widgets(doc, 0);
      const got = w[0]?.fieldName ?? null;
      parts.push(`field=${JSON.stringify(got)}`);
      if (got !== c.field) {
        ok = false;
        parts.push(`EXPECTED ${JSON.stringify(c.field)}`);
      }
    }
    if (c.text !== undefined) {
      const g = extractGlyphs(doc, 0, { allowRestricted: true });
      const s = g
        .map((x) => (x.unicode > 0 ? String.fromCodePoint(x.unicode) : ""))
        .join("")
        .replace(/\s+/g, " ")
        .trim();
      parts.push(`text=${JSON.stringify(s.slice(0, 24))}`);
      if (s !== c.text) {
        ok = false;
        parts.push(`EXPECTED ${JSON.stringify(c.text)}`);
      }
    }
    msg = parts.join("  ");
  } catch (e) {
    ok = false;
    msg = `THREW ${(e as Error).message.slice(0, 70)}`;
  }
  if (ok) pass++;
  else fail++;
  console.log(`  ${ok ? "ok  " : "FAIL"} ${c.name.padEnd(46)} ${msg}`);
}
console.log(`\n${pass}/${pass + fail} edge cases pass`);

// ------------------------------------------------------------------- coverage census

const ROOTS = process.argv.slice(2);
if (ROOTS.length) {
  console.log("\ncoverage census over the downloaded corpora\n");
  const filters = new Map<string, number>();
  const crypt = new Map<string, number>();
  let classic = 0,
    xrefStm = 0,
    recovered = 0,
    objStm = 0,
    files = 0;

  const findPdfs = (dir: string): string[] => {
    const out: string[] = [];
    const walk = (d: string): void => {
      let es: string[];
      try {
        es = readdirSync(d);
      } catch {
        return;
      }
      for (const e of es) {
        const p = join(d, e);
        let st;
        try {
          st = statSync(p);
        } catch {
          continue;
        }
        if (st.isDirectory()) walk(p);
        else if (e.toLowerCase().endsWith(".pdf")) out.push(p);
      }
    };
    walk(dir);
    return out;
  };

  for (const root of ROOTS)
    for (const path of findPdfs(root)) {
      let doc: PdfDocument;
      try {
        doc = PdfDocument.open(new Uint8Array(readFileSync(path)));
      } catch {
        continue;
      }
      files++;
      if (doc.reconstructed) recovered++;
      else if (doc.usedXrefStream) xrefStm++;
      else classic++;

      if (doc.encrypted) {
        const enc = doc.dict(doc.trailer.get(N.Encrypt));
        const v = enc ? doc.numberOf(enc.get(nameOf("V")), 0) : 0;
        const r = enc ? doc.numberOf(enc.get(nameOf("R")), 0) : 0;
        const key = `V${v} R${r}${doc.cryptHandler ? "" : " UNSUPPORTED"}`;
        crypt.set(key, (crypt.get(key) ?? 0) + 1);
      }

      // sample filters actually present, bounded so the census stays cheap
      let seen = 0;
      for (let n = 1; n < doc.xref.capacity && seen < 400; n++) {
        if (doc.xref.type[n] !== ENTRY_NORMAL) continue;
        let v;
        try {
          v = doc.obj(n);
        } catch {
          continue;
        }
        seen++;
        if (!isStream(v)) continue;
        const s = v as PdfStream;
        if (isDict(s) && s.get(N.Type) === nameOf("ObjStm")) objStm++;
        const f = doc.resolve(s.get(N.Filter));
        const names = Array.isArray(f) ? f : f === undefined || f === null ? [] : [f];
        for (const x of names) {
          const rx = doc.resolve(x);
          if (rx && typeof rx === "object" && "text" in rx) {
            const t = (rx as { text: string }).text;
            filters.set(t, (filters.get(t) ?? 0) + 1);
          }
        }
      }
    }

  console.log(`  files parsed        ${files}`);
  console.log(`  classic xref        ${classic}`);
  console.log(`  xref stream         ${xrefStm}`);
  console.log(`  needed recovery     ${recovered}`);
  console.log(`  object streams seen ${objStm}`);
  console.log(`\n  stream filters exercised:`);
  for (const [k, v] of [...filters.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`    ${k.padEnd(20)} ${v}`);
  }
  console.log(`\n  encryption handlers exercised:`);
  if (crypt.size === 0) console.log("    (none)");
  for (const [k, v] of [...crypt.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`    ${k.padEnd(20)} ${v}`);
  }
}

process.exit(fail > 0 ? 1 : 0);
