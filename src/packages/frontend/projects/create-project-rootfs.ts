import type { RootfsImageEntry } from "@cocalc/util/rootfs-images";
import {
  chooseTaggedProjectRootfs,
  isManagedRootfsEntry,
  isNewProjectRootfsSelectable,
} from "@cocalc/util/rootfs-project-default";

export {
  chooseAutomaticProjectRootfs,
  isNewProjectRootfsSelectable,
} from "@cocalc/util/rootfs-project-default";

// Why an image was chosen for a new project, shown next to it.
export type ProjectImageReason =
  | { kind: "account" }
  | { kind: "recent"; project_id: string; title: string }
  | { kind: "site" }
  | { kind: "only" };

export type RecentProjectImage = {
  project_id: string;
  title: string;
  image_id?: string;
  image?: string;
};

// The image a new project starts with, only from real signals, in order:
// your own default, the image of the project you used most recently, the
// site's tagged default for new users, or the only image there is. Never the
// first catalog entry or a minimal base: with no signal the user chooses.
export function chooseDefaultProjectImage({
  images,
  isGpu,
  isAdmin,
  accountDefault,
  recent = [],
  latestVersion = (entry) => entry,
}: {
  // Already limited to the images the picker offers (e.g. the project mode).
  images: RootfsImageEntry[];
  isGpu: boolean;
  isAdmin?: boolean;
  accountDefault?: string;
  // Projects ordered by when *you* last used them, most recent first.
  recent?: RecentProjectImage[];
  // The newest version of an image, so an old project does not pin an old one.
  latestVersion?: (entry: RootfsImageEntry) => RootfsImageEntry;
}): { entry: RootfsImageEntry; reason: ProjectImageReason } | undefined {
  const selectable = images.filter((entry) =>
    isNewProjectRootfsSelectable({ entry, isGpu, isAdmin }),
  );
  const managed = selectable.filter(isManagedRootfsEntry);
  // A raw OCI image (admins only) never wins over the managed catalog.
  const pool = managed.length > 0 ? managed : selectable;
  const find = (image?: string, id?: string) => {
    const wantImage = `${image ?? ""}`.trim();
    const wantId = `${id ?? ""}`.trim();
    if (!wantImage && !wantId) return undefined;
    return pool.find(
      (entry) =>
        (wantId && entry.id === wantId) ||
        (wantImage && entry.image === wantImage),
    );
  };
  const newest = (entry: RootfsImageEntry) => {
    const latest = latestVersion(entry);
    return pool.some((candidate) => candidate.id === latest.id)
      ? latest
      : entry;
  };

  const account = find(accountDefault, accountDefault);
  if (account) return { entry: account, reason: { kind: "account" } };

  for (const project of recent) {
    const entry = find(project.image, project.image_id);
    if (entry) {
      return {
        entry: newest(entry),
        reason: {
          kind: "recent",
          project_id: project.project_id,
          title: project.title,
        },
      };
    }
  }

  const site = chooseTaggedProjectRootfs(pool);
  if (site) return { entry: site, reason: { kind: "site" } };

  if (pool.length === 1) return { entry: pool[0], reason: { kind: "only" } };
  return undefined;
}

export function describeProjectImageReason(
  reason?: ProjectImageReason,
): string | undefined {
  switch (reason?.kind) {
    case "account":
      return "your default image";
    case "recent":
      return `as in your project "${reason.title}"`;
    case "site":
      return "recommended for new projects";
    case "only":
      return undefined;
    default:
      return undefined;
  }
}
