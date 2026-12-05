/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

/** project-host's env files (project-host.env, project-host.local.env), as
 * its daemon reads them: every line trimmed; comments and lines without "="
 * skipped; the key and the value trimmed; one pair of outer quotes removed;
 * the last assignment wins. bootstrap.py's project-exec helper reads the
 * runtime uid mode with the same rules (a shared test table). */
export function parseEnvFile(content: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const rawLine of content.split("\n")) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    const eq = line.indexOf("=");
    if (eq === -1) {
      continue;
    }
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

export const RUNTIME_UID_MODE_KEY = "COCALC_PROJECT_RUNTIME_UID_MODE";

// A line that mentions the mode key must be printable ASCII (tab and CR
// allowed): otherwise trimming rules (JavaScript's String.trim strips Unicode
// whitespace, the helper's awk does not) could read it differently.
const MODE_LINE = /^[\t\r\x20-\x7e]*$/;

/**
 * The runtime uid mode as set in the env files, in order (later wins):
 * undefined if no file sets it, and "invalid" if a file can't be read
 * (undefined in contents) or a line mentioning the key breaks the closed
 * rule above. project-host takes the mode ONLY from here (never from its
 * inherited environment), and bootstrap.py's project-exec helper applies the
 * same rules, refusing where this says "invalid".
 */
export function runtimeUidModeFromEnvFiles(
  contents: (string | null | undefined)[],
): string | undefined {
  let value: string | undefined;
  for (const content of contents) {
    if (content === null) continue; // absent
    if (content === undefined) return "invalid"; // unreadable
    for (const line of content.split("\n")) {
      if (line.includes(RUNTIME_UID_MODE_KEY) && !MODE_LINE.test(line))
        return "invalid";
    }
    const parsed = parseEnvFile(content);
    if (Object.prototype.hasOwnProperty.call(parsed, RUNTIME_UID_MODE_KEY))
      value = parsed[RUNTIME_UID_MODE_KEY];
  }
  return value;
}
