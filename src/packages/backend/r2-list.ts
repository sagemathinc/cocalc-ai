/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Reading the answer to ListObjectsV2 (with encoding-type=url). What is deleted, or
// said to be gone, depends on it. So an answer that isn't whole, or that doesn't
// make sense, is an error, and never a shorter list.

export interface R2ListPage {
  objects: { key: string; size: number }[];
  /** for the next page; undefined: this was the last one */
  token?: string;
}

const ENTITIES = {
  "&lt;": "<",
  "&gt;": ">",
  "&quot;": '"',
  "&apos;": "'",
  "&#39;": "'",
  "&amp;": "&",
};

function bad(what: string): never {
  throw new Error(`R2 sent an unusable list of objects: ${what}`);
}

function decodeXml(text: string, what: string): string {
  return text.replace(/&[^;]*;?/g, (entity) => ENTITIES[entity] ?? bad(what));
}

/** The text of a tag that is there once; undefined if it isn't there. */
function only(xml: string, tag: string): string | undefined {
  const count = xml.match(new RegExp(`<${tag}(?=[\\s/>])`, "g"))?.length ?? 0;
  if (!count) return undefined;
  const text = new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)?.[1];
  if (count > 1 || text == null) return bad(tag);
  return decodeXml(text, tag);
}

/** One page. Throws unless it is whole, says whether there are more, and has for
 * each object one key, under `prefix`, and one size. */
export function parseR2ListPage(xml: string, prefix = ""): R2ListPage {
  const root =
    /^\s*(?:<\?xml[^>]*\?>\s*)?<ListBucketResult(?:\s[^>]*)?>([\s\S]*)<\/ListBucketResult>\s*$/.exec(
      xml,
    );
  if (!root) return bad("it isn't whole");
  const objects: R2ListPage["objects"] = [];
  const rest = root[1].replace(
    /<Contents>((?:(?!<Contents>)[\s\S])*?)<\/Contents>/g,
    (_, entry: string) => {
      let key = "";
      try {
        key = decodeURIComponent(only(entry, "Key") ?? "");
      } catch {
        bad("Key");
      }
      if (!key || !key.startsWith(prefix)) bad("Key");
      const size = only(entry, "Size") ?? "";
      if (!/^\d+$/.test(size) || !Number.isSafeInteger(Number(size))) {
        bad("Size");
      }
      objects.push({ key, size: Number(size) });
      return "";
    },
  );
  // (what is left of an object that wasn't understood)
  if (/<\/?(?:Contents|Key|Size)(?=[\s/>])/.test(rest)) bad("Contents");
  const count = only(rest, "KeyCount");
  if (count != null && count !== `${objects.length}`) bad("KeyCount");
  const truncated = only(rest, "IsTruncated");
  if (truncated === "false") return { objects };
  if (truncated !== "true") bad("IsTruncated");
  return {
    objects,
    token: only(rest, "NextContinuationToken") || bad("NextContinuationToken"),
  };
}

/** More than any prefix has: ten million objects. */
const MAX_PAGES = 10_000;

/** The pages of a list, in order, each asked for with the token of the one before.
 * Throws if they don't get on: a token or a key comes again, or there is no end. */
export async function* readR2ListPages(
  getPage: (token: string | undefined) => Promise<string>,
  prefix = "",
  maxPages = MAX_PAGES,
): AsyncGenerator<R2ListPage["objects"]> {
  const tokens = new Set<string>();
  const keys = new Set<string>();
  let token: string | undefined;
  for (let page = 0; page < maxPages; page++) {
    const { objects, token: next } = parseR2ListPage(
      await getPage(token),
      prefix,
    );
    for (const { key } of objects) {
      if (keys.has(key)) bad("a key comes twice");
      keys.add(key);
    }
    yield objects;
    if (next == null) return;
    if (tokens.has(next)) bad("a page comes twice");
    tokens.add(next);
    token = next;
  }
  bad("it has no end");
}
