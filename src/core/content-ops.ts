/** Content-stream reading and writing, done with the tokenizer rather than with strings.
 *
 * A content stream is a real grammar, and `/DA` is a fragment of one. Treating either as text —
 * `split(/\s+/)`, template literals, hand-rolled escaping — gets the easy cases right and quietly
 * fails the rest. Two bugs that existed before this module:
 *
 *   - `/F#20A 9 Tf` produced the font name `F#20A`, while /DR keys that name `F A` (the lexer
 *     decodes `#xx`). The font never resolved, so widths and auto-sizing were silently wrong.
 *   - `%` comments were not honoured, so a commented-out /DA parsed as if it were active.
 *
 * Both are free once the real lexer does the tokenizing, because it already handles name escapes
 * and comments. Writing goes through a builder for the same reason: one number formatter, one
 * string escaper, operators that cannot be misspelled.
 */
import { Lexer, T } from "./lexer.ts";
import { IS_REGULAR } from "./bytes.ts";
import { nameOf, type Name } from "./names.ts";

// ------------------------------------------------------------------------------------ reading

export interface ContentToken {
  kind: number;
  num: number;
  name: Name | null;
  /** Byte range of a string's body, for callers that want the raw bytes. */
  start: number;
  end: number;
  hex: boolean;
}

/** Operands accumulated since the last operator, plus the operator itself. */
export interface ContentOp {
  op: string;
  operands: ContentToken[];
}

/** Tokenize a content stream into (operands, operator) groups.
 *
 * Bounded by `limit` because this is used on untrusted `/DA` strings as well as page content. */
export function readOps(data: Uint8Array, limit = 100_000): ContentOp[] {
  const lex = new Lexer(data, 0);
  const out: ContentOp[] = [];
  let operands: ContentToken[] = [];

  for (let guard = 0; guard < limit; guard++) {
    const k = lex.next();
    if (k === T.EOF) break;

    if (k === T.Keyword) {
      let op = "";
      for (let i = lex.start; i < lex.end; i++) op += String.fromCharCode(data[i]!);
      out.push({ op, operands });
      operands = [];
      continue;
    }
    if (k === T.ArrOpen || k === T.ArrClose || k === T.DictOpen || k === T.DictClose) continue;
    if (operands.length < 64) {
      operands.push({
        kind: k,
        num: lex.num,
        name: k === T.Name ? lex.name : null,
        start: lex.start,
        end: lex.end,
        hex: lex.hex,
      });
    }
  }
  return out;
}

export function opNumber(t: ContentToken | undefined): number {
  return t && (t.kind === T.Int || t.kind === T.Real) ? t.num : 0;
}

// ------------------------------------------------------------------------------------ writing

/** Largest magnitude we will emit.
 *
 * Two reasons, and the second is the one that bites: PDF readers lose precision well before this,
 * and `Number.prototype.toFixed` switches to exponential notation at 1e21 — so `(1e21).toFixed(6)`
 * is "1e+21", which is a syntax error in a content stream and corrupts everything after it.
 * Clamping preserves sign and direction; substituting 0 would silently move geometry to the
 * origin. */
const MAX_MAGNITUDE = 1e15;

/** One number formatter for the whole library.
 *
 * PDF has no exponent notation, so neither `String(1e-7)` ("1e-7") nor `(1e21).toFixed(6)`
 * ("1e+21") is emittable. Six decimals is beyond what any page geometry resolves. */
export function fmtNumber(v: number): string {
  if (!Number.isFinite(v)) return "0";
  if (Math.abs(v) > MAX_MAGNITUDE) v = v < 0 ? -MAX_MAGNITUDE : MAX_MAGNITUDE;
  if (Number.isInteger(v)) return String(v);
  const s = v.toFixed(6).replace(/0+$/, "").replace(/\.$/, "");
  return s === "" || s === "-" || s === "-0" ? "0" : s;
}

/** A PDF name, with the escaping the spec requires for non-regular bytes. */
export function fmtName(n: Name | string): string {
  const t = typeof n === "string" ? n : n.text;
  let out = "/";
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i) & 0xff;
    if (IS_REGULAR[c] && c !== 0x23) out += t[i];
    else out += "#" + c.toString(16).padStart(2, "0").toUpperCase();
  }
  return out;
}

/** A literal string with the escapes that matter. */
export function fmtString(s: string): string {
  let out = "(";
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c === 0x28 || c === 0x29 || c === 0x5c) out += "\\" + s[i];
    else if (c < 0x20 || c > 0x7e) out += "\\" + (c & 0xff).toString(8).padStart(3, "0");
    else out += s[i];
  }
  return out + ")";
}

/** Builds a content stream from typed operators.
 *
 * Every operator is a method, so an arity or spelling mistake is a compile error rather than a
 * stream that renders as nothing. */
export class ContentBuilder {
  private readonly parts: string[] = [];

  raw(s: string): this {
    this.parts.push(s);
    return this;
  }

  // --- graphics state ---
  save(): this {
    return this.raw("q");
  }
  restore(): this {
    return this.raw("Q");
  }
  concat(a: number, b: number, c: number, d: number, e: number, f: number): this {
    return this.raw(`${[a, b, c, d, e, f].map(fmtNumber).join(" ")} cm`);
  }
  lineWidth(w: number): this {
    return this.raw(`${fmtNumber(w)} w`);
  }

  // --- colour. `stroke` picks the upper-case operator. ---
  gray(v: number, stroke = false): this {
    return this.raw(`${fmtNumber(v)} ${stroke ? "G" : "g"}`);
  }
  rgb(r: number, g: number, b: number, stroke = false): this {
    return this.raw(`${[r, g, b].map(fmtNumber).join(" ")} ${stroke ? "RG" : "rg"}`);
  }
  cmyk(c: number, m: number, y: number, k: number, stroke = false): this {
    return this.raw(`${[c, m, y, k].map(fmtNumber).join(" ")} ${stroke ? "K" : "k"}`);
  }

  // --- paths ---
  rect(x: number, y: number, w: number, h: number): this {
    return this.raw(`${[x, y, w, h].map(fmtNumber).join(" ")} re`);
  }
  fill(): this {
    return this.raw("f");
  }
  stroke(): this {
    return this.raw("S");
  }
  clip(): this {
    return this.raw("W n");
  }

  // --- text ---
  beginText(): this {
    return this.raw("BT");
  }
  endText(): this {
    return this.raw("ET");
  }
  font(name: Name | string, size: number): this {
    return this.raw(`${fmtName(name)} ${fmtNumber(size)} Tf`);
  }
  textMatrix(a: number, b: number, c: number, d: number, e: number, f: number): this {
    return this.raw(`${[a, b, c, d, e, f].map(fmtNumber).join(" ")} Tm`);
  }
  moveText(x: number, y: number): this {
    return this.raw(`${fmtNumber(x)} ${fmtNumber(y)} Td`);
  }
  show(text: string): this {
    return this.raw(`${fmtString(text)} Tj`);
  }

  // --- marked content & xobjects ---
  beginMarked(tag: string): this {
    return this.raw(`${fmtName(tag)} BMC`);
  }
  endMarked(): this {
    return this.raw("EMC");
  }
  xobject(name: Name | string): this {
    return this.raw(`${fmtName(name)} Do`);
  }

  toString(): string {
    return this.parts.join("\n") + "\n";
  }
  toBytes(): Uint8Array {
    const s = this.toString();
    return Uint8Array.from(s, (c) => c.charCodeAt(0) & 0xff);
  }
}

export { nameOf };
