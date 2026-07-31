/** The /P entry: what a document says you may do with it.
 *
 * This is document semantics, not cryptography — an unencrypted file has permissions too (all of
 * them). It lives in core/ so that errors.ts can describe a denial without the object model
 * acquiring an edge to the security handler. */

/** PDF 32000-1 Table 22. Bit numbers are 1-based in the spec; these are the masks. */
export interface Permissions {
  print: boolean;
  modify: boolean;
  copy: boolean;
  annotate: boolean;
  fillForms: boolean;
  accessibility: boolean;
  assemble: boolean;
  printHighRes: boolean;
  /** The raw /P value, for callers that want to reason about it themselves. */
  raw: number;
}

export function permissionsOf(p: number): Permissions {
  return {
    print: !!(p & 4),
    modify: !!(p & 8),
    copy: !!(p & 16),
    annotate: !!(p & 32),
    // Bit 6 (annotate) also grants form filling; bit 9 grants it on its own.
    fillForms: !!(p & 256) || !!(p & 32),
    accessibility: !!(p & 512),
    assemble: !!(p & 1024),
    printHighRes: !!(p & 2048),
    raw: p,
  };
}

/** Everything permitted — what an unencrypted document implies. */
export const ALL_PERMISSIONS: Permissions = permissionsOf(-1);
