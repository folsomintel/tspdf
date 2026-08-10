/** Hand-built PDFs, so the suite does not need a corpus.
 *
 * Most of the gates read `../data` and diff against pdfium and mupdf, which is the right way to
 * check agreement but means a clone without those runs almost nothing. Everything here is
 * generated in-process: no fixture files, no oracle, no network.
 *
 * Keep these small and legible. A fixture whose bytes you cannot read by eye is a second
 * implementation of the writer, and then a bug in the writer hides a bug in the fixture. */

export function bytes(s: string): Uint8Array {
  return Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
}

/** Assembles numbered objects into a classic-xref document. */
export class Doc {
  private readonly objs: string[] = [];

  /** Append an object body and return its number. */
  add(body: string): number {
    this.objs.push(body);
    return this.objs.length;
  }

  /** Append a stream object, computing /Length. */
  stream(dict: string, content: string): number {
    return this.add(`<< ${dict} /Length ${content.length} >>\nstream\n${content}\nendstream`);
  }

  /** Reserve a number now, fill the body later. Needed for cycles like /Parent. */
  reserve(): number {
    this.objs.push("null");
    return this.objs.length;
  }

  fill(num: number, body: string): void {
    this.objs[num - 1] = body;
  }

  build(rootNum: number, opts: { gens?: Record<number, number> } = {}): Uint8Array {
    const gens = opts.gens ?? {};
    let out = "%PDF-1.7\n%\xE2\xE3\xCF\xD3\n";
    const offsets: number[] = [];
    for (let i = 0; i < this.objs.length; i++) {
      offsets.push(out.length);
      out += `${i + 1} ${gens[i + 1] ?? 0} obj\n${this.objs[i]}\nendobj\n`;
    }
    const xrefAt = out.length;
    out += `xref\n0 ${this.objs.length + 1}\n0000000000 65535 f \n`;
    offsets.forEach((o, i) => {
      out += `${String(o).padStart(10, "0")} ${String(gens[i + 1] ?? 0).padStart(5, "0")} n \n`;
    });
    out +=
      `trailer\n<< /Size ${this.objs.length + 1} /Root ${rootNum} ${gens[rootNum] ?? 0} R >>\n` +
      `startxref\n${xrefAt}\n%%EOF\n`;
    return bytes(out);
  }
}

// ---- documents ----------------------------------------------------------------------------------

export interface PageSpec {
  /** Content stream text. Defaults to a "Hello World" line at 72,700. */
  content?: string;
  mediaBox?: string;
  cropBox?: string;
  rotate?: number;
  /** Object numbers of annotations to hang off this page. */
  annots?: number[];
}

/** `n` empty pages, no form. */
export function blankPages(n: number, spec: PageSpec = {}): Uint8Array {
  const d = new Doc();
  const pagesNum = d.reserve();
  const kids: number[] = [];
  for (let i = 0; i < n; i++) kids.push(addPageTo(d, pagesNum, spec));
  d.fill(
    pagesNum,
    `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${n} >>`,
  );
  return d.build(d.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`));
}

function addPageTo(d: Doc, parent: number, spec: PageSpec): number {
  const content = spec.content ?? "BT /F1 12 Tf 72 700 Td (Hello World) Tj ET";
  const font = d.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const cs = d.stream("", content);
  const annots = spec.annots?.length
    ? ` /Annots [${spec.annots.map((a) => `${a} 0 R`).join(" ")}]`
    : "";
  return d.add(
    `<< /Type /Page /Parent ${parent} 0 R /MediaBox [${spec.mediaBox ?? "0 0 612 792"}]` +
      (spec.cropBox ? ` /CropBox [${spec.cropBox}]` : "") +
      (spec.rotate ? ` /Rotate ${spec.rotate}` : "") +
      ` /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${cs} 0 R${annots} >>`,
  );
}

export interface FieldSpec {
  name: string;
  /** Tx, Btn or Ch. */
  ft: "Tx" | "Btn" | "Ch";
  /** Extra dictionary entries, verbatim. */
  extra?: string;
  rect?: string;
}

/** One page carrying `fields`, wired into /AcroForm. */
export function formDoc(fields: FieldSpec[]): Uint8Array {
  const d = new Doc();
  const pagesNum = d.reserve();
  const widgets = fields.map((f) =>
    d.add(
      `<< /Type /Annot /Subtype /Widget /FT /${f.ft} /T (${f.name}) ` +
        `/Rect [${f.rect ?? "72 600 300 620"}] /F 4 /DA (/Helv 0 Tf 0 g) ${f.extra ?? ""} >>`,
    ),
  );
  const page = addPageTo(d, pagesNum, { annots: widgets });
  d.fill(pagesNum, `<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`);
  const root = d.add(
    `<< /Type /Catalog /Pages ${pagesNum} 0 R /AcroForm ` +
      `<< /Fields [${widgets.map((w) => `${w} 0 R`).join(" ")}] /DA (/Helv 0 Tf 0 g) >> >>`,
  );
  return d.build(root);
}

/** A checkbox whose /AP lists the states in `order`, with /AS set to `as`. */
export function checkboxDoc(order: string[], as: string): Uint8Array {
  const d = new Doc();
  const pagesNum = d.reserve();
  const streams: Record<string, number> = {};
  for (const st of order) {
    // Distinguishable ink: "Off" draws a hairline, anything else a filled square.
    const content = st === "Off" ? "q 1 1 1 rg 0 0 1 1 re f Q" : "q 0 0 0 rg 0 0 20 20 re f Q";
    streams[st] = d.stream("/Type /XObject /Subtype /Form /BBox [0 0 20 20]", content);
  }
  const ap = order.map((st) => `/${st} ${streams[st]} 0 R`).join(" ");
  const widget = d.add(
    `<< /Type /Annot /Subtype /Widget /FT /Btn /T (cb) /V /${as} /AS /${as} ` +
      `/Rect [72 600 92 620] /F 4 /AP << /N << ${ap} >> >> >>`,
  );
  const page = addPageTo(d, pagesNum, { annots: [widget] });
  d.fill(pagesNum, `<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`);
  return d.build(
    d.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R /AcroForm << /Fields [${widget} 0 R] >> >>`),
  );
}

/** A two-level outline over `pageCount` pages. */
export function outlineDoc(pageCount = 3): Uint8Array {
  const d = new Doc();
  const pagesNum = d.reserve();
  const kids: number[] = [];
  for (let i = 0; i < pageCount; i++) kids.push(addPageTo(d, pagesNum, {}));
  d.fill(
    pagesNum,
    `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count ${pageCount} >>`,
  );
  const outlineNum = d.reserve();
  const child = d.add(
    `<< /Title (Section 1.1) /Parent 0 0 R /Dest [${kids[1] ?? kids[0]} 0 R /Fit] >>`,
  );
  const top = d.add(
    `<< /Title (Chapter 1) /Parent ${outlineNum} 0 R /First ${child} 0 R /Last ${child} 0 R ` +
      `/Count 1 /Dest [${kids[0]} 0 R /Fit] >>`,
  );
  d.fill(outlineNum, `<< /Type /Outlines /First ${top} 0 R /Last ${top} 0 R /Count 1 >>`);
  return d.build(d.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R /Outlines ${outlineNum} 0 R >>`));
}

/** Roman front matter then arabic body, via /PageLabels. */
export function pageLabelDoc(): Uint8Array {
  const d = new Doc();
  const pagesNum = d.reserve();
  const kids = [0, 1, 2, 3].map(() => addPageTo(d, pagesNum, {}));
  d.fill(pagesNum, `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(" ")}] /Count 4 >>`);
  const labels = d.add("<< /Nums [0 << /S /r >> 2 << /S /D /St 1 >>] >>");
  return d.build(d.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R /PageLabels ${labels} 0 R >>`));
}

/** A page whose /Annots is an indirect array object, which is the shape that used to lose writes. */
export function indirectAnnotsDoc(): Uint8Array {
  const d = new Doc();
  const pagesNum = d.reserve();
  const annotsNum = d.add("[ ]");
  const font = d.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const cs = d.stream("", "BT /F1 12 Tf 72 700 Td (Hello World) Tj ET");
  const page = d.add(
    `<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] ` +
      `/Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${cs} 0 R /Annots ${annotsNum} 0 R >>`,
  );
  d.fill(pagesNum, `<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`);
  return d.build(d.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`));
}

/** Inheritable /MediaBox and /Resources declared on the tree root, not the page. */
export function inheritedAttrsDoc(): Uint8Array {
  const d = new Doc();
  const pagesNum = d.reserve();
  const font = d.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const cs = d.stream("", "BT /F1 12 Tf 72 700 Td (Hello World) Tj ET");
  const page = d.add(`<< /Type /Page /Parent ${pagesNum} 0 R /Contents ${cs} 0 R >>`);
  d.fill(
    pagesNum,
    `<< /Type /Pages /Kids [${page} 0 R] /Count 1 /MediaBox [0 0 200 400] ` +
      `/Resources << /Font << /F1 ${font} 0 R >> >> >>`,
  );
  return d.build(d.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`));
}

/** A form page whose /Contents is an indirect ref to an *array* of content streams — the shape
 * that made flatten drop the page's own content, since every IRS form uses a direct array and
 * every USCIS form uses this. The content prints a marker so a test can prove it survived; the
 * checkbox carries an /AP so flatten actually bakes and rewrites /Contents. */
export function refArrayContentsDoc(): Uint8Array {
  const d = new Doc();
  const pagesNum = d.reserve();
  const font = d.add("<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>");
  const cs1 = d.stream("", "BT /F1 12 Tf 72 700 Td (KEEPME) Tj ET");
  const cs2 = d.stream("", "q 1 0 0 1 0 0 cm Q");
  const contentsArr = d.add(`[${cs1} 0 R ${cs2} 0 R]`);
  const on = d.stream(
    "/Type /XObject /Subtype /Form /BBox [0 0 20 20]",
    "q 0 0 0 rg 0 0 20 20 re f Q",
  );
  const widget = d.add(
    `<< /Type /Annot /Subtype /Widget /FT /Btn /T (cb) /V /On /AS /On ` +
      `/Rect [72 600 92 620] /F 4 /AP << /N << /On ${on} 0 R >> >> >>`,
  );
  const page = d.add(
    `<< /Type /Page /Parent ${pagesNum} 0 R /MediaBox [0 0 612 792] ` +
      `/Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${contentsArr} 0 R /Annots [${widget} 0 R] >>`,
  );
  d.fill(pagesNum, `<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`);
  return d.build(
    d.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R /AcroForm << /Fields [${widget} 0 R] >> >>`),
  );
}

/** A catalog stored at generation 1, to check the writer preserves object identity. */
export function nonZeroGenDoc(): Uint8Array {
  const d = new Doc();
  const pagesNum = d.reserve();
  const page = addPageTo(d, pagesNum, {});
  d.fill(pagesNum, `<< /Type /Pages /Kids [${page} 0 R] /Count 1 >>`);
  const root = d.add(`<< /Type /Catalog /Pages ${pagesNum} 0 R >>`);
  return d.build(root, { gens: { [root]: 1 } });
}
