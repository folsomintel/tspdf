/** Embedded files (attachments).
 *
 * Attachments live in the /Names /EmbeddedFiles name tree, which is sorted and may be nested, and
 * each entry is a filespec whose /EF /F points at the stream holding the bytes. Older documents
 * also attach via /FileAttachment annotations; those are found by walking pages. */
import { N, nameOf } from "../core/names.ts";
import {
  PdfDict,
  PdfStream,
  pdfText as str,
  refOf,
  isRef,
  isString,
  type PdfValue,
} from "../core/objects.ts";
import { deflate } from "../codec/inflate.ts";
import type { PdfDocument } from "./doc.ts";

const nNames = /* @__PURE__ */ nameOf("Names");
const nEmbeddedFiles = /* @__PURE__ */ nameOf("EmbeddedFiles");
const nEF = /* @__PURE__ */ nameOf("EF");
const nF = /* @__PURE__ */ nameOf("F");
const nUF = /* @__PURE__ */ nameOf("UF");
const nDesc = /* @__PURE__ */ nameOf("Desc");
const nFilespec = /* @__PURE__ */ nameOf("Filespec");
const nParams = /* @__PURE__ */ nameOf("Params");
const nSize = /* @__PURE__ */ nameOf("Size");

export interface Attachment {
  name: string;
  description?: string;
  /** Declared size from /Params /Size, which is not always the real one. */
  declaredSize?: number;
  /** Decoded bytes, or null when the stream is missing or undecodable. */
  data: Uint8Array | null;
}

export function getAttachments(doc: PdfDocument): Attachment[] {
  const cat = doc.catalog;
  const names = cat ? doc.dict(cat.get(nNames)) : null;
  const root = names ? doc.dict(names.get(nEmbeddedFiles)) : null;
  if (!root) return [];

  const out: Attachment[] = [];
  const visit = (node: PdfDict | null, depth: number): void => {
    if (!node || depth > 32 || out.length > 4096) return;
    const pairs = doc.array(node.get(nNames));
    if (pairs) {
      for (let i = 0; i + 1 < pairs.length; i += 2) {
        const key = doc.resolve(pairs[i]);
        const spec = doc.dict(pairs[i + 1]);
        if (!spec) continue;
        const ef = doc.dict(spec.get(nEF));
        const stream = ef ? doc.stream(ef.get(nF)) : null;
        const desc = doc.resolve(spec.get(nDesc));
        const uf = doc.resolve(spec.get(nUF));
        const fname = doc.resolve(spec.get(nF));
        const params = stream ? doc.dict(stream.get(nParams)) : null;
        out.push({
          name: isString(uf)
            ? uf.text
            : isString(fname)
              ? fname.text
              : isString(key)
                ? key.text
                : "",
          ...(isString(desc) ? { description: desc.text } : {}),
          ...(params ? { declaredSize: doc.numberOf(params.get(nSize), -1) } : {}),
          data: stream ? doc.streamData(stream) : null,
        });
      }
    }
    for (const kid of doc.array(node.get(N.Kids)) ?? []) visit(doc.dict(kid), depth + 1);
  };
  visit(root, 0);
  return out;
}

/** Attach a file. Creates the /Names /EmbeddedFiles tree when the document has none.
 *
 * Entries are kept sorted by name because the name tree contract requires it — a reader doing a
 * binary search over an unsorted tree silently fails to find things. */
export function addAttachment(
  doc: PdfDocument,
  name: string,
  data: Uint8Array,
  description?: string,
): void {
  const cat = doc.catalog;
  if (!cat) throw new Error("addAttachment: document has no catalog");

  const stream = new PdfStream();
  stream.set(N.Type, nameOf("EmbeddedFile"));
  stream.set(N.Filter, N.FlateDecode);
  const params = new PdfDict();
  params.set(nSize, data.length);
  stream.set(nParams, params);
  stream.rawOverride = deflate(data);
  const streamRef = refOf(doc.alloc(stream), 0);

  const spec = new PdfDict();
  spec.set(N.Type, nFilespec);
  spec.set(nF, str(name));
  spec.set(nUF, str(name));
  if (description) spec.set(nDesc, str(description));
  const ef = new PdfDict();
  ef.set(nF, streamRef);
  spec.set(nEF, ef);
  const specRef = refOf(doc.alloc(spec), 0);

  // /Names on the catalog, then /EmbeddedFiles under it.
  let names = doc.dict(cat.get(nNames));
  const namesRaw = cat.get(nNames);
  if (!names) {
    names = new PdfDict();
    cat.set(nNames, names);
  }

  let ef2 = doc.dict(names.get(nEmbeddedFiles));
  const efRaw = names.get(nEmbeddedFiles);
  if (!ef2) {
    ef2 = new PdfDict();
    names.set(nEmbeddedFiles, ef2);
  }

  const pairs = [...(doc.array(ef2.get(nNames)) ?? [])];
  // Insert in sorted position rather than appending.
  let at = pairs.length;
  for (let i = 0; i + 1 < pairs.length; i += 2) {
    const k = doc.resolve(pairs[i]);
    if (isString(k) && k.text > name) {
      at = i;
      break;
    }
  }
  pairs.splice(at, 0, str(name), specRef);
  ef2.set(nNames, pairs);

  markOwner(doc, efRaw, ef2);
  markOwner(doc, namesRaw, names);
  const catRef = doc.trailer.get(N.Root);
  if (isRef(catRef)) doc.update(catRef.num, cat);
}

/** Mark whichever object actually owns a nested dictionary. When it was reached through a
 * reference, that object is dirty; when it was inline, the parent we already mark covers it. */
function markOwner(doc: PdfDocument, raw: PdfValue | undefined, d: PdfDict): void {
  if (isRef(raw)) doc.update(raw.num, d);
}
