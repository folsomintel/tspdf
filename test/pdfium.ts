/** Raw pdfium bindings over the WASM module `@hyzyla/pdfium` already ships.
 *
 * The published wrapper only wraps rendering, so the ~417 `FPDF_*` exports we actually need for
 * structure — form fields, annotations, per-character boxes — are reached through `lib.module`
 * directly. The dependency is pinned for that reason: this is an FFI surface, not a public API.
 *
 * This exists only as a test oracle. It is the engine the differential gates compare against, so
 * nothing here may import from `../src` — an oracle that shares code with the thing it judges
 * proves nothing.
 *
 * Memory discipline: every out-param and string buffer is malloc'd and freed in the same scope;
 * UTF-16 getters use pdfium's two-call length pattern. Handles close in `destroy()` — `RawDoc` owns
 * the document, the form environment and the byte buffer; pages and annotations close per use.
 */
import { PDFiumLibrary } from "@hyzyla/pdfium";

// The emscripten module is untyped by design — @hyzyla/pdfium declares only its own wrapper.
// eslint-disable-next-line no-explicit-any
type Module = any;

let _module: Module | null = null;

export async function pdfiumModule(): Promise<Module> {
  if (!_module) {
    const lib = (await PDFiumLibrary.init()) as unknown as { module: Module };
    _module = lib.module;
  }
  return _module;
}

/** fpdf_formfill.h field types → the PDF `/FT` names pdfkernel reports. */
const FT_MAP: Record<number, string | null> = {
  0: null,
  1: "/Btn",
  2: "/Btn",
  3: "/Btn",
  4: "/Ch",
  5: "/Ch",
  6: "/Tx",
  7: "/Sig",
};

export const AACTION = { KEY_STROKE: 12, FORMAT: 13, VALIDATE: 14, CALCULATE: 15 } as const;
const SUBTYPE_WIDGET = 20;

/** pdfium's UTF-16 getters take (buf, len) and return the byte length including the terminator;
 * calling with (0, 0) asks for that length without writing. */
function utf16(m: Module, call: (buf: number, len: number) => number): string {
  const need = call(0, 0);
  if (need <= 2) return "";
  const buf = m._malloc(need);
  try {
    call(buf, need);
    let s = "";
    const n = Math.floor(need / 2) - 1;
    for (let i = 0; i < n; i++) s += String.fromCharCode(m.HEAPU16[(buf >> 1) + i]!);
    return s;
  } finally {
    m._free(buf);
  }
}

function cstr(m: Module, s: string): number {
  const bytes = new TextEncoder().encode(s);
  const p = m._malloc(bytes.length + 1);
  m.HEAPU8.set(bytes, p);
  m.HEAPU8[p + bytes.length] = 0;
  return p;
}

export interface RawWidget {
  fieldName: string;
  /** `/TU`, resolved at field level — pdfium walks the parent tree itself. */
  alternateName: string;
  /** `/Tx` | `/Btn` | `/Ch` | `/Sig` | null */
  fieldType: string | null;
  flags: number;
  /** Normalized points (x0, y0, x1, y1). */
  rect: [number, number, number, number];
  maxLen: number | null;
  options: string[];
  js: { format: string; validate: string; calculate: string };
}

export interface CharInfo {
  code: number;
  /** Points (x0, y0, x1, y1). */
  box: [number, number, number, number];
}

export class RawPage {
  constructor(
    private readonly m: Module,
    private readonly form: number,
    readonly ptr: number,
    readonly index: number,
  ) {}

  size(): [number, number] {
    return [this.m._FPDF_GetPageWidthF(this.ptr), this.m._FPDF_GetPageHeightF(this.ptr)];
  }

  /** Widget annotations in `/Annots` order — the tab order the differential gate compares against. */
  widgets(): RawWidget[] {
    const m = this.m;
    const out: RawWidget[] = [];
    const n = m._FPDFPage_GetAnnotCount(this.ptr);
    for (let i = 0; i < n; i++) {
      const a = m._FPDFPage_GetAnnot(this.ptr, i);
      if (!a) continue;
      try {
        if (m._FPDFAnnot_GetSubtype(a) !== SUBTYPE_WIDGET) continue;
        const fieldName = utf16(m, (b, l) => m._FPDFAnnot_GetFormFieldName(this.form, a, b, l));
        if (!fieldName) continue;
        const ftRaw = m._FPDFAnnot_GetFormFieldType(this.form, a) as number;

        // FS_RECTF is {left, top, right, bottom} as floats.
        const rectP = m._malloc(16);
        let rect: [number, number, number, number];
        try {
          m._FPDFAnnot_GetRect(a, rectP);
          const [l, t, r, b] = [0, 1, 2, 3].map((j) => m.HEAPF32[(rectP >> 2) + j]!) as [
            number,
            number,
            number,
            number,
          ];
          rect = [Math.min(l, r), Math.min(t, b), Math.max(l, r), Math.max(t, b)];
        } finally {
          m._free(rectP);
        }

        // MaxLen through the generic number getter reads the widget's own dict only; whether an
        // inherited MaxLen should apply is what the reader gate is judging, so we do not resolve it.
        let maxLen: number | null = null;
        const keyP = cstr(m, "MaxLen");
        const valP = m._malloc(4);
        try {
          if (m._FPDFAnnot_GetNumberValue(a, keyP, valP)) {
            const v = m.HEAPF32[valP >> 2]!;
            maxLen = v > 0 ? Math.trunc(v) : null;
          }
        } finally {
          m._free(keyP);
          m._free(valP);
        }

        const nOpts = m._FPDFAnnot_GetOptionCount(this.form, a);
        const options: string[] = [];
        for (let oi = 0; oi < Math.max(0, nOpts); oi++) {
          options.push(utf16(m, (b, l) => m._FPDFAnnot_GetOptionLabel(this.form, a, oi, b, l)));
        }

        const js = {
          format: utf16(m, (b, l) =>
            m._FPDFAnnot_GetFormAdditionalActionJavaScript(this.form, a, AACTION.FORMAT, b, l),
          ),
          validate: utf16(m, (b, l) =>
            m._FPDFAnnot_GetFormAdditionalActionJavaScript(this.form, a, AACTION.VALIDATE, b, l),
          ),
          calculate: utf16(m, (b, l) =>
            m._FPDFAnnot_GetFormAdditionalActionJavaScript(this.form, a, AACTION.CALCULATE, b, l),
          ),
        };

        out.push({
          fieldName,
          alternateName: utf16(m, (b, l) =>
            m._FPDFAnnot_GetFormFieldAlternateName(this.form, a, b, l),
          ),
          fieldType: FT_MAP[ftRaw] ?? null,
          flags: m._FPDFAnnot_GetFormFieldFlags(this.form, a) as number,
          rect,
          maxLen,
          options,
          js,
        });
      } finally {
        m._FPDFPage_CloseAnnot(a);
      }
    }
    return out;
  }

  /** Every character with its point-space box. */
  chars(): CharInfo[] {
    const m = this.m;
    const tp = m._FPDFText_LoadPage(this.ptr);
    if (!tp) return [];
    try {
      const n = m._FPDFText_CountChars(tp);
      const p = m._malloc(32);
      const out: CharInfo[] = [];
      try {
        for (let i = 0; i < n; i++) {
          const code = m._FPDFText_GetUnicode(tp, i) as number;
          // FPDFText_GetCharBox(tp, i, *left, *right, *bottom, *top) — doubles, note the order.
          m._FPDFText_GetCharBox(tp, i, p, p + 8, p + 16, p + 24);
          const [l, r, b, t] = [0, 1, 2, 3].map((j) => m.HEAPF64[(p >> 3) + j]!) as [
            number,
            number,
            number,
            number,
          ];
          out.push({ code, box: [Math.min(l, r), Math.min(b, t), Math.max(l, r), Math.max(b, t)] });
        }
      } finally {
        m._free(p);
      }
      return out;
    } finally {
      m._FPDFText_ClosePage(tp);
    }
  }

  close(): void {
    this.m._FPDF_ClosePage(this.ptr);
  }
}

export class RawDoc {
  private readonly pageCache = new Map<number, RawPage>();

  private constructor(
    private readonly m: Module,
    private readonly bytesPtr: number,
    readonly docPtr: number,
    private readonly formPtr: number,
    private readonly ffiPtr: number,
    readonly nPages: number,
  ) {}

  static async open(bytes: Uint8Array): Promise<RawDoc> {
    const m = await pdfiumModule();
    const ptr = m._malloc(bytes.length);
    m.HEAPU8.set(bytes, ptr);
    const doc = m._FPDF_LoadMemDocument(ptr, bytes.length, 0);
    if (!doc) {
      m._free(ptr);
      throw new Error(`FPDF_LoadMemDocument failed (err ${m._FPDF_GetLastError?.() ?? "?"})`);
    }
    // FPDFAnnot_GetFormField* all require a form-fill environment: a zeroed FPDF_FORMFILLINFO
    // whose first word is the struct version.
    const ffi = m._malloc(600);
    m.HEAPU8.fill(0, ffi, ffi + 600);
    m.HEAP32[ffi >> 2] = 2;
    const form = m._FPDFDOC_InitFormFillEnvironment(doc, ffi);
    return new RawDoc(m, ptr, doc, form, ffi, m._FPDF_GetPageCount(doc));
  }

  /** 0 none, 1 acroform, 2 XFA full, 3 XFA foreground. */
  formType(): number {
    return this.m._FPDF_GetFormType(this.docPtr) as number;
  }

  page(i: number): RawPage {
    let p = this.pageCache.get(i);
    if (!p) {
      p = new RawPage(this.m, this.formPtr, this.m._FPDF_LoadPage(this.docPtr, i), i);
      this.pageCache.set(i, p);
    }
    return p;
  }

  destroy(): void {
    for (const p of this.pageCache.values()) p.close();
    this.pageCache.clear();
    if (this.formPtr) this.m._FPDFDOC_ExitFormFillEnvironment(this.formPtr);
    this.m._FPDF_CloseDocument(this.docPtr);
    this.m._free(this.ffiPtr);
    this.m._free(this.bytesPtr);
  }
}
