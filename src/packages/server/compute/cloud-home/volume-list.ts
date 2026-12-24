/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// The objects of a volume in R2 (ListObjectsV2). Once this says that there are none,
// the volume's record is removed, and nobody would look for them again. So an answer
// counts only if it is well-formed XML, answers just this request, and says itself
// where the list ends. Anything else, also a part that isn't known here, is an error
// and never a shorter list. (listR2ObjectKeys of the backend is more lenient, and
// others rely on that.)

import { sendR2Request, type R2ObjectStoreAuth } from "@cocalc/backend/r2";
import { SaxesParser } from "saxes";

/** A thousand objects take less than a tenth of this. */
const MAX_PAGE_BYTES = 8 * 1024 * 1024;
/** More than any volume has: ten million objects. */
const MAX_PAGES = 10_000;

/** The message has no names or values, only what is wrong. */
export class UnusableListError extends Error {
  constructor(what: string) {
    super(`R2 sent an unusable list of objects: ${what}`);
    this.name = "UnusableListError";
  }
}

function bad(what: string): never {
  throw new UnusableListError(what);
}

export interface XmlElement {
  name: string;
  text: string;
  children: XmlElement[];
}

/** The root of a well-formed document. No DOCTYPE, and so no entities but the
 * predefined ones. */
export function parseXml(xml: string): XmlElement {
  const document: XmlElement = { name: "", text: "", children: [] };
  const open = [document];
  let problem: string | undefined;
  let ended = false;
  const fail = (what: string) => (problem ??= what);
  const parser = new SaxesParser({ xmlns: false });
  parser.on("error", () => fail("it isn't well-formed"));
  parser.on("doctype", () => fail("it has a DOCTYPE"));
  parser.on("cdata", () => fail("it has a CDATA section"));
  parser.on("opentag", ({ name }) => {
    const element = { name, text: "", children: [] };
    open[open.length - 1].children.push(element);
    open.push(element);
  });
  parser.on("closetag", () => open.pop());
  parser.on("text", (text) => (open[open.length - 1].text += text));
  parser.on("end", () => (ended = true));
  try {
    parser.write(xml).close();
  } catch {
    fail("it isn't well-formed");
  }
  if (problem) bad(problem);
  if (!ended || open.length !== 1 || document.children.length !== 1) {
    bad("it isn't whole");
  }
  return document.children[0];
}

/** The text of a part that is there once; undefined if it isn't there. */
function only(element: XmlElement, name: string): string | undefined {
  const found = element.children.filter((child) => child.name === name);
  if (found.length > 1 || found[0]?.children.length) bad(name);
  return found[0]?.text;
}

function decode(text: string | undefined, name: string): string {
  try {
    return decodeURIComponent(text ?? "");
  } catch {
    return bad(name);
  }
}

function wholeNumber(text: string | undefined, name: string): number {
  const value = Number(text);
  return text && /^\d+$/.test(text) && Number.isSafeInteger(value)
    ? value
    : bad(name);
}

/** What may be in an answer to a request without a delimiter. */
const PARTS = new Set([
  "Name",
  "Prefix",
  "MaxKeys",
  "EncodingType",
  "KeyCount",
  "IsTruncated",
  "ContinuationToken",
  "NextContinuationToken",
  "Contents",
]);

export interface VolumeObject {
  key: string;
  size: number;
}

/** Every part is there at most once and is only text, also one that isn't used
 * here. Only the objects have parts of their own, and are directly in the list. So
 * no object can be anywhere that isn't looked at. */
function checkShape(root: XmlElement): void {
  const seen = new Set<string>();
  for (const { name, children } of root.children) {
    if (name === "Contents") continue;
    if (seen.has(name)) bad(`${name} is there twice`);
    if (children.length) bad(`${name} isn't only text`);
    seen.add(name);
  }
  const hasObjects = ({ children }: XmlElement): boolean =>
    children.some((child) => child.name === "Contents" || hasObjects(child));
  if (root.children.some(hasObjects)) bad("an object in another one");
}

/** One page, if it answers this request. `next`: the token of the next page;
 * undefined: this was the last one. */
export function readListPage(
  root: XmlElement,
  asked: { bucket: string; prefix: string; pageSize: number; token?: string },
): { objects: VolumeObject[]; next?: string } {
  if (root.name !== "ListBucketResult") bad("it is no list");
  if (root.text.trim() || root.children.some(({ name }) => !PARTS.has(name))) {
    bad("an unknown part");
  }
  checkShape(root);
  if (only(root, "Name") !== asked.bucket) bad("Name");
  if (only(root, "EncodingType") !== "url") bad("EncodingType");
  const prefix = only(root, "Prefix");
  if (prefix == null || decode(prefix, "Prefix") !== asked.prefix) {
    bad("Prefix");
  }
  if ((only(root, "ContinuationToken") || undefined) !== asked.token) {
    bad("ContinuationToken");
  }
  const maxKeys = only(root, "MaxKeys");
  if (maxKeys != null && wholeNumber(maxKeys, "MaxKeys") !== asked.pageSize) {
    bad("MaxKeys");
  }
  const objects = root.children
    .filter(({ name }) => name === "Contents")
    .map((entry) => {
      const key = decode(only(entry, "Key"), "Key");
      if (entry.text.trim() || !key.startsWith(asked.prefix)) bad("Key");
      return { key, size: wholeNumber(only(entry, "Size"), "Size") };
    });
  if (objects.length > asked.pageSize) bad("more objects than asked for");
  const count = only(root, "KeyCount");
  if (count != null && wholeNumber(count, "KeyCount") !== objects.length) {
    bad("KeyCount");
  }
  const next = only(root, "NextContinuationToken");
  switch (only(root, "IsTruncated")) {
    case "false":
      return next ? bad("more, although it ends") : { objects };
    case "true":
      return next ? { objects, next } : bad("NextContinuationToken");
    default:
      return bad("IsTruncated");
  }
}

/** All objects under `prefix`. */
export async function listVolumeObjects({
  auth,
  prefix,
  signal,
  pageSize = 1000,
  inspect,
}: {
  auth: R2ObjectStoreAuth;
  prefix: string;
  /** no more pages are asked for once it is aborted */
  signal?: AbortSignal;
  pageSize?: number;
  /** gets each page before it is checked */
  inspect?: (page: XmlElement) => void;
}): Promise<VolumeObject[]> {
  const all = new Map<string, VolumeObject>();
  const tokens = new Set<string>();
  let token: string | undefined;
  for (let page = 0; page < MAX_PAGES; page++) {
    signal?.throwIfAborted();
    const { statusCode, body } = await sendR2Request({
      auth,
      method: "GET",
      query: {
        "list-type": "2",
        "encoding-type": "url",
        "max-keys": pageSize,
        prefix,
        "continuation-token": token,
      },
      label: "R2 LIST of a volume",
    });
    if (statusCode !== 200) bad(`its status is ${statusCode}`);
    if (body.length > MAX_PAGE_BYTES) bad("it is too long");
    const root = parseXml(body.toString("utf8"));
    inspect?.(root);
    const { objects, next } = readListPage(root, {
      bucket: auth.bucket,
      prefix,
      pageSize,
      token,
    });
    for (const object of objects) {
      if (all.has(object.key)) bad("a key comes twice");
      all.set(object.key, object);
    }
    if (next == null) return [...all.values()];
    if (tokens.has(next)) bad("a page comes twice");
    tokens.add(next);
    token = next;
  }
  return bad("it has no end");
}
