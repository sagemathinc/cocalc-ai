/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import getLogger from "@cocalc/backend/logger";
import { getServerSettings } from "@cocalc/database/settings/server-settings";
import { getMembershipRuntimeSchedulingForAccount } from "@cocalc/server/membership/project-defaults";
import { membershipAllowsProjectNetwork } from "@cocalc/server/membership/project-network";
import { listVisibleRootfsImages } from "@cocalc/server/rootfs/catalog";
import type { CourseInfo } from "@cocalc/util/db-schema/projects";
import { chooseServerProjectRootfs } from "@cocalc/util/rootfs-project-default";
import { resolveRuntimeSponsorAccountId } from "./runtime-sponsor";

const logger = getLogger("server:projects:default-rootfs");

type NewProject = {
  users: Record<string, { group: "owner" | "collaborator" }> | null;
  course: CourseInfo | null;
};

// Decided as at the start of the project (projects/control/base.ts): by the
// membership of the account the project runs on.
async function newProjectHasNetwork({
  users,
  course,
}: NewProject): Promise<boolean> {
  if (course?.type === "student") {
    // Such a project runs on the student's membership as soon as the student
    // has joined, which isn't known yet. The caller names the student, so the
    // answer must not depend on that account either.
    return false;
  }
  return membershipAllowsProjectNetwork(
    await getMembershipRuntimeSchedulingForAccount(
      resolveRuntimeSponsorAccountId({ users, course }),
    ),
  );
}

// The plain default image lacks packages that the project installs at its
// first start. Without internet access it can't, so a project like that needs
// an image that has them. With internet access the plain image stays the
// default: RootFS builds without a base rely on it.
//
// Never fails: without an answer the project is created as before.
export async function getDefaultRootfsWithoutNetwork(
  project: NewProject,
): Promise<{ image: string; image_id: string } | null> {
  try {
    if (await newProjectHasNetwork(project)) return null;
    const [{ images }, settings] = await Promise.all([
      listVisibleRootfsImages(),
      getServerSettings(),
    ]);
    const entry = chooseServerProjectRootfs({
      images,
      siteDefault: settings.project_rootfs_default_image,
    });
    if (entry) return { image: entry.image, image_id: entry.id };
    logger.warn("no usable image for a new project without internet access");
  } catch (err) {
    logger.warn("unable to choose an image for a new project", {
      err: `${err}`,
    });
  }
  return null;
}
