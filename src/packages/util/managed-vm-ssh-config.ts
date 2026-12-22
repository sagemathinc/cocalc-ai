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

/** The managed aliases in an SSH config, with the short id of the VM each one
 * reaches; null if the config defines the alias more than once, so that which
 * entry SSH uses depends on more than the managed one. */
export function managedVmAliases(content: string): Map<string, string | null> {
  const managed = new Map<string, string>();
  const definitions = new Map<string, number>();
  let shortId: string | undefined;
  for (const line of content.split("\n")) {
    const marker = line.match(
      /^# (>>>|<<<) cocalc managed vm ([0-9a-f]{8}) (>>>|<<<)\s*$/,
    );
    if (marker) {
      shortId = marker[1] === ">>>" ? marker[2] : undefined;
      continue;
    }
    const host = line.match(/^\s*Host\s+(.+)$/i);
    if (!host) continue;
    for (const token of host[1].split("#", 1)[0].trim().split(/\s+/)) {
      const alias = token.toLowerCase();
      definitions.set(alias, (definitions.get(alias) ?? 0) + 1);
      if (shortId) managed.set(alias, shortId);
    }
  }
  return new Map(
    [...managed].map(([alias, id]) => [
      alias,
      definitions.get(alias) === 1 ? id : null,
    ]),
  );
}
