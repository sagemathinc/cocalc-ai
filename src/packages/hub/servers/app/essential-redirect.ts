/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

import { isValidUUID } from "@cocalc/util/misc";

// The segments of a path, decoded and with "." and ".." resolved; undefined if
// it can't be decoded.
function pathSegments(path: string): string[] | undefined {
  let decoded: string[];
  try {
    decoded = path.split("/").map(decodeURIComponent);
  } catch {
    return;
  }
  const segments: string[] = [];
  for (const segment of decoded.join("/").split(/[/\\]/)) {
    if (segment === "..") segments.pop();
    else if (segment && segment !== ".") segments.push(segment);
  }
  return segments;
}

// Where a link to the former light interface goes in the full app: a file or
// folder of a project to the same one, its docs to the docs, everything else to
// the list of projects.  Always a path of this site.  (Its oldest links,
// /static/ultralite.html#/..., have the page in the fragment, which the server
// doesn't get.)
export function essentialRedirect(path: string, basePath: string): string {
  const base = basePath.replace(/\/+$/, "");
  const directory = path.endsWith("/");
  const [root, kind, ...rest] = pathSegments(path) ?? [];
  if (root === "essential" && kind === "docs") {
    return [`${base}/docs`, ...rest.map(encodeURIComponent)].join("/");
  }
  const [project_id, page, ...file] = rest;
  if (
    root !== "essential" ||
    kind !== "projects" ||
    !project_id ||
    !isValidUUID(project_id)
  ) {
    return `${base}/projects`;
  }
  const files = `${base}/projects/${project_id}/files/`;
  if (page !== "files" || file.length == 0) return files;
  return `${files}${file.map(encodeURIComponent).join("/")}${directory ? "/" : ""}`;
}
