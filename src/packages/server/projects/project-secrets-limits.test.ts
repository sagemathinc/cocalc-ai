/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { MAX_PAYLOAD } from "@cocalc/conat/core/constants";
import {
  PROJECT_SECRET_NAME_MAX_LENGTH,
  PROJECT_SECRET_VALUE_MAX_BYTES,
  PROJECT_SECRETS_MAX_COUNT,
} from "@cocalc/util/project-secrets-constants";

describe("project secret limits", () => {
  it("allows 50 secrets per project", () => {
    expect(PROJECT_SECRETS_MAX_COUNT).toBe(50);
  });

  it("keeps a full project's secrets well inside one conat message", () => {
    // getProjectSecretsForRuntime and the inter-bay copy export send every
    // secret of a project in a single response; leave at least half of
    // MAX_PAYLOAD for names, encoding and framing.
    const worstCase =
      PROJECT_SECRETS_MAX_COUNT *
      (PROJECT_SECRET_VALUE_MAX_BYTES + PROJECT_SECRET_NAME_MAX_LENGTH);
    expect(worstCase).toBeLessThan(MAX_PAYLOAD / 2);
  });
});
