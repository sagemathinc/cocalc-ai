/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Which catalog image a new project gets when nobody chooses one. Shared by the
// pages and the server, so that both follow the same order.

import {
  isManagedRootfsImageName,
  type RootfsImageEntry,
} from "./rootfs-images";

export const ROOTFS_STANDARD_PROJECT_TAGS = [
  "preset:standard",
  "standard",
  "base",
  "cpu",
];

export function isNewProjectRootfsSelectable({
  entry,
  isGpu,
  isAdmin,
}: {
  entry: RootfsImageEntry;
  isGpu: boolean;
  isAdmin?: boolean;
}): boolean {
  if (entry.hidden || entry.blocked) return false;
  if (!isGpu && entry.gpu === true) return false;
  if (!isAdmin && !isManagedRootfsEntry(entry)) return false;
  return true;
}

export function isManagedRootfsEntry(entry: RootfsImageEntry): boolean {
  return !!entry.release_id || isManagedRootfsImageName(entry.image);
}

// A catalog image a site admin marks as the default for people with nothing
// else to go on (new users). Only official images count, and only admins can
// set onboarding: tags.
export const ROOTFS_TAG_NEW_PROJECT_DEFAULT = "onboarding:default";

function hasTag(entry: RootfsImageEntry, tag: string): boolean {
  return (entry.tags ?? []).some((t) => t.trim().toLowerCase() === tag);
}

function compareDefaultCandidates(
  a: RootfsImageEntry,
  b: RootfsImageEntry,
): number {
  return (
    Number(!!a.deprecated) - Number(!!b.deprecated) ||
    (b.priority ?? 0) - (a.priority ?? 0) ||
    (Date.parse(b.created ?? "") || 0) - (Date.parse(a.created ?? "") || 0) ||
    a.id.localeCompare(b.id)
  );
}

// The site's own choice for new projects, if it tagged an official image.
export function chooseTaggedProjectRootfs(
  images: RootfsImageEntry[],
): RootfsImageEntry | undefined {
  return images
    .filter(
      (entry) =>
        entry.official === true &&
        hasTag(entry, ROOTFS_TAG_NEW_PROJECT_DEFAULT),
    )
    .sort(compareDefaultCandidates)[0];
}

export function chooseAutomaticProjectRootfs({
  images,
  preferredImages = [],
}: {
  images: RootfsImageEntry[];
  preferredImages?: Array<string | undefined>;
}): RootfsImageEntry | undefined {
  const selectable = images.filter((entry) =>
    isNewProjectRootfsSelectable({ entry, isGpu: false, isAdmin: false }),
  );
  for (const preferredImage of preferredImages) {
    const image = preferredImage?.trim();
    if (!image) continue;
    const match = selectable.find((entry) => entry.image === image);
    if (match) return match;
  }
  const standardTags = ROOTFS_STANDARD_PROJECT_TAGS;
  return selectable.sort((a, b) => {
    const rank = (entry: RootfsImageEntry) => {
      const tags = (entry.tags ?? []).map((tag) => tag.trim().toLowerCase());
      const index = standardTags.findIndex((tag) => tags.includes(tag));
      return index < 0 ? standardTags.length : index;
    };
    return (
      Number(!!b.official) - Number(!!a.official) ||
      Number(!!a.deprecated) - Number(!!b.deprecated) ||
      rank(a) - rank(b) ||
      Number((a.slug || a.label).trim().toLowerCase() !== "standard") -
        Number((b.slug || b.label).trim().toLowerCase() !== "standard") ||
      (b.priority ?? 0) - (a.priority ?? 0) ||
      (Date.parse(b.created ?? "") || 0) - (Date.parse(a.created ?? "") || 0) ||
      a.id.localeCompare(b.id)
    );
  })[0];
}

// The image the server fills in for a project created without one. Nobody sees
// this choice being made, so it is stricter than the pages: only official,
// released images that anybody may select now. In order: the site's tagged
// image, the site's configured default, the order of the pages.
export function chooseServerProjectRootfs({
  images,
  siteDefault,
}: {
  images: RootfsImageEntry[];
  siteDefault?: string;
}): RootfsImageEntry | undefined {
  const usable = images.filter(
    (entry) =>
      entry.official === true &&
      !!entry.release_id &&
      !entry.deprecated &&
      isNewProjectRootfsSelectable({ entry, isGpu: false, isAdmin: false }),
  );
  return (
    chooseTaggedProjectRootfs(usable) ??
    chooseAutomaticProjectRootfs({
      images: usable,
      preferredImages: [siteDefault],
    })
  );
}
