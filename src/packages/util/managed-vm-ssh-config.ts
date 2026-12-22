/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// How a project's ~/.ssh/config marks the entries that CoCalc manages, one
// per VM the project can SSH to. The project writes them; the frontend reads
// which VM an SSH alias is, as VM names are only unique per owner.

export function managedVmShortId(vmId: string): string {
  return vmId.replace(/-/g, "").slice(0, 8).toLowerCase();
}

export function managedVmMarkers(vmId: string): { start: string; end: string } {
  const shortId = managedVmShortId(vmId);
  return {
    start: `# >>> cocalc managed vm ${shortId} >>>`,
    end: `# <<< cocalc managed vm ${shortId} <<<`,
  };
}

/** Whether a "Host" line's patterns (with * and ?, and ! for exceptions)
 * include an alias. */
function hostPatternsMatch(patterns: string[], alias: string): boolean {
  let matches = false;
  for (const pattern of patterns) {
    const glob = pattern
      .replace(/^!/, "")
      .replace(/[.+^${}()|[\]\\]/g, "\\$&")
      .replace(/\*/g, ".*")
      .replace(/\?/g, ".");
    if (!new RegExp(`^${glob}$`, "i").test(alias)) continue;
    if (pattern.startsWith("!")) return false;
    matches = true;
  }
  return matches;
}

/** The managed aliases in an SSH config, with the short id of the VM each one
 * reaches; null if that can't be told: the config defines the alias more than
 * once, or sets HostName before its entry in a block that applies to it (SSH
 * uses the first) or may (Match). Included files are not looked at. */
export function managedVmAliases(content: string): Map<string, string | null> {
  const managed = new Map<string, string>();
  const definitions = new Map<string, number>();
  const redirected = new Set<string>();
  // the patterns of blocks so far that set HostName; undefined: any host
  const hostNames: (string[] | undefined)[] = [];
  let shortId: string | undefined;
  // (lines before the first Host or Match apply to all hosts)
  let block: string[] | undefined;
  for (const line of content.split("\n")) {
    const marker = line.match(
      /^# (>>>|<<<) cocalc managed vm ([0-9a-f]{8}) (>>>|<<<)\s*$/,
    );
    if (marker) {
      shortId = marker[1] === ">>>" ? marker[2] : undefined;
      continue;
    }
    const option = line.match(/^\s*([a-z]+)(?:\s*=\s*|\s+)(.+)$/i);
    const name = option?.[1].toLowerCase();
    if (name === "hostname") hostNames.push(block);
    else if (name === "match") block = undefined;
    if (name !== "host") continue;
    block = option![2].split("#", 1)[0].trim().split(/\s+/);
    for (const token of block) {
      const alias = token.toLowerCase();
      definitions.set(alias, (definitions.get(alias) ?? 0) + 1);
      if (!shortId) continue;
      managed.set(alias, shortId);
      if (hostNames.some((p) => p == null || hostPatternsMatch(p, alias))) {
        redirected.add(alias);
      }
    }
  }
  return new Map(
    [...managed].map(([alias, id]) => [
      alias,
      definitions.get(alias) === 1 && !redirected.has(alias) ? id : null,
    ]),
  );
}
