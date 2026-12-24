/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

import type { Router } from "express";

import { isValidUUID } from "@cocalc/util/misc";

// The parts of a decoded path, with "." and ".." resolved.
function pathParts(path: string): string[] {
  const parts: string[] = [];
  for (const part of path.split("/")) {
    if (part === "..") parts.pop();
    else if (part && part !== ".") parts.push(part);
  }
  return parts;
}

const encodeParts = (parts: string[]) =>
  parts.map(encodeURIComponent).join("/");

// The conversation of /essential/projects/<id>/codex/chat?path=...&thread=...,
// as the end of a link to its chat file in the full app.
function conversation(query: Record<string, unknown>): string | undefined {
  // (already decoded; a list if given twice)
  const { path, thread } = query;
  if (
    typeof path !== "string" ||
    typeof thread !== "string" ||
    !path.endsWith(".chat") ||
    !/^[\w-]{1,200}$/.test(thread)
  ) {
    return;
  }
  return `${encodeParts(pathParts(path))}#thread=${thread}`;
}

// Where a link to the former light interface goes in the full app: a file or
// folder, a conversation and the settings of a project to the same one, its docs
// to the docs, everything else to the list of projects.  Always a path of this
// site.  (Its oldest links, /static/ultralite.html#/..., have the page in the
// fragment, which the server doesn't get.)
export function essentialRedirect(
  path: string,
  basePath: string,
  query: Record<string, unknown> = {},
): string {
  const base = basePath.replace(/\/+$/, "");
  let parts: string[] = [];
  try {
    parts = pathParts(decodeURIComponent(path));
  } catch {
    // not a link we made
  }
  const [root, kind, ...rest] = parts;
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
  const project = `${base}/projects/${project_id}`;
  if (page === "settings") return `${project}/settings`;
  const files = `${project}/files/`;
  if (page === "codex" && file[0] === "chat") {
    return `${files}${conversation(query) ?? ""}`;
  }
  if (page !== "files" || file.length == 0) return files;
  return `${files}${encodeParts(file)}${path.endsWith("/") ? "/" : ""}`;
}

export default function initEssentialRedirect(
  router: Router,
  basePath: string,
): void {
  router.get(
    ["/static/ultralite.html", /^\/essential(?:\/.*)?$/],
    (req, res) => {
      res.redirect(302, essentialRedirect(req.path, basePath, req.query));
    },
  );
}
