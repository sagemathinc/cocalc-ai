/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */
import { releaseApprovalApi } from "@cocalc/server/release-approvals/index";

export const { create, consume, revoke, get, list } = releaseApprovalApi;
