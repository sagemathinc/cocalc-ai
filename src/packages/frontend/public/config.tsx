/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { ReactNode } from "react";
import { createContext, useContext } from "react";

import type { DocsAccess } from "@cocalc/docs";
import { appBasePath } from "@cocalc/frontend/customize/app-base-path";
import type { EmailAuthenticationMode } from "@cocalc/util/auth/email-auth";
import { SITE_NAME } from "@cocalc/util/theme";
import type { SignupEmailDomainPublicPolicy } from "@cocalc/util/accounts/signup-email-domain-policy";
import type { PassportStrategyFrontend } from "@cocalc/util/types/passport-types";
import { joinUrlPath } from "@cocalc/util/url-path";
import {
  COCALC_AI_SIGN_UP_LABEL,
  isCanonicalPublicSiteHost,
  isCocalcAiLaunchpad,
  PUBLIC_SIGN_UP_LABEL,
} from "@cocalc/util/public-site-policy";
import {
  getExternalPoliciesUrl,
  getPublicPolicyPages,
  type PublicPolicyPages,
} from "@cocalc/util/public-site-metadata";

// Policy-page gating is shared with the server-side metadata/sitemap code.
export {
  getExternalPoliciesUrl,
  getPublicPolicyPages,
  type PublicPolicyPages,
} from "@cocalc/util/public-site-metadata";

export interface PublicConfig {
  openai_disabled?: boolean;
  account_display_name?: string;
  account_email_address?: string;
  account_email_address_verified?: boolean;
  account_creation_email_instructions?: string;
  account_id?: string;
  cocalc_product?: string;
  compute_vm_enabled?: boolean;
  site_funded_claude_enabled?: boolean;
  site_funded_codex_enabled?: boolean;
  cookie_banner_enabled?: boolean;
  cookie_banner_text?: string;
  dns?: string;
  email_enabled?: boolean;
  email_authentication_mode?: EmailAuthenticationMode;
  verify_emails?: boolean;
  help_email?: string;
  imprint?: string;
  is_admin?: boolean;
  is_authenticated?: boolean;
  is_launchpad?: boolean;
  logo_square?: string;
  on_cocalc_com?: boolean;
  policies?: string;
  policy_pages?: PublicPolicyPages;
  site_name?: string;
  status_page_url?: string;
  sign_in_email_instructions?: string;
  signup_email_domain_public_policy?: SignupEmailDomainPublicPolicy;
  strategies?: PassportStrategyFrontend[];
  terms_of_service_url?: string;
  zendesk?: boolean;
}

const PublicConfigContext = createContext<PublicConfig | undefined>(undefined);
export const COCALC_WORDMARK_BLACK_URL = joinUrlPath(
  appBasePath,
  "webapp/cocalc-font-black.svg",
);
export const COCALC_WORDMARK_WHITE_URL = joinUrlPath(
  appBasePath,
  "webapp/cocalc-font-white.svg",
);

export function PublicConfigProvider({
  children,
  config,
}: {
  children: ReactNode;
  config?: PublicConfig;
}) {
  return (
    <PublicConfigContext.Provider value={config}>
      {children}
    </PublicConfigContext.Provider>
  );
}

export function usePublicConfig(): PublicConfig | undefined {
  return useContext(PublicConfigContext);
}

export function getSiteName(config?: PublicConfig): string {
  return config?.site_name ?? SITE_NAME;
}

function hasCustomPublicLogo(config?: PublicConfig): boolean {
  return !!config?.logo_square?.trim();
}

function usesDefaultLaunchpadPublicBrand(config?: PublicConfig): boolean {
  return (
    !hasCustomPublicLogo(config) &&
    config?.site_name === "CoCalc Launchpad" &&
    (config.cocalc_product === "launchpad" || config.is_launchpad === true)
  );
}

export function getPublicMarketingConfig(
  config?: PublicConfig,
): PublicConfig | undefined {
  if (!usesDefaultLaunchpadPublicBrand(config)) return config;
  return {
    ...config,
    policy_pages:
      config?.policy_pages === "custom" ||
      config?.policy_pages === "sagemathinc"
        ? config.policy_pages
        : "sagemathinc",
    site_name: SITE_NAME,
  };
}

export function getPublicMarketingSiteName(config?: PublicConfig): string {
  return getSiteName(getPublicMarketingConfig(config));
}

export function getLogoSquare(config?: PublicConfig): string {
  return (
    config?.logo_square?.trim() ||
    joinUrlPath(appBasePath, "webapp/favicon.ico")
  );
}

export function usesDefaultCoCalcBranding(config?: PublicConfig): boolean {
  return !config?.logo_square?.trim() && getSiteName(config) === SITE_NAME;
}

export function publicPoliciesUseBuiltin(config?: PublicConfig): boolean {
  return getPublicPolicyPages(config) === "sagemathinc";
}

export function publicPoliciesUseCustom(config?: PublicConfig): boolean {
  return getPublicPolicyPages(config) === "custom";
}

export function arePublicPoliciesVisible(config?: PublicConfig): boolean {
  return (
    getExternalPoliciesUrl(config) != null ||
    getPublicPolicyPages(config) !== "none"
  );
}

export function isCocalcAiPublicSite(config?: PublicConfig): boolean {
  if (config?.dns?.trim()) return isCanonicalPublicSiteHost(config.dns);
  if (typeof window === "undefined") return false;
  return isCanonicalPublicSiteHost(window.location.hostname);
}

// isCocalcAiLaunchpad, the crawler fallback's rule, for the browser. Until
// /customize returns the product, the host alone decides, so copy that names
// CoCalc.ai does not change on cocalc.ai when the configuration arrives.
export function isCocalcAiLaunchpadSite(config?: PublicConfig): boolean {
  return config?.cocalc_product
    ? isCocalcAiLaunchpad(config)
    : isCocalcAiPublicSite(config);
}

// The sign-up link for signed-out visitors, where a page has no label of its
// own: "Start on CoCalc.ai" on cocalc.ai, and the default label elsewhere.
export function getPublicSignUpLabel(config?: PublicConfig): string {
  return isCocalcAiLaunchpadSite(config)
    ? COCALC_AI_SIGN_UP_LABEL
    : PUBLIC_SIGN_UP_LABEL;
}

export function getPublicDocsAccess(config?: PublicConfig): DocsAccess {
  return {
    features: [
      ...(config?.compute_vm_enabled === true ? ["compute-vms" as const] : []),
      ...(config?.site_funded_claude_enabled === true
        ? ["site-funded-claude" as const]
        : []),
    ],
    includeAdmin: config?.is_admin === true,
    includeSignedIn:
      config?.is_authenticated === true || config?.is_admin === true,
    product: config?.cocalc_product === "plus" ? "plus" : undefined,
    siteProfile: isCocalcAiPublicSite(config) ? "cocalc-ai" : undefined,
  };
}
