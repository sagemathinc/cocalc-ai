/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { useEffect } from "react";

import { getSiteName, type PublicConfig, PublicSectionShell } from "../common";
import { isIncludedAiEnabled } from "@cocalc/util/ai/included-ai";
import PricingPage from "./page";

export default function PublicPricingApp({
  config,
}: {
  config?: PublicConfig;
}) {
  const siteName = getSiteName(config);
  const title = `Choose Your ${siteName} Membership`;

  useEffect(() => {
    document.title = title;
  }, [title]);

  return (
    <PublicSectionShell active="pricing" config={config} title={title}>
      <PricingPage
        cocalcProduct={config?.cocalc_product}
        helpEmail={config?.help_email}
        includedAi={isIncludedAiEnabled(config?.site_funded_codex_enabled)}
        isAuthenticated={!!config?.is_authenticated}
        zendesk={!!config?.zendesk}
      />
    </PublicSectionShell>
  );
}
