/*
 *  This file is part of CoCalc: Copyright © 2020 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import {
  Button,
  Card,
  Flex,
  Grid,
  Menu,
  Select,
  Typography,
  type MenuProps,
} from "antd";
import { useState, type ReactNode } from "react";

import { useActions } from "@cocalc/frontend/app-framework";
import { Icon, Title, type IconName } from "@cocalc/frontend/components";
import { cocalc_setup_profile } from "@cocalc/frontend/components/constants";
import { set_url_with_search } from "@cocalc/frontend/history";
import { COLORS } from "@cocalc/util/theme";
import { UI_COLORS } from "@cocalc/util/appearance-palette";
import { useAppearance } from "@cocalc/frontend/appearance/use-appearance";
import { HostMonitoringKeys } from "./host-monitoring-keys";
import { RegistrationToken } from "./registration-token";
import { RevenueAnalyticsAdmin } from "./revenue-analytics";
import { MembershipTiers } from "./membership-tiers";
import SiteSettings from "./site-settings";
import { UserSearch } from "./users/user-search";
import { SoftwareLicensesAdmin } from "./software-licenses";
import { RootfsAdmin } from "./rootfs";
import { NewsAdminPage } from "./news/page";
import { BayOpsAdmin } from "./bay-ops";
import { ManagedEgressAdminOverview } from "./managed-egress-overview";
import { ManagedCpuAdminOverview } from "./managed-cpu-overview";
import { ProjectBackupShardsAdmin } from "./project-backup-shards";
import { SsoAdmin } from "./sso";
import { SiteSetupAdmin, SiteSetupBanner } from "./site-setup";
import { SiteLicenseClaimsAdmin } from "./site-license-claims";
import { SiteLicensesAdmin } from "./site-licenses";
import { AdminPurchaseAdmin } from "./admin-purchase";
import { UsageStatistics } from "./stats/page";
import { AdminDataExplorer } from "./admin-data-explorer";
import { RetentionAdminOverview } from "./retention-overview";
import { ActiveUsersMapAdmin } from "./active-users-map";
import { ReceivablesAdmin } from "./receivables";
import { CustomersAdmin } from "./customers";
import { ReleasesAdmin } from "./releases";
import {
  getAdminUrlPath,
  normalizeAdminRoute,
  type AdminRoute,
  type AdminSection,
} from "./routing";

const { Text } = Typography;
const { useBreakpoint } = Grid;
const IS_STAR_SETUP_PROFILE = cocalc_setup_profile === "star";
const NEWS_MENU_KEY = "news";
const OVERVIEW_MENU_KEY = "overview";
const STAR_HIDDEN_ADMIN_SECTIONS = new Set<string>([
  "managed-cpu",
  "managed-egress",
  "bay-ops",
  "project-backup-shards",
  "software-licenses",
  "sso",
  "admin-purchase",
  "site-licenses",
  "customers",
  "receivables",
]);

type AdminMenuKey =
  | AdminSection
  | typeof NEWS_MENU_KEY
  | typeof OVERVIEW_MENU_KEY;

interface AdminSectionDefinition {
  component: () => ReactNode;
  description: string;
  group?: AdminGroupKey;
  icon: IconName;
  key: AdminSection;
  pageDescription?: string | null;
  pageTitle?: string;
  title: string;
}

interface AdminNavigationItem {
  description: string;
  group?: AdminGroupKey;
  icon: IconName;
  key: AdminMenuKey;
  title: string;
}

type AdminGroupKey =
  | "launch"
  | "operations"
  | "access"
  | "content"
  | "commercial";

const ADMIN_GROUPS: Record<AdminGroupKey, { icon: IconName; title: string }> = {
  launch: { icon: "check-square", title: "Launch Readiness" },
  operations: { icon: "server", title: "Operations" },
  access: { icon: "sign-in", title: "Access & Identity" },
  content: { icon: "file-alt", title: "Content" },
  commercial: { icon: "shopping-cart", title: "Commercial" },
};
const ADMIN_GROUP_KEYS = Object.keys(ADMIN_GROUPS) as AdminGroupKey[];
const ADMIN_GROUP_KEY_SET = new Set<string>(ADMIN_GROUP_KEYS);
const ADMIN_MENU_ORDER: readonly (AdminMenuKey | AdminGroupKey)[] = [
  "user-search",
  "launch",
  "operations",
  "access",
  "content",
  "commercial",
];

export function AdminPage({
  route = { kind: "index" },
}: {
  route?: AdminRoute;
}) {
  route = normalizeAdminRoute(route);
  const { resolved } = useAppearance();
  const navBackground =
    resolved === "dark" ? UI_COLORS.surface : COLORS.YELL_LLL;
  const screens = useBreakpoint();
  const isMobile = !screens.md;
  const pageActions = useActions("page");
  const [navCollapsed, setNavCollapsed] = useState(false);
  const [manualOpenKeys, setManualOpenKeys] = useState<string[] | undefined>();

  function navigate(nextRoute: AdminRoute, search = "") {
    pageActions.set_active_tab("admin", false);
    pageActions.setState({ admin_route: nextRoute });
    set_url_with_search(getAdminUrlPath(nextRoute), search);
  }

  function navigateToSection(section: AdminSection) {
    navigate({ kind: "index", section });
  }

  function navigateToReceivable(id: string) {
    navigate({ kind: "receivables-detail", id });
  }

  function navigateToCustomer(id: string) {
    navigate({ kind: "customer-detail", id });
  }

  function navigateToSiteLicense(id: string) {
    navigate({ kind: "site-license-detail", id });
  }

  function navigateToRelease(number: number) {
    navigate({ kind: "release-detail", number });
  }

  function navigateToNewReceivable() {
    navigate({ kind: "receivables-create" });
  }

  function openSetup() {
    navigateToSection("site-setup");
  }

  const sections = getAdminSections({
    closeSiteSettings: () => navigate({ kind: "index" }),
    navigateToNewReceivable,
    navigateToReceivable,
    navigateToCustomer,
    navigateToSiteLicense,
    navigateToRelease,
    navigateToSection,
  }).filter(
    (section) =>
      !(IS_STAR_SETUP_PROFILE && STAR_HIDDEN_ADMIN_SECTIONS.has(section.key)),
  );
  const sectionByKey = new Map(
    sections.map((section) => [section.key, section]),
  );
  const navigationItems = getNavigationItems(sections);
  const navItemByKey = new Map(navigationItems.map((item) => [item.key, item]));
  const activeMenuKey = getActiveMenuKey(route);
  const activeNavItem = navItemByKey.get(activeMenuKey);
  const activeGroupKey =
    activeNavItem?.group == null ? undefined : activeNavItem.group;
  const activeSectionKey =
    route.kind === "customer-detail"
      ? "customers"
      : route.kind === "site-license-detail"
        ? "site-licenses"
        : route.kind === "release-detail"
          ? "releases"
          : route.kind === "receivables-detail" ||
              route.kind === "receivables-create"
            ? "receivables"
            : route.kind === "index"
              ? route.section
              : undefined;
  const activeSection = activeSectionKey
    ? sectionByKey.get(activeSectionKey)
    : undefined;
  const menuOpenKeys =
    manualOpenKeys ?? (activeGroupKey == null ? [] : [activeGroupKey]);
  const title =
    activeMenuKey === OVERVIEW_MENU_KEY
      ? "Administration"
      : (activeSection?.pageTitle ?? activeNavItem?.title ?? "Administration");
  const description =
    activeSection?.pageDescription === undefined
      ? activeNavItem?.description
      : activeSection.pageDescription;
  const showSetupBanner = !(
    route.kind === "index" && route.section === "site-setup"
  );

  function renderMenuLabel(icon: IconName, title: string) {
    return (
      <span
        style={{
          alignItems: "center",
          display: "inline-flex",
          gap: navCollapsed ? 0 : 8,
        }}
      >
        <Icon name={icon} style={{ lineHeight: 1 }} /> {!navCollapsed && title}
      </span>
    );
  }

  function renderMenuItems(): MenuProps["items"] {
    const renderedItemKeys = new Set<string>();
    const renderedGroupKeys = new Set<string>();
    const topLevelItemByKey = new Map(
      navigationItems
        .filter((item) => item.key !== OVERVIEW_MENU_KEY && item.group == null)
        .map((item) => [item.key, item]),
    );

    function renderLeafMenuItem(item: AdminNavigationItem) {
      renderedItemKeys.add(item.key);
      return {
        key: item.key,
        label: renderMenuLabel(item.icon, item.title),
      };
    }

    function renderGroupItem(groupKey: AdminGroupKey) {
      renderedGroupKeys.add(groupKey);
      const children = navigationItems
        .filter((item) => item.group === groupKey)
        .map(renderLeafMenuItem);
      if (children.length === 0) {
        return null;
      }
      return {
        key: groupKey,
        label: renderMenuLabel(
          ADMIN_GROUPS[groupKey].icon,
          ADMIN_GROUPS[groupKey].title,
        ),
        children,
      };
    }

    const items: MenuProps["items"] = [];
    for (const key of ADMIN_MENU_ORDER) {
      if (isAdminGroupKey(key)) {
        const groupItem = renderGroupItem(key);
        if (groupItem != null) {
          items.push(groupItem);
        }
        continue;
      }
      const item = topLevelItemByKey.get(key);
      if (item != null) {
        items.push(renderLeafMenuItem(item));
      }
    }
    for (const item of navigationItems) {
      if (
        item.key !== OVERVIEW_MENU_KEY &&
        item.group == null &&
        !renderedItemKeys.has(item.key)
      ) {
        items.push(renderLeafMenuItem(item));
      }
    }
    for (const groupKey of ADMIN_GROUP_KEYS) {
      if (!renderedGroupKeys.has(groupKey)) {
        const groupItem = renderGroupItem(groupKey);
        if (groupItem != null) {
          items.push(groupItem);
        }
      }
    }
    return items;
  }

  function renderMobileOptions() {
    return [
      {
        value: OVERVIEW_MENU_KEY,
        label: "Overview",
      },
      ...getOrderedNavigationItems(navigationItems).map((item) => ({
        value: item.key,
        label:
          item.group == null
            ? item.title
            : `${ADMIN_GROUPS[item.group].title}: ${item.title}`,
      })),
    ];
  }

  function handleSelect(key: string) {
    if (key === OVERVIEW_MENU_KEY) {
      navigate({ kind: "index" });
      return;
    }
    if (key === NEWS_MENU_KEY) {
      navigate({ kind: "news-list" });
      return;
    }
    if (sectionByKey.has(key as AdminSection)) {
      navigateToSection(key as AdminSection);
    }
  }

  function renderActiveContent() {
    if (route.kind === "customer-detail") {
      return (
        <CustomersAdmin
          customerId={route.id}
          onBack={() => navigateToSection("customers")}
          onOpenCustomer={navigateToCustomer}
        />
      );
    }
    if (route.kind === "receivables-detail") {
      return (
        <ReceivablesAdmin
          orderId={route.id}
          onBack={() => navigateToSection("receivables")}
          onCreateOrder={navigateToNewReceivable}
          onOpenCustomer={navigateToCustomer}
          onOpenOrder={navigateToReceivable}
        />
      );
    }
    if (route.kind === "receivables-create") {
      return (
        <ReceivablesAdmin
          creating
          onBack={() => navigateToSection("receivables")}
          onCreateOrder={navigateToNewReceivable}
          onOpenCustomer={navigateToCustomer}
          onOpenOrder={navigateToReceivable}
        />
      );
    }
    if (route.kind === "site-license-detail") {
      return (
        <SiteLicensesAdmin
          siteLicenseId={route.id}
          onOpenSiteLicense={navigateToSiteLicense}
          onCloseSiteLicense={() => navigateToSection("site-licenses")}
        />
      );
    }
    if (route.kind === "release-detail") {
      return (
        <ReleasesAdmin
          releaseNumber={route.number}
          onOpenRelease={navigateToRelease}
          onCloseRelease={() => navigateToSection("releases")}
        />
      );
    }
    if (route.kind !== "index") {
      return <NewsAdminPage route={route} />;
    }
    if (route.section == null) {
      return (
        <AdminOverview
          sections={navigationItems}
          onNavigate={(key) => handleSelect(key)}
        />
      );
    }
    const section = sectionByKey.get(route.section);
    return section?.component();
  }

  return (
    <div className="smc-vfill" style={{ flexDirection: "row" }}>
      {!isMobile && (
        <div
          style={{
            background: navBackground,
            borderRight: `1px solid ${UI_COLORS.border}`,
            display: "flex",
            flexDirection: "column",
          }}
        >
          <Button
            block
            type="text"
            style={{
              borderRadius: 0,
              color: UI_COLORS.secondary,
              height: "44px",
              justifyContent: navCollapsed ? "center" : "flex-start",
              paddingLeft: navCollapsed ? 0 : "24px",
              textAlign: "left",
            }}
            icon={<Icon name="gears" />}
            onClick={() => navigate({ kind: "index" })}
          >
            {navCollapsed ? "" : "Admin"}
          </Button>
          <Menu
            className={
              navCollapsed ? "account-menu-inline-collapsed" : undefined
            }
            mode="inline"
            items={renderMenuItems()}
            onClick={(e) => handleSelect(e.key)}
            openKeys={menuOpenKeys}
            onOpenChange={setManualOpenKeys}
            selectedKeys={
              activeGroupKey ? [activeGroupKey, activeMenuKey] : [activeMenuKey]
            }
            inlineIndent={navCollapsed ? 0 : 24}
            style={{
              background: navBackground,
              borderBottom: `1px solid ${UI_COLORS.border}`,
              flex: "1 1 auto",
              minHeight: 0,
              overflowY: "auto",
              width: navCollapsed ? 50 : 250,
            }}
          />
          <Button
            block
            size="small"
            type="text"
            style={{
              color: UI_COLORS.secondary,
              flex: "0 0 auto",
              minHeight: 0,
              padding: "15px 0",
              textAlign: "left",
            }}
            onClick={() => setNavCollapsed(!navCollapsed)}
            icon={
              <Icon
                name={
                  navCollapsed
                    ? "vertical-left-outlined"
                    : "vertical-right-outlined"
                }
              />
            }
          >
            {navCollapsed ? "" : "Hide"}
          </Button>
        </div>
      )}
      <div
        className="smc-vfill"
        style={{
          overflow: "auto",
          padding: isMobile ? "12px" : "18px 24px 32px 24px",
        }}
      >
        {isMobile && (
          <Select
            size="large"
            value={activeMenuKey}
            options={renderMobileOptions()}
            onChange={handleSelect}
            style={{ marginBottom: "12px", width: "100%" }}
          />
        )}
        <Flex align="baseline" gap="middle" wrap>
          <Title level={3} style={{ lineHeight: 1.2, margin: 0 }}>
            {title}
          </Title>
          {description && <Text type="secondary">{description}</Text>}
        </Flex>
        {showSetupBanner ? (
          <div style={{ marginTop: "12px" }}>
            <SiteSetupBanner onOpenSetup={openSetup} />
          </div>
        ) : null}
        <div style={{ marginTop: "16px" }}>{renderActiveContent()}</div>
      </div>
    </div>
  );
}

function getAdminSections({
  closeSiteSettings,
  navigateToNewReceivable,
  navigateToReceivable,
  navigateToCustomer,
  navigateToSiteLicense,
  navigateToRelease,
  navigateToSection,
}: {
  closeSiteSettings: () => void;
  navigateToNewReceivable: () => void;
  navigateToReceivable: (id: string) => void;
  navigateToCustomer: (id: string) => void;
  navigateToSiteLicense: (id: string) => void;
  navigateToRelease: (number: number) => void;
  navigateToSection: (section: AdminSection) => void;
}): AdminSectionDefinition[] {
  return [
    {
      key: "site-setup",
      title: "Site Setup",
      description: "Check launch setup, bootstrap state, and required actions.",
      icon: "check-square",
      group: "launch",
      component: () => (
        <SiteSetupAdmin onNavigateAdminSection={navigateToSection} />
      ),
    },
    {
      key: "usage-stats",
      title: "Operations Monitor",
      description:
        "Search launch health, latency, and contained admission events.",
      icon: "line-chart",
      group: "launch",
      component: () => <UsageStatistics />,
    },
    {
      key: "site-settings",
      title: "Site Settings",
      description:
        "Configure site behavior, launch kill switches, email, and infrastructure.",
      icon: "gears",
      group: "launch",
      component: () => <SiteSettings close={closeSiteSettings} />,
    },
    {
      key: "registration-tokens",
      title: "Registration Tokens",
      description: "Control token-gated signup and public signup policy.",
      icon: "sign-in",
      group: "launch",
      component: () => <RegistrationToken />,
    },
    {
      key: "user-search",
      title: "User Search",
      description: "Find users and access account support tools.",
      icon: "users",
      component: () => <UserSearch />,
    },
    {
      key: "active-users",
      title: "Active Users Map",
      description: "",
      icon: "map",
      group: "operations",
      component: () => <ActiveUsersMapAdmin />,
    },
    {
      key: "managed-cpu",
      title: "CPU & Abuse Signals",
      description: "Review CPU usage and operational abuse signals.",
      icon: "line-chart",
      group: "operations",
      component: () => <ManagedCpuAdminOverview />,
    },
    {
      key: "managed-egress",
      title: "Network Egress",
      description:
        "Investigate managed network egress by account, project, and category.",
      icon: "exchange",
      group: "operations",
      component: () => <ManagedEgressAdminOverview />,
    },
    {
      key: "retention",
      title: "Retention",
      description: "Browse signup cohorts and managed-compute retention.",
      icon: "line-chart",
      group: "operations",
      component: () => <RetentionAdminOverview />,
    },
    {
      key: "bay-ops",
      title: "Bay Operations",
      description:
        "Inspect bay health, ownership, rehome state, backups, and load.",
      icon: "server",
      group: "operations",
      component: () => <BayOpsAdmin />,
    },
    {
      key: "admin-data-explorer",
      title: "Admin Data Explorer",
      description: "Run audited restricted SQL and manage shared admin views.",
      icon: "database",
      group: "operations",
      component: () => <AdminDataExplorer />,
    },
    {
      key: "releases",
      title: "Releases",
      description:
        "Review release plans, approve them, and follow each release's event timeline.",
      icon: "history",
      group: "operations",
      component: () => <ReleasesAdmin onOpenRelease={navigateToRelease} />,
    },
    {
      key: "project-backup-shards",
      title: "Backup Shards",
      description: "Review project backup shard configuration.",
      icon: "database",
      group: "operations",
      component: () => <ProjectBackupShardsAdmin />,
    },
    {
      key: "rootfs",
      title: "RootFS Images",
      description: "Manage runtime images and host-side rootfs availability.",
      icon: "database",
      group: "operations",
      component: () => <RootfsAdmin />,
    },
    {
      key: "host-monitoring-keys",
      title: "Host Monitoring Keys",
      description:
        "Read-only, expiring API keys for host monitoring: list and revoke.",
      icon: "key",
      group: "access",
      component: () => <HostMonitoringKeys />,
    },
    {
      key: "sso",
      title: "SSO Providers & Domains",
      description: "Configure identity providers and domain signup policy.",
      icon: "sign-in",
      group: "access",
      component: () => <SsoAdmin />,
    },
    {
      key: "customers",
      title: "Customers",
      description:
        "Coordinate institutional relationships, pipeline, contacts, and follow-up.",
      pageTitle: "Customer relationships",
      pageDescription:
        "A shared operational view of every institution, decision maker, opportunity, and next action.",
      icon: "users",
      group: "commercial",
      component: () => (
        <CustomersAdmin
          onBack={() => navigateToSection("customers")}
          onOpenCustomer={navigateToCustomer}
        />
      ),
    },
    {
      key: "receivables",
      title: "Accounts Receivable",
      description:
        "Track negotiated orders, collection, fulfillment, and ownership.",
      pageTitle: "Accounts Receivable",
      pageDescription:
        "Shared commercial order, invoicing, collection, and fulfillment workflow.",
      icon: "shopping-cart",
      group: "commercial",
      component: () => (
        <ReceivablesAdmin
          onBack={() => navigateToSection("receivables")}
          onCreateOrder={navigateToNewReceivable}
          onOpenCustomer={navigateToCustomer}
          onOpenOrder={navigateToReceivable}
        />
      ),
    },
    {
      key: "membership-tiers",
      title: "Membership Tiers",
      description: "Manage capability bundles, limits, and tier behavior.",
      icon: "user",
      group: "commercial",
      component: () => <MembershipTiers />,
    },
    {
      key: "codex-pools",
      title: "AI Pool",
      description:
        "Monitor and configure the site-funded AI pool that Codex and speech share: budgets, Codex policy, and OpenAI reconciliation.",
      icon: "robot",
      group: "commercial",
      component: () => (
        <SiteSettings close={closeSiteSettings} scope="codex-pools" />
      ),
    },
    {
      key: "revenue-analytics",
      title: "Revenue Analytics",
      description: "Compare revenue and activity across commercial products.",
      pageDescription: null,
      pageTitle: "Revenue Analytics",
      icon: "line-chart",
      group: "commercial",
      component: () => <RevenueAnalyticsAdmin />,
    },
    {
      key: "software-licenses",
      title: "Software Licenses",
      description: "Manage license packages and commercial access rules.",
      icon: "key",
      group: "commercial",
      component: () => <SoftwareLicensesAdmin />,
    },
    {
      key: "admin-purchase",
      title: "Admin Purchase",
      description: "Create or inspect purchases as an administrator.",
      icon: "shopping-cart",
      group: "commercial",
      component: () => <AdminPurchaseAdmin />,
    },
    {
      key: "site-licenses",
      title: "Site Licenses",
      description: "Manage site license records and institutional access.",
      icon: "users",
      group: "commercial",
      component: () => (
        <SiteLicensesAdmin
          onOpenSiteLicense={navigateToSiteLicense}
          onCloseSiteLicense={() => navigateToSection("site-licenses")}
        />
      ),
    },
    {
      key: "site-license-claims",
      title: "Site License Claims",
      description: "Manage external claim pools, keys, and consumptions.",
      icon: "key",
      group: "commercial",
      component: () => <SiteLicenseClaimsAdmin />,
    },
  ];
}

function getNavigationItems(
  sections: AdminSectionDefinition[],
): AdminNavigationItem[] {
  const items: AdminNavigationItem[] = [
    {
      key: OVERVIEW_MENU_KEY,
      title: "Overview",
      description: "Choose an admin area.",
      icon: "gears",
      group: "launch",
    },
    ...sections.map((section) => ({
      key: section.key,
      title: section.title,
      description: section.description,
      icon: section.icon,
      group: section.group,
    })),
  ];
  items.push({
    key: NEWS_MENU_KEY,
    title: "News",
    description: "Publish news, events, and system notices.",
    icon: "file-alt",
    group: "content",
  });
  return items;
}

function isAdminGroupKey(key: string): key is AdminGroupKey {
  return ADMIN_GROUP_KEY_SET.has(key);
}

function getOrderedNavigationItems(
  navigationItems: AdminNavigationItem[],
): AdminNavigationItem[] {
  const itemByKey = new Map(navigationItems.map((item) => [item.key, item]));
  const orderedItems: AdminNavigationItem[] = [];
  const seenKeys = new Set<string>();

  function addItem(item: AdminNavigationItem | undefined) {
    if (
      item == null ||
      item.key === OVERVIEW_MENU_KEY ||
      seenKeys.has(item.key)
    ) {
      return;
    }
    seenKeys.add(item.key);
    orderedItems.push(item);
  }

  function addGroup(groupKey: AdminGroupKey) {
    for (const item of navigationItems) {
      if (item.group === groupKey) {
        addItem(item);
      }
    }
  }

  for (const key of ADMIN_MENU_ORDER) {
    if (isAdminGroupKey(key)) {
      addGroup(key);
    } else {
      addItem(itemByKey.get(key));
    }
  }
  for (const item of navigationItems) {
    addItem(item);
  }

  return orderedItems;
}

function getActiveMenuKey(route: AdminRoute): AdminMenuKey {
  if (route.kind === "customer-detail") return "customers";
  if (route.kind === "site-license-detail") return "site-licenses";
  if (route.kind === "release-detail") return "releases";
  if (
    route.kind === "receivables-detail" ||
    route.kind === "receivables-create"
  )
    return "receivables";
  if (route.kind !== "index") return NEWS_MENU_KEY;
  return route.section ?? OVERVIEW_MENU_KEY;
}

function AdminOverview({
  onNavigate,
  sections,
}: {
  onNavigate: (key: string) => void;
  sections: AdminNavigationItem[];
}) {
  const primarySections = sections.filter(
    (section) => section.key !== OVERVIEW_MENU_KEY,
  );
  const topLevelSections = primarySections.filter(
    (section) => section.group == null,
  );
  return (
    <div style={{ padding: "6px 0 24px 0" }}>
      {topLevelSections.length > 0 ? (
        <Flex wrap gap="middle" style={{ marginBottom: "28px" }}>
          {topLevelSections.map((section) => (
            <Card
              key={section.key}
              hoverable
              size="small"
              style={{ minWidth: 260, width: 320 }}
              onClick={() => onNavigate(section.key)}
            >
              <Card.Meta
                avatar={<Icon name={section.icon} />}
                title={section.title}
                description={section.description}
              />
            </Card>
          ))}
        </Flex>
      ) : null}
      {Object.entries(ADMIN_GROUPS).map(([groupKey, group]) => {
        const groupSections = primarySections.filter(
          (section) => section.group === groupKey,
        );
        if (groupSections.length === 0) return null;
        return (
          <div key={groupKey} style={{ marginBottom: "28px" }}>
            <Flex align="center" gap="small" style={{ marginBottom: "12px" }}>
              <Icon
                name={group.icon}
                style={{ lineHeight: 1, transform: "translateY(1px)" }}
              />
              <Title level={4} style={{ lineHeight: 1.2, margin: 0 }}>
                {group.title}
              </Title>
            </Flex>
            <Flex wrap gap="middle">
              {groupSections.map((section) => (
                <Card
                  key={section.key}
                  hoverable
                  size="small"
                  style={{ minWidth: 260, width: 320 }}
                  onClick={() => onNavigate(section.key)}
                >
                  <Card.Meta
                    avatar={<Icon name={section.icon} />}
                    title={section.title}
                    description={section.description}
                  />
                </Card>
              ))}
            </Flex>
          </div>
        );
      })}
    </div>
  );
}
