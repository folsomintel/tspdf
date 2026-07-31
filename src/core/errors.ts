/** Refusals a caller is expected to handle. */

import type { Permissions } from "./permissions.ts";

/** The document's author forbade this operation via /P.
 *
 * These flags are not a security boundary — anyone holding the file can strip them — but ignoring
 * them silently is a bypass, and a tool that does so without telling anyone is the problem. Every
 * call site that trips this takes an `allowRestricted` option, so overriding is a decision someone
 * made rather than a default nobody saw.
 */
export class PermissionDenied extends Error {
  constructor(
    readonly operation: string,
    readonly permissions: Permissions,
  ) {
    super(
      `document permissions forbid ${operation} (/P = ${permissions.raw}); ` +
        `pass allowRestricted to override`,
    );
  }
}

/** A stream would have decoded past its budget and was refused.
 *
 * Lives here rather than in inflate.ts so a backend can throw it without importing the module that
 * calls the backend. */
export class DecodeLimitExceeded extends Error {
  constructor() {
    super("decoded output exceeded the limit");
  }
}
