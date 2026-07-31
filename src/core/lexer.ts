/** Allocation-free tokenizer.
 *
 * The lexer holds the current token in mutable fields rather than returning a token object, so a
 * full document scan allocates zero tokens. Character classification is table lookup (see
 * bytes.ts) — no regex, no switch chains. Keywords are folded to a small integer at lex time so
 * the parser never re-compares bytes. */
import { IS_WS, IS_REGULAR, IS_DIGIT, C, parseIntBytes, parseRealBytes } from "./bytes.ts";
import { internEscaped, type Name } from "./names.ts";

export const T = {
  EOF: 0,
  Int: 1,
  Real: 2,
  Str: 3,
  Name: 4,
  ArrOpen: 5,
  ArrClose: 6,
  DictOpen: 7,
  DictClose: 8,
  Keyword: 9,
  BraceOpen: 10,
  BraceClose: 11,
  Junk: 12,
} as const;

export const KW = {
  Unknown: 0,
  obj: 1,
  endobj: 2,
  stream: 3,
  endstream: 4,
  R: 5,
  true: 6,
  false: 7,
  null: 8,
  xref: 9,
  trailer: 10,
  startxref: 11,
  f: 12,
  n: 13,
} as const;

/** Fold a keyword byte range to a KW id. Dispatch on length first, then first byte — cheaper than
 * any string comparison and it never allocates. */
function keywordId(buf: Uint8Array, s: number, e: number): number {
  const len = e - s;
  const b0 = buf[s]!;
  switch (len) {
    case 1:
      if (b0 === 0x52) return KW.R;
      if (b0 === 0x66) return KW.f;
      if (b0 === 0x6e) return KW.n;
      return KW.Unknown;
    case 3:
      return b0 === 0x6f && buf[s + 1] === 0x62 && buf[s + 2] === 0x6a ? KW.obj : KW.Unknown;
    case 4:
      if (b0 === 0x74 && buf[s + 1] === 0x72 && buf[s + 2] === 0x75 && buf[s + 3] === 0x65)
        return KW.true;
      if (b0 === 0x6e && buf[s + 1] === 0x75 && buf[s + 2] === 0x6c && buf[s + 3] === 0x6c)
        return KW.null;
      if (b0 === 0x78 && buf[s + 1] === 0x72 && buf[s + 2] === 0x65 && buf[s + 3] === 0x66)
        return KW.xref;
      return KW.Unknown;
    case 5:
      return b0 === 0x66 && matches(buf, s, "false") ? KW.false : KW.Unknown;
    case 6:
      if (b0 === 0x73) return matches(buf, s, "stream") ? KW.stream : KW.Unknown;
      if (b0 === 0x65) return matches(buf, s, "endobj") ? KW.endobj : KW.Unknown;
      return KW.Unknown;
    case 7:
      return matches(buf, s, "trailer") ? KW.trailer : KW.Unknown;
    case 9:
      if (b0 === 0x65) return matches(buf, s, "endstream") ? KW.endstream : KW.Unknown;
      if (b0 === 0x73) return matches(buf, s, "startxref") ? KW.startxref : KW.Unknown;
      return KW.Unknown;
    default:
      return KW.Unknown;
  }
}

function matches(buf: Uint8Array, s: number, lit: string): boolean {
  for (let i = 0; i < lit.length; i++) if (buf[s + i] !== lit.charCodeAt(i)) return false;
  return true;
}

export class Lexer {
  pos = 0;

  // current token — mutated in place, never allocated
  kind: number = T.EOF;
  /** numeric value for Int/Real */
  num = 0;
  /** body range for Str/Name/Keyword */
  start = 0;
  end = 0;
  /** interned name for T.Name */
  name: Name | null = null;
  /** KW.* for T.Keyword */
  kw: number = KW.Unknown;
  /** hex-string flag for T.Str */
  hex = false;

  constructor(
    public buf: Uint8Array,
    pos = 0,
  ) {
    this.pos = pos;
  }

  reset(buf: Uint8Array, pos: number): void {
    this.buf = buf;
    this.pos = pos;
    this.kind = T.EOF;
  }

  skipWs(): void {
    const buf = this.buf;
    let p = this.pos;
    const n = buf.length;
    for (;;) {
      while (p < n && IS_WS[buf[p]!]) p++;
      if (p < n && buf[p] === C.PCT) {
        // comment to end of line
        while (p < n && buf[p] !== C.LF && buf[p] !== C.CR) p++;
        continue;
      }
      break;
    }
    this.pos = p;
  }

  next(): number {
    this.skipWs();
    const buf = this.buf;
    const n = buf.length;
    let p = this.pos;
    if (p >= n) {
      this.pos = p;
      return (this.kind = T.EOF);
    }

    const b = buf[p]!;

    // --- numbers -----------------------------------------------------------------------------
    if (IS_DIGIT[b] || b === C.PLUS || b === C.MINUS || b === C.DOT) {
      const s = p;
      p++;
      let isReal = b === C.DOT;
      while (p < n) {
        const c = buf[p]!;
        if (IS_DIGIT[c]) {
          p++;
          continue;
        }
        if (c === C.DOT || c === C.MINUS || c === C.PLUS || c === 0x65 || c === 0x45) {
          isReal = true;
          p++;
          continue; // tolerate 1.2.3, 1-2, and the (illegal but common) 1e5
        }
        break;
      }
      this.start = s;
      this.end = p;
      this.pos = p;
      if (isReal) {
        this.num = parseRealBytes(buf, s, p);
        return (this.kind = T.Real);
      }
      this.num = parseIntBytes(buf, s, p);
      if (Number.isNaN(this.num)) {
        this.num = 0;
        return (this.kind = T.Junk);
      }
      return (this.kind = T.Int);
    }

    // --- names -------------------------------------------------------------------------------
    if (b === C.SLASH) {
      p++;
      const s = p;
      while (p < n && IS_REGULAR[buf[p]!]) p++;
      this.start = s;
      this.end = p;
      this.pos = p;
      this.name = internEscaped(buf, s, p);
      return (this.kind = T.Name);
    }

    // --- literal strings ---------------------------------------------------------------------
    if (b === C.LPAREN) {
      p++;
      const s = p;
      let depth = 1;
      while (p < n) {
        const c = buf[p]!;
        if (c === C.BACKSLASH) {
          p += 2;
          continue;
        }
        if (c === C.LPAREN) depth++;
        else if (c === C.RPAREN) {
          if (--depth === 0) break;
        }
        p++;
      }
      this.start = s;
      this.end = Math.min(p, n);
      this.hex = false;
      this.pos = Math.min(p + 1, n);
      return (this.kind = T.Str);
    }

    // --- hex strings and dict open -----------------------------------------------------------
    if (b === C.LT) {
      if (buf[p + 1] === C.LT) {
        this.pos = p + 2;
        return (this.kind = T.DictOpen);
      }
      p++;
      const s = p;
      while (p < n && buf[p] !== C.GT) p++;
      this.start = s;
      this.end = p;
      this.hex = true;
      this.pos = Math.min(p + 1, n);
      return (this.kind = T.Str);
    }
    if (b === C.GT) {
      if (buf[p + 1] === C.GT) {
        this.pos = p + 2;
        return (this.kind = T.DictClose);
      }
      this.pos = p + 1;
      return (this.kind = T.Junk);
    }

    if (b === C.LBRACKET) {
      this.pos = p + 1;
      return (this.kind = T.ArrOpen);
    }
    if (b === C.RBRACKET) {
      this.pos = p + 1;
      return (this.kind = T.ArrClose);
    }
    if (b === C.LBRACE) {
      this.pos = p + 1;
      return (this.kind = T.BraceOpen);
    }
    if (b === C.RBRACE) {
      this.pos = p + 1;
      return (this.kind = T.BraceClose);
    }
    if (b === C.RPAREN) {
      this.pos = p + 1;
      return (this.kind = T.Junk);
    } // stray

    // --- keywords ----------------------------------------------------------------------------
    const s = p;
    while (p < n && IS_REGULAR[buf[p]!]) p++;
    if (p === s) {
      this.pos = p + 1;
      return (this.kind = T.Junk);
    } // unclassifiable byte
    this.start = s;
    this.end = p;
    this.pos = p;
    this.kw = keywordId(buf, s, p);
    return (this.kind = T.Keyword);
  }

  /** Snapshot / restore for the two-token lookahead that `N G R` needs. */
  save(): number {
    return this.pos;
  }
  restore(p: number): void {
    this.pos = p;
  }
}
