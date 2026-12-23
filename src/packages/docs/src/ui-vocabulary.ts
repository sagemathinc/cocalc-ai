/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Interface names that the documentation and the support conventions rely on.
//
// Each entry binds a label to the source text that defines or renders it, and
// to the documentation and support-convention files that quote it. The test in
// test/ui-vocabulary.test.cjs checks both directions, so a rename in the
// interface cannot silently leave the documentation or the support agents'
// vocabulary behind, and a name the interface does not use cannot creep back
// into the documentation. The test runs from the docs `verify` script, which
// CI runs on every pull request.
//
// Paths are relative to src/packages. Source text is compared after collapsing
// runs of whitespace, so reformatting does not break an anchor; escapes are not
// decoded. Anchors are the smallest fragment that identifies the label. An i18n
// message is anchored by its id, and its text must appear inside that message's
// own definition, so reordering or adding fields does not break it.

export interface UiVocabularyAnchor {
  file: string;
  text: string;
  role: "definition" | "renderer";
  /** When set, `text` must appear inside the definition carrying this id. */
  messageId?: string;
}

export interface UiVocabularyUse {
  file: string;
  /** Text that must appear in the file; defaults to the label. */
  text?: string;
}

export interface UiVocabularyEntry {
  id: string;
  /** Rendered text, or a pattern with {placeholders} for a composed label. */
  label: string;
  anchors: readonly UiVocabularyAnchor[];
  usedIn: readonly UiVocabularyUse[];
  /** Wordings the documentation must not use for this element. */
  aliases?: readonly string[];
}

export interface UiVocabularyFact {
  id: string;
  file: string;
  /** Text that must be present, or absent between `after` and `before`. */
  text: string;
  kind: "present" | "absent-between";
  after?: string;
  before?: string;
  /** Why the conventions depend on this fact, and what to update if it breaks. */
  reason: string;
}

export interface UiVocabularyAliasException {
  file: string;
  /** A fragment of the line that is allowed to contain an alias. */
  line: string;
  reason: string;
}

const CONVENTIONS = "conat/hub/api/admin-support.ts";
const COMMON = "frontend/i18n/common.ts";
const FILE_TAB = "frontend/project/page/file-tab.tsx";
const HOST_DRAWER = "frontend/hosts/components/host-drawer.tsx";
const EXAM_PANEL = "frontend/hosts/components/host-exam-panel.tsx";
const VMS = "frontend/project/compute-vms.tsx";
const VM_POWER_CONTROLS = "frontend/project/compute-vm-power-controls.tsx";
const JUPYTER_COMMANDS = "frontend/jupyter/commands.ts";
const JUPYTER_EDITOR = "frontend/frame-editors/jupyter-editor/editor.ts";
const STUDIO_CONTROLS = "frontend/jupyter/studio/studio-controls.tsx";
const STUDIO_TOGGLE = "frontend/jupyter/studio/frame-type-toggle.tsx";
const LOG = "frontend/project/history/log.tsx";
const AUTH_APP = "frontend/public/auth/app.tsx";
const CLI_AUTH = "frontend/public/auth/cli-auth-views.tsx";
const APP_PAGE = "frontend/app/page.tsx";
const ADMIN_PAGE = "frontend/admin/page.tsx";
const QUICK_NAV_DATA = "frontend/app/quick-navigation/use-data.ts";
const ACCOUNT_MENU = "frontend/agents/account-menu.tsx";
const WORKSPACE_PAGE = "frontend/agents/workspace-page.tsx";
const SECTIONS = "frontend/project/settings/sections.tsx";
const API_KEY_SCOPE = "frontend/components/api-key-scope-editor.tsx";
const AGENT_ATTACHMENT = "frontend/chat/agent-file-attachment.tsx";
const NETWORK_APPROVAL = "frontend/agents/network-approval.tsx";
const AGENTS_OVERVIEW = "frontend/agents/agents-overview.tsx";
const GENERIC_COMMANDS =
  "frontend/frame-editors/frame-tree/commands/generic-commands.tsx";
const LATEX_BUILD_COMMAND =
  "frontend/frame-editors/latex-editor/build-command.tsx";
const LATEX_ENGINES = "apps/document-build/src/latex/commands.ts";

const doc = (name: string): string => `docs/src/content/${name}.ts`;
const entries = (name: string): string => `docs/src/entries/${name}.ts`;
const def = (file: string, text: string): UiVocabularyAnchor => ({
  file,
  text,
  role: "definition",
});
const ren = (file: string, text: string): UiVocabularyAnchor => ({
  file,
  text,
  role: "renderer",
});
const msg = (
  file: string,
  messageId: string,
  text: string,
): UiVocabularyAnchor => ({ file, messageId, text, role: "definition" });
const conventions = (text: string): UiVocabularyUse => ({
  file: CONVENTIONS,
  text,
});
const bold = (name: string, label: string): UiVocabularyUse => ({
  file: doc(name),
  text: `**${label}**`,
});

export const UI_VOCABULARY: readonly UiVocabularyEntry[] = [
  // Project rail, flyouts and full pages
  {
    id: "rail.files",
    label: "Files",
    anchors: [
      msg(COMMON, "labels.explorer", 'defaultMessage: "Files"'),
      ren(FILE_TAB, "label: labels.explorer,"),
    ],
    usedIn: [
      conventions("left-rail tab for a project's files is Files"),
      ...[
        "files",
        "jupyter",
        "remote-jupyter",
        "research-remote",
        "research-specialist",
        "research-workflows",
        "teaching",
        "terminal",
      ].map((name) => bold(name, "Files")),
    ],
    aliases: ["file browser"],
  },
  {
    id: "files.tour",
    label: "Tour of the File Explorer",
    anchors: [
      def(
        "frontend/project/explorer/tour/tour.tsx",
        "Tour of the File Explorer",
      ),
      ren("frontend/project/explorer/explorer.tsx", "<ExplorerTour"),
    ],
    usedIn: [conventions("Tour of the File Explorer")],
  },
  {
    id: "rail.activity-bar-setting",
    label: "Activity Bar",
    anchors: [
      msg(
        "frontend/project/page/activity-bar-consts.ts",
        "project.page.activity-bar.title",
        'defaultMessage: "Activity Bar"',
      ),
      ren(
        "frontend/account/other-settings.tsx",
        "intl.formatMessage(ACTIVITY_BAR_TITLE)",
      ),
    ],
    usedIn: [conventions("account settings call the Activity Bar")],
  },
  {
    id: "rail.customize",
    label: "Customize left rail",
    anchors: [
      def(
        "frontend/project/page/activity-bar-tabs.tsx",
        'title="Customize left rail"',
      ),
    ],
    usedIn: [conventions("the left rail itself")],
  },
  {
    id: "rail.open-as-flyout",
    label: "Open as flyout",
    anchors: [def("frontend/project/page/page.tsx", 'title="Open as flyout"')],
    usedIn: [conventions("Open as flyout")],
  },
  {
    id: "rail.open-as-full-page",
    label: "Open as full page",
    anchors: [
      def(
        "frontend/project/page/flyouts/header.tsx",
        'title="Open as full page"',
      ),
    ],
    usedIn: [conventions("Open as full page")],
  },
  {
    id: "rail.agents",
    label: "Agents",
    anchors: [
      msg(
        FILE_TAB,
        "project.page.file-tab.agents.label",
        'defaultMessage: "Agents"',
      ),
    ],
    usedIn: [conventions("the Agents rail tab")],
  },
  // The agents workspace guide (ai/my-agents) and the labels it cites. The
  // sidebar's Agents entry is nav.agents.
  {
    id: "agents.sidebar.new-agent",
    label: "New agent",
    anchors: [
      def("frontend/agents/organization-controls.tsx", "> New agent </Button>"),
      ren(WORKSPACE_PAGE, "<AgentOrganizationControls"),
    ],
    usedIn: [
      bold("ai", "New agent"),
      bold("claude-code", "New agent"),
      { file: entries("ai"), text: "Choose New agent" },
    ],
  },
  {
    id: "agents.sidebar.expand",
    label: "Expand Agents",
    anchors: [
      def(
        WORKSPACE_PAGE,
        'title={`${expanded ? "Collapse" : "Expand"} ${label}`}',
      ),
      ren(WORKSPACE_PAGE, '<SidebarSection label="Agents"'),
    ],
    usedIn: [bold("ai", "Expand Agents")],
  },
  {
    id: "agents.sidebar.all-agents",
    // Rendered as "All agents (N more)…" when the section leaves agents out.
    label: "All agents…",
    anchors: [
      def(
        WORKSPACE_PAGE,
        'All agents{moreAgents > 0 ? ` (${moreAgents} more)` : ""}…',
      ),
    ],
    usedIn: [bold("ai", "All agents…")],
  },
  {
    id: "agents.page.title",
    label: "Agents",
    anchors: [
      def(AGENTS_OVERVIEW, "> Agents </h1>"),
      ren(WORKSPACE_PAGE, "<AgentsOverview"),
    ],
    usedIn: [
      { file: doc("ai"), text: "The **Agents** page" },
      { file: doc("ai"), text: "opens the **Agents** page with the rest" },
      { file: doc("cocalc-at-a-glance"), text: "The **Agents** page" },
    ],
  },
  {
    id: "agents.page.show-in-sidebar",
    label: "Show in sidebar",
    anchors: [
      def(WORKSPACE_PAGE, '{ key: "show", label: "Show in sidebar" }'),
      ren(WORKSPACE_PAGE, "mineActions={overviewActions}"),
    ],
    usedIn: [bold("ai", "Show in sidebar")],
  },
  {
    id: "agents.page.set-payment-method",
    label: "Set payment method…",
    anchors: [def(AGENTS_OVERVIEW, "> Set payment method… </Button>")],
    usedIn: [bold("ai", "Set payment method…")],
  },
  {
    id: "agents.overview.mine",
    // Rendered with its count, as "Mine (N)".
    label: "Mine",
    anchors: [def(AGENTS_OVERVIEW, "label: `Mine (${mineItems.length})`")],
    usedIn: [bold("ai", "Mine")],
  },
  {
    id: "agents.overview.shared",
    // Rendered with its count, as "Shared with me (N)", once the list loads.
    label: "Shared with me",
    anchors: [def(AGENTS_OVERVIEW, "label: `Shared with me${")],
    usedIn: [
      bold("ai", "Shared with me"),
      bold("cocalc-at-a-glance", "Shared with me"),
    ],
  },
  // The page's sort and grouping menus. "Name" is also the new-agent form's
  // field, so the sort options cite the phrase that names them.
  ...(
    [
      ["sort.recent", "recent", "Recent", "by **Recent** or **Name**"],
      ["sort.name", "name", "Name", "by **Recent** or **Name**"],
      ["group.none", "none", "No grouping", "**No grouping**"],
      ["group.project", "project", "By project", "**By project**"],
      ["group.person", "person", "By person", "**By person**"],
    ] as const
  ).map(
    ([key, value, label, text]): UiVocabularyEntry => ({
      id: `agents.overview.${key}`,
      label,
      anchors: [
        def(AGENTS_OVERVIEW, `{ value: "${value}", label: "${label}" }`),
      ],
      usedIn: [{ file: doc("ai"), text }],
    }),
  ),
  {
    id: "agents.sidebar.artifacts",
    label: "Artifacts",
    anchors: [def(WORKSPACE_PAGE, "> Artifacts </Button>")],
    usedIn: [
      { file: doc("ai"), text: "**Artifacts** in the sidebar" },
      { file: doc("agent-features"), text: "find them in Artifacts" },
    ],
  },
  {
    id: "agents.sidebar.show",
    label: "Show sidebar",
    anchors: [
      def(
        "frontend/agents/workspace-sidebar-toggle.tsx",
        'hidden ? "Show sidebar" : "Hide sidebar"',
      ),
      ren(WORKSPACE_PAGE, "<AgentsSidebarToggle"),
    ],
    usedIn: [bold("ai", "Show sidebar")],
  },
  {
    id: "agents.sidebar.show-narrow",
    label: "Show agents",
    anchors: [def(WORKSPACE_PAGE, 'aria-label="Show agents"')],
    // An accessible name only, with no visible text or tooltip, so the guide
    // describes the button and gives the name unbolded.
    usedIn: [{ file: doc("ai"), text: "named Show agents" }],
  },
  {
    id: "agents.sidebar.more-actions",
    // The tooltip and accessible name of an icon-only button, composed with
    // the agent's name, so the guide gives the pattern with *name* in italics.
    label: "More actions for @{name}",
    anchors: [def(WORKSPACE_PAGE, "title={`More actions for @${agent.name}`}")],
    usedIn: [bold("ai", "More actions for @*name*")],
  },
  ...(
    [
      ["hide", "Hide from Agents", ': "Hide from Agents"'],
      ["remove", "Remove from Agents…", ': "Remove from Agents…"'],
      ["remove-confirm", "Remove from Agents", 'okText: "Remove from Agents"'],
    ] as const
  ).map(
    ([key, label, text]): UiVocabularyEntry => ({
      id: `agents.sidebar.${key}`,
      label,
      anchors: [def(WORKSPACE_PAGE, text)],
      usedIn: [bold("ai", label)],
    }),
  ),
  {
    id: "agents.new.first-run",
    label: "What would you like to work on?",
    anchors: [def(WORKSPACE_PAGE, '? "What would you like to work on?"')],
    usedIn: [bold("ai", "What would you like to work on?")],
  },
  {
    id: "agents.new.start",
    label: "Start agent",
    anchors: [
      def(WORKSPACE_PAGE, ': "Start agent (Shift+Enter)"'),
      ren(
        WORKSPACE_PAGE,
        'emptyRequest ? "Create agent without a task" : "Start agent"',
      ),
    ],
    usedIn: [bold("ai", "Start agent")],
  },
  // Without a way to pay for the chosen runtime, the start button's tooltip
  // and accessible name ask for that sign-in instead.
  ...(
    [
      [
        "codex",
        "Sign in with ChatGPT to start",
        ': "Sign in with ChatGPT to start"',
      ],
      ["claude", "Connect Claude to start", '? "Connect Claude to start"'],
    ] as const
  ).map(
    ([key, label, text]): UiVocabularyEntry => ({
      id: `agents.new.sign-in-to-start.${key}`,
      label,
      anchors: [
        def(WORKSPACE_PAGE, text),
        ren(WORKSPACE_PAGE, "signInRequired ? signInLabel"),
      ],
      usedIn: [bold("ai", label)],
    }),
  ),
  {
    id: "agents.new.create-without-task",
    label: "Create agent without a task",
    anchors: [
      def(WORKSPACE_PAGE, '? "Create agent without a task (Shift+Enter)"'),
    ],
    usedIn: [bold("ai", "Create agent without a task")],
  },
  {
    id: "agents.new.name",
    label: "Name",
    anchors: [
      def("frontend/agents/new-agent-name-pill.tsx", 'label="Name"'),
      ren(WORKSPACE_PAGE, "<NewAgentNamePill"),
    ],
    usedIn: [{ file: doc("ai"), text: "the agent's **Name**" }],
  },
  {
    id: "agents.new.project",
    label: "Project",
    anchors: [
      def("frontend/agents/agent-project-selector.tsx", "<span>Project</span>"),
      ren(WORKSPACE_PAGE, "<AgentProjectSelector"),
    ],
    usedIn: [bold("ai", "Project")],
  },
  ...(
    [
      ["directory", "Working directory"],
      ["description", "Description (optional)"],
    ] as const
  ).map(
    ([key, label]): UiVocabularyEntry => ({
      id: `agents.new.${key}`,
      label,
      anchors: [
        def(WORKSPACE_PAGE, `<label htmlFor="new-agent-${key}">${label}`),
      ],
      usedIn: [bold("ai", label)],
    }),
  ),
  {
    id: "agents.new.no-project",
    label: "Your first project will be created automatically",
    anchors: [
      def(
        WORKSPACE_PAGE,
        'title="Your first project will be created automatically"',
      ),
    ],
    usedIn: [bold("ai", "Your first project will be created automatically")],
  },
  {
    id: "agents.new.default-project-title",
    label: "My first project",
    anchors: [
      def(
        "frontend/agents/new-agent-defaults.ts",
        'if (!title) return "My first project";',
      ),
    ],
    usedIn: [bold("ai", "My first project")],
  },
  {
    id: "agents.new.runtime.codex",
    label: "Codex",
    anchors: [
      def(
        "frontend/agents/new-agent-runtime-select.tsx",
        '{ value: "codex-native", label: "Codex" }',
      ),
      ren(WORKSPACE_PAGE, "<NewAgentRuntimeSelect"),
    ],
    usedIn: [{ file: doc("ai"), text: "the runtime menu starts at **Codex**" }],
  },
  {
    id: "agents.new.runtime.claude",
    label: "Claude",
    anchors: [
      def(
        "frontend/agents/new-agent-runtime-select.tsx",
        '{ value: "claude-code", label: "Claude" }',
      ),
      ren(WORKSPACE_PAGE, "<NewAgentRuntimeSelect"),
    ],
    usedIn: [bold("ai", "Claude"), bold("claude-code", "Claude")],
  },
  {
    id: "agents.new.payment.membership",
    label: "CoCalc Membership",
    anchors: [
      def(
        "frontend/chat/use-codex-payment-source.ts",
        'label: "CoCalc Membership"',
      ),
      ren(WORKSPACE_PAGE, "getCodexPaymentSourceOptions(paymentSource)"),
    ],
    usedIn: [bold("ai", "CoCalc Membership")],
  },
  {
    id: "account.ai",
    label: "AI",
    anchors: [
      msg(COMMON, "labels.ai", 'defaultMessage: "AI"'),
      ren("frontend/account/account-preferences-ai.tsx", "label: labels.ai,"),
    ],
    usedIn: [{ file: doc("ai"), text: "account **AI** settings" }],
  },
  {
    id: "account.ai.disable-all",
    label: "Disable all AI integrations",
    anchors: [
      msg(
        "frontend/account/other-settings.tsx",
        "account.other-settings.llm.disable_all",
        "<strong>Disable all AI integrations</strong>",
      ),
      ren(
        "frontend/account/other-settings.tsx",
        "{anyAIEnabled && render_disable_all_ai()}",
      ),
    ],
    usedIn: [bold("ai", "Disable all AI integrations")],
  },
  {
    id: "assistant.codex",
    label: "Codex",
    // labels.assistant also says "Codex" but no component renders it, so it
    // cannot anchor anything.
    anchors: [
      def("frontend/chat/agent-message-status.tsx", 'agentLabel = "Codex"'),
      def("essential-frontend/src/ui.tsx", 'label: "Codex"'),
    ],
    usedIn: [conventions("the Codex assistant")],
  },
  {
    id: "rail.image",
    label: "Image",
    anchors: [
      msg(
        FILE_TAB,
        "project.page.file-tab.rootfs.label",
        'defaultMessage: "Image"',
      ),
    ],
    usedIn: [conventions("the Image rail tab")],
  },
  {
    id: "rail.docs",
    label: "Help for this project",
    anchors: [
      def(FILE_TAB, 'label: "Docs",'),
      def(FILE_TAB, 'flyoutTitle: "Docs",'),
      ren("frontend/project/page/flyouts/docs.tsx", "Help for this project"),
    ],
    usedIn: [
      conventions(
        "the Docs rail tab, whose page and flyout both show the title Help for this project",
      ),
    ],
  },
  {
    id: "rail.vms",
    label: "Virtual machines",
    anchors: [
      def(FILE_TAB, 'label: "VMs",'),
      def(FILE_TAB, 'flyoutTitle: "Virtual machines",'),
      ren(VMS, "Virtual machines </Title>"),
    ],
    usedIn: [
      conventions(
        "the VMs rail tab, whose page and flyout are titled Virtual machines",
      ),
    ],
  },
  {
    id: "rail.log.page-files",
    label: "Recent Files",
    anchors: [
      msg(
        LOG,
        "project.history.log.recent_files_title",
        'defaultMessage="Recent Files"',
      ),
    ],
    usedIn: [conventions("titled Recent Files or Project Activity Log")],
  },
  {
    id: "rail.log.page-activity",
    label: "{projectLabel} Activity Log",
    anchors: [
      msg(
        LOG,
        "project.history.log.title",
        'defaultMessage="{projectLabel} Activity Log"',
      ),
      ren(LOG, "intl.formatMessage(labels.project)"),
      msg(COMMON, "labels.workspace", 'defaultMessage: "Project"'),
    ],
    usedIn: [conventions("Project Activity Log")],
  },
  {
    id: "rail.log.flyout",
    label: "Recent",
    anchors: [
      msg(COMMON, "labels.recent", 'defaultMessage: "Recent"'),
      ren(
        "frontend/project/page/flyouts/log-header.tsx",
        "intl.formatMessage(labels.recent)",
      ),
      ren(FILE_TAB, "label: labels.log,"),
    ],
    usedIn: [conventions("whose flyout is titled Recent")],
  },
  {
    id: "settings.page-title",
    label: "Project Settings",
    anchors: [
      def("frontend/project/settings/page-shell.tsx", "Project Settings <"),
    ],
    usedIn: [conventions("a page titled Project Settings")],
  },
  {
    id: "settings.flyout-title",
    label: "Status and Settings",
    anchors: [
      msg(
        FILE_TAB,
        "project.page.flyout.settings.title",
        'defaultMessage: "Status and Settings"',
      ),
    ],
    usedIn: [conventions("a flyout titled Status and Settings")],
  },
  {
    id: "settings.users-flyout",
    label: "Users",
    anchors: [
      msg(COMMON, "labels.users", 'defaultMessage: "Users"'),
      ren(FILE_TAB, "label: labels.users,"),
      ren(QUICK_NAV_DATA, "Object.keys(FIXED_PROJECT_TABS)"),
    ],
    usedIn: [conventions("Quick Navigation opens as a flyout titled Users")],
    aliases: ["Users tab"],
  },
  {
    id: "settings.people",
    label: "People",
    anchors: [
      def(SECTIONS, 'label: "People",'),
      def(SECTIONS, 'id: "people",'),
    ],
    usedIn: [
      conventions("the People section of project settings"),
      { file: doc("collaboration"), text: "**Settings -> People**" },
      { file: doc("research"), text: "project's **People** settings" },
    ],
  },
  {
    id: "quick-navigation",
    label: "Quick Navigation",
    anchors: [
      msg(
        "frontend/app/quick-navigation/dialog.tsx",
        "quick-nav.title",
        'defaultMessage: "Quick Navigation"',
      ),
    ],
    usedIn: [conventions("Quick Navigation"), { file: doc("docs") }],
  },

  // Top navigation and hosts
  {
    id: "nav.compute",
    label: "Compute",
    anchors: [
      def(ACCOUNT_MENU, 'label: "Compute: project hosts and VMs"'),
      ren(QUICK_NAV_DATA, 'title: "Compute",'),
    ],
    usedIn: [
      conventions("the item Compute: project hosts and VMs"),
      conventions("Quick Navigation lists the same page as Compute"),
      { file: doc("docs"), text: "Projects, Artifacts, People, Compute," },
    ],
    aliases: ["Compute hosts"],
  },
  {
    id: "nav.admin",
    label: "Admin",
    // Listed in the account menu only for administrators.
    anchors: [def(ACCOUNT_MENU, 'label: "Admin" }')],
    usedIn: [bold("admin", "Admin")],
  },
  {
    id: "nav.agents",
    label: "Agents",
    anchors: [
      // The first entry of the workspace sidebar.
      def(WORKSPACE_PAGE, "onClick={showAgentsOverview}"),
      ren(QUICK_NAV_DATA, 'page: "agents", title: "Agents",'),
    ],
    usedIn: [
      bold("cocalc-at-a-glance", "Agents"),
      { file: doc("ai"), text: "under **Agents** in the sidebar" },
      { file: doc("ai"), text: "If the **Agents** section is collapsed" },
      { file: doc("ai"), text: "listed under **Agents**" },
      { file: doc("ai"), text: "the sidebar's **Agents** entry" },
      { file: doc("ai"), text: "the sidebar has no **Agents** section" },
    ],
  },
  {
    id: "hosts.page-tabs",
    label: "Project Hosts",
    anchors: [def("frontend/hosts/hosts-page.tsx", 'label: "Project Hosts"')],
    usedIn: [conventions("the tabs Project Hosts and Virtual Machines")],
  },
  {
    id: "hosts.vms-tab",
    label: "Virtual Machines",
    anchors: [
      def("frontend/hosts/hosts-page.tsx", 'label: "Virtual Machines"'),
    ],
    usedIn: [
      conventions("the tabs Project Hosts and Virtual Machines"),
      bold("projects", "Virtual Machines"),
    ],
  },
  {
    id: "hosts.exams-tab",
    label: "Exams",
    anchors: [def(HOST_DRAWER, 'label: "Exams",')],
    usedIn: [
      conventions("Exams tab of a project host"),
      bold("hosts", "Exams"),
    ],
    aliases: ["instructor panel"],
  },
  ...(
    [
      ["overview", "Overview"],
      ["runtime", "Runtime"],
      ["storage", "Storage"],
      ["access", "Access"],
      ["reliability", "Reliability"],
    ] as const
  ).map(
    ([key, label]): UiVocabularyEntry => ({
      id: `hosts.drawer-tab.${key}`,
      label,
      anchors: [
        def(HOST_DRAWER, `key: "${key}",`),
        def(HOST_DRAWER, `label: "${label}",`),
      ],
      usedIn: [{ file: doc("hosts"), text: label }],
    }),
  ),
  {
    id: "hosts.project-resource-policy",
    label: "Project resource policy",
    anchors: [def(HOST_DRAWER, '"Project resource policy"')],
    usedIn: [bold("hosts", "Project resource policy")],
  },
  // The exam scratchpad guide walks instructors through the Exams tab control by
  // control, so every control it names is bound here. Each anchor is the
  // rendered control itself (its text between tags, or its quoted title or
  // label), so descriptive text that mentions a label cannot satisfy it.
  ...(
    [
      ["Enable exam mode", ">Enable exam mode<"],
      ["Public scratchpad title", "> Public scratchpad title <"],
      ["Stable admission token", ">Stable admission token<"],
      ["Maximum projects (students)", "> Maximum projects (students) <"],
      ["CPU per project", "> CPU per project <"],
      ["Memory (MB)", "> Memory (MB) <"],
      ["Disk (MB)", "> Disk (MB) <"],
      ["Maximum run (minutes)", "> Maximum run (minutes) <"],
      ["Cleanup grace (minutes)", "> Cleanup grace (minutes) <"],
      [
        "Allow terminals (disabled by default)",
        "> Allow terminals (disabled by default) <",
      ],
      ["Save configuration", "> Save configuration <"],
      ["Copy link", "> Copy link <"],
      ["Prepare an exam run", '"Prepare an exam run"'],
      ["Show older versions", "> Show older versions <"],
      ["Delete all exam projects at", "> Delete all exam projects at <"],
      [
        "Also shut down the project host to save resources",
        "> Also shut down the project host to save resources <",
      ],
      [
        "Practice mode: erase projects manually (no automatic timeout)",
        "> Practice mode: erase projects manually (no automatic timeout) <",
      ],
      ["Prepare and test run", "> Prepare and test run <"],
      [
        "Preparing and testing the exam environment",
        '"Preparing and testing the exam environment"',
      ],
      ["Exam run prepared and tested", '"Exam run prepared and tested"'],
      [
        "Complete these steps before preparing the run",
        '"Complete these steps before preparing the run"',
      ],
      ["Current run", "> Current run <"],
      ["Student URL", '"Student URL"'],
      ["Project cleanup", '"Project cleanup"'],
      ["Project host afterward", '"Project host afterward"'],
      ["What these checks mean", '"What these checks mean"'],
      ["Admission", ">Admission<"],
      ["Cleanup", ">Cleanup<"],
      ["End the exam", ">End the exam<"],
      ["Open admission", "> Open admission <"],
      ["Maximum students for this run", "> Maximum students for this run <"],
      ["Increase capacity", "> Increase capacity <"],
      ["Update cleanup time", "> Update cleanup time <"],
      ["Rotate token", "> Rotate token <"],
      ["End exam and erase now", "> End exam and erase now <"],
      ["Erase and shut down", '"Erase and shut down"'],
      ["Refresh status", "> Refresh status <"],
      ["Last run", '"Last run"'],
      ["Student projects", '"Student projects"'],
      ["all erased", '"all erased"'],
      ["Preparation failed", '"Preparation failed"'],
      ["Error", '"Error"'],
      ["none were created", '"none were created"'],
      [
        "Exam mode is not enabled for this account",
        '"Exam mode is not enabled for this account"',
      ],
      [
        "Start the project host to prepare an exam",
        '"Start the project host to prepare an exam"',
      ],
    ] as const
  ).map(
    ([label, anchor]): UiVocabularyEntry => ({
      id: `hosts.exam.${label.toLowerCase().replace(/[^a-z]+/g, "-")}`,
      label,
      anchors: [ren(EXAM_PANEL, anchor)],
      usedIn: [bold("hosts", label)],
    }),
  ),
  {
    id: "hosts.exam.entitlement",
    label: "Exam scratchpad hosts",
    anchors: [
      def(
        "frontend/admin/users/account-entitlement-override.tsx",
        'label="Exam scratchpad hosts"',
      ),
    ],
    usedIn: [bold("hosts", "Exam scratchpad hosts")],
  },
  {
    id: "hosts.exam.fresh-auth",
    label: "Confirm security action",
    anchors: [
      def("frontend/auth/fresh-auth.tsx", 'title="Confirm security action"'),
    ],
    usedIn: [bold("hosts", "Confirm security action")],
  },
  {
    id: "hosts.exam.student-temporary",
    label: "Temporary",
    anchors: [
      ren("frontend/app/scratchpad-session-controls.tsx", "> Temporary <"),
    ],
    usedIn: [bold("hosts", "Temporary")],
  },
  // What students see on the admission page, and the errors it can show.
  ...(
    [
      ["student-access-token", "Access token", ">Access token<"],
      ["student-open", "Open scratchpad", ">Open scratchpad<"],
      [
        "student-enter-token",
        "Enter the token provided to you.",
        "Enter the token provided to you.",
      ],
      [
        "student-not-open",
        "This temporary scratchpad has been prepared, but access is not open yet.",
        "This temporary scratchpad has been prepared, but access is not open yet.",
      ],
      [
        "student-waiting",
        "This page checks again about every 30 seconds.",
        "This page checks again about every 30 seconds.",
      ],
      [
        "student-ended",
        "This exam session has ended. Its temporary projects are being erased.",
        "This exam session has ended. Its temporary projects are being erased.",
      ],
      [
        "student-unavailable",
        "This scratchpad is not available right now. Ask your instructor.",
        "This scratchpad is not available right now. Ask your instructor.",
      ],
      ["student-no-exam", "No exam is open", ">No exam is open<"],
      [
        "join-same-origin",
        "exam admission requires a same-origin request",
        '"exam admission requires a same-origin request"',
      ],
    ] as const
  ).map(
    ([key, label, text]): UiVocabularyEntry => ({
      id: `hosts.exam.${key}`,
      label,
      anchors: [ren("project-host/web.ts", text)],
      usedIn: [{ file: doc("hosts"), text: label }],
    }),
  ),
  ...(
    [
      ["join-invalid-token", "invalid access token"],
      ["join-closed", "scratchpad access is closed"],
      ["join-capacity", "exam project capacity has been reached"],
    ] as const
  ).map(
    ([key, label]): UiVocabularyEntry => ({
      id: `hosts.exam.${key}`,
      label,
      anchors: [def("project-host/exam/controller.ts", `"${label}"`)],
      usedIn: [bold("hosts", label)],
    }),
  ),
  {
    id: "hosts.exam.join-rate-limit",
    label: "too many unsuccessful exam join attempts; try later",
    anchors: [
      def(
        "project-host/exam/token-failure-limit.ts",
        '"too many unsuccessful exam join attempts; try later"',
      ),
    ],
    usedIn: [
      bold("hosts", "too many unsuccessful exam join attempts; try later"),
    ],
  },

  // Sign-in wording
  {
    id: "auth.sign-in-link",
    label: "Sign in",
    anchors: [msg(APP_PAGE, "page.sign_in.label", 'defaultMessage: "Sign in"')],
    usedIn: [conventions("the Sign in link in the top navigation")],
    aliases: ["login page"],
  },
  {
    id: "auth.sign-in-button",
    label: "Sign In",
    anchors: [def("frontend/public/auth/forms.tsx", '"Sign In"')],
    usedIn: [conventions("the Sign In button on the sign-in form")],
  },
  {
    id: "auth.sign-in-heading",
    label: "Sign in to {siteName}",
    anchors: [def(AUTH_APP, "`Sign in to ${siteName}`")],
    usedIn: [conventions("such as Sign in to CoCalc")],
  },
  {
    id: "auth.cli-approval-heading",
    label: "Approve sign-in for {siteName}",
    anchors: [def(AUTH_APP, "`Approve sign-in for ${siteName}`")],
    usedIn: [conventions("whose heading says sign-in")],
  },
  ...(
    [
      "Approve CLI Login",
      "Approve Mobile App Login",
      "Approve Elevated CLI Login",
    ] as const
  ).map(
    (label): UiVocabularyEntry => ({
      id: `auth.cli-approval.${label.toLowerCase().replace(/[^a-z]+/g, "-")}`,
      label,
      anchors: [def(CLI_AUTH, `"${label}"`)],
      usedIn: [conventions(label)],
    }),
  ),
  {
    id: "auth.please-login",
    label: "Please login to {siteName}",
    anchors: [
      def("frontend/components/login-link.tsx", "login to <SiteName />"),
    ],
    usedIn: [conventions("the Please login to prompt")],
  },
  {
    id: "codex.start-device-login",
    label: "Start device login",
    anchors: [
      def(
        "frontend/account/codex-credentials-panel.tsx",
        "> Start device login <",
      ),
    ],
    usedIn: [conventions("the Start device login button")],
  },

  // An agent's CoCalc access connector renders the API key scope editor.
  ...(
    [
      ["viewer", "Read-only files"],
      ["full", "Full runtime"],
    ] as const
  ).map(
    ([value, label]): UiVocabularyEntry => ({
      id: `agents.cocalc-access.${value}`,
      label,
      anchors: [
        def(
          API_KEY_SCOPE,
          `<Radio.Button value="${value}">${label}</Radio.Button>`,
        ),
        ren("frontend/agents/cocalc-connector.tsx", "<ApiKeyScopeEditor"),
      ],
      usedIn: [bold("cocalc-access", label), bold("cocalc-at-a-glance", label)],
    }),
  ),

  // Agent Networks: the item a named agent's composer adds to the + menu, and
  // the dialog that mentioning an unconnected named agent opens.
  {
    id: "agents.composer.agent-networks",
    label: "Agent Networks",
    anchors: [
      def(
        "frontend/agents/composer-connectors.tsx",
        'label: "Agent Networks",',
      ),
      ren(AGENT_ATTACHMENT, 'icon={<Icon name="plus" />}'),
      ren(AGENT_ATTACHMENT, "...extraMenuItems"),
    ],
    usedIn: [bold("cocalc-at-a-glance", "+ > Agent Networks")],
  },
  ...(
    [
      ["title", "Connect agents", 'title="Connect agents"'],
      ["create", "Create network", ': "Create network"'],
    ] as const
  ).map(
    ([key, label, text]): UiVocabularyEntry => ({
      id: `agents.connect-agents.${key}`,
      label,
      anchors: [
        def(NETWORK_APPROVAL, text),
        ren(
          "frontend/agents/use-agent-mentions.tsx",
          "<NetworkApproval value={approval}",
        ),
      ],
      usedIn: [bold("cocalc-at-a-glance", label)],
    }),
  ),

  // Git
  {
    id: "git.browser",
    label: "Git browser",
    anchors: [
      def("frontend/chat/chatroom-thread-menu.tsx", 'label: "Git browser",'),
      def("frontend/chat/git-commit/drawer-sections.tsx", "> Git browser <"),
    ],
    usedIn: [conventions("Use the name Git browser"), { file: doc("files") }],
    aliases: ["Git viewer"],
  },
  {
    id: "git.browser.timetravel",
    label: "Git Browser",
    anchors: [
      def(
        "frontend/frame-editors/time-travel-editor/time-travel.tsx",
        "> Git Browser <",
      ),
    ],
    usedIn: [conventions("TimeTravel has a Git Browser button")],
  },
  {
    id: "git.browser.open",
    label: "Open git browser",
    anchors: [
      def(
        "frontend/chat/chatroom-thread-panel.tsx",
        'aria-label="Open git browser"',
      ),
      def("frontend/chat/message.tsx", 'title="Open git browser"'),
      def("frontend/chat/agent-message-status.tsx", "> Open git browser <"),
    ],
    usedIn: [conventions("chat buttons and tooltips say Open git browser")],
  },

  // Terminals and new files
  {
    id: "new.button",
    label: "New",
    anchors: [
      msg(COMMON, "labels.new.file", 'defaultMessage: "New"'),
      ren(FILE_TAB, "label: labels.new,"),
      ren(
        "frontend/project/explorer/new-button.tsx",
        "intl.formatMessage(labels.new)",
      ),
    ],
    usedIn: [bold("terminal", "New")],
  },
  {
    id: "new.terminal",
    label: "Terminal",
    anchors: [
      def("frontend/project/new/launcher-catalog.ts", 'id: "term",'),
      def("frontend/project/new/launcher-catalog.ts", 'label: "Terminal",'),
    ],
    usedIn: [bold("terminal", "Terminal")],
  },

  // Jupyter
  {
    id: "jupyter.frame-menu",
    label: "Jupyter",
    anchors: [
      def(JUPYTER_EDITOR, 'short: "Jupyter",'),
      def(JUPYTER_EDITOR, 'name: "Jupyter Notebook",'),
    ],
    usedIn: [bold("jupyter", "Jupyter")],
  },
  {
    id: "jupyter.change-type",
    label: "Change Type",
    anchors: [
      msg(
        "frontend/frame-editors/frame-tree/commands/generic-commands.tsx",
        "command.generic.frame_type.label",
        'defaultMessage: "Change Type"',
      ),
    ],
    usedIn: [
      {
        file: doc("jupyter"),
        text: "**Change Type → Jupyter Studio (experimental)**",
      },
    ],
  },
  {
    id: "jupyter.studio-frame-type",
    label: "Jupyter Studio (experimental)",
    anchors: [
      def(JUPYTER_EDITOR, 'short: "Studio",'),
      def(JUPYTER_EDITOR, 'name: "Jupyter Studio (experimental)",'),
    ],
    usedIn: [{ file: doc("jupyter") }],
  },
  {
    id: "jupyter.return-to-classic",
    label: "Return to classic",
    anchors: [
      def(STUDIO_TOGGLE, 'okText="Return to classic"'),
      def(STUDIO_TOGGLE, "> Studio <"),
    ],
    usedIn: [bold("jupyter", "Return to classic"), bold("jupyter", "Studio")],
  },
  {
    id: "jupyter.toggle-studio",
    label: "Toggle Studio Notebook View",
    anchors: [
      msg(
        JUPYTER_COMMANDS,
        "jupyter.commands.toggle_studio_view.label",
        'defaultMessage: "Toggle Studio Notebook View"',
      ),
    ],
    usedIn: [bold("jupyter", "Toggle Studio Notebook View")],
    aliases: ["Switch to Studio Notebook View"],
  },
  {
    id: "jupyter.commands-dialog",
    label: "All Keyboard Shortcuts and Commands...",
    anchors: [
      msg(
        JUPYTER_COMMANDS,
        "jupyter.commands.edit_keyboard_shortcuts.label",
        'defaultMessage: "All Keyboard Shortcuts and Commands..."',
      ),
      ren(JUPYTER_EDITOR, 'keyboard: ["edit keyboard shortcuts"],'),
    ],
    usedIn: [{ file: doc("jupyter") }],
  },
  {
    id: "jupyter.studio.reading",
    label: "Reading",
    anchors: [def(STUDIO_CONTROLS, 'READING_MODE_LABEL = "Reading"')],
    usedIn: [bold("jupyter", "Reading")],
  },
  {
    id: "jupyter.studio.full-width",
    label: "Full width",
    anchors: [def(STUDIO_CONTROLS, 'title="Full width"')],
    usedIn: [bold("jupyter", "Full width")],
  },
  {
    id: "jupyter.run-all-above",
    label: "Run All Above Selected Cell",
    anchors: [
      msg(
        COMMON,
        "jupyter.commands.run_all_cells_above.menu",
        'defaultMessage: "Run All Above Selected Cell"',
      ),
    ],
    usedIn: [bold("jupyter", "Run All Above Selected Cell")],
  },
  {
    id: "jupyter.run-all-below",
    label: "Run Selected Cell and All Below",
    anchors: [
      msg(
        COMMON,
        "jupyter.commands.run_all_cells_below.menu",
        'defaultMessage: "Run Selected Cell and All Below"',
      ),
    ],
    usedIn: [bold("jupyter", "Run Selected Cell and All Below")],
  },
  {
    id: "jupyter.agent.target-language",
    label: "Target language",
    anchors: [
      msg(
        "frontend/jupyter/ai/agent-cell-tool.tsx",
        "jupyter.ai.cell-tool.prompt.translate",
        'defaultMessage: "Target language"',
      ),
    ],
    usedIn: [bold("jupyter", "Target language")],
  },
  {
    id: "jupyter.run.output-limit",
    label: "Output limit",
    anchors: [
      msg(COMMON, "menu.generic.run.label", 'defaultMessage: "Run"'),
      ren(JUPYTER_EDITOR, "label: menu.run,"),
      def(JUPYTER_EDITOR, 'label: "Output limit",'),
    ],
    usedIn: [{ file: doc("jupyter"), text: "**Run → Output limit**" }],
  },
  {
    id: "jupyter.run.output-limit.choices",
    label: "{mib} MiB",
    anchors: [
      def("jupyter/execute/output-budget.ts", "[1, 4, 16, 64]"),
      ren("frontend/jupyter/output-limit-menu.ts", "${mib} MiB"),
      ren("frontend/jupyter/output-limit-menu.ts", '" (default)"'),
      ren("frontend/jupyter/output-limit-menu.ts", '" (selected)"'),
    ],
    usedIn: [
      {
        file: doc("jupyter"),
        text: "**1 MiB (default)**, **4 MiB**, **16 MiB**, or **64 MiB**",
      },
    ],
  },

  // Recovery status lines at the top of the Find Snapshots and Backups tabs
  ...(
    [
      ["snapshots", "Local snapshots", "snapshot"],
      ["backups", "Off-host backups", "backup"],
    ] as const
  ).map(
    ([key, label, kind]): UiVocabularyEntry => ({
      id: `recovery.status.${key}`,
      label,
      anchors: [
        def("frontend/project/recovery-status.tsx", `"${label}"`),
        ren(
          `frontend/project/find/find-tab-${key}.tsx`,
          `<ProjectRecoveryStatus project_id={project_id} kind="${kind}" />`,
        ),
      ],
      usedIn: [bold("files", label)],
    }),
  ),

  // Virtual machines
  ...(
    [
      ["connect", "Connect", "> Connect <"],
      ["manage-account-vms", "Manage account VMs", "> Manage account VMs <"],
      ["stop", "Stop", '? "Stop again" : "Stop"'],
      ["start", "Start", "> Start <"],
      ["manage", "Manage", ">Manage<"],
      [
        "change-deletion-deadline",
        "Change deletion deadline",
        '"Change deletion deadline"',
      ],
    ] as const
  ).map(
    ([key, label, text]): UiVocabularyEntry => ({
      id: `vms.${key}`,
      label,
      anchors: [
        def(key === "stop" || key === "start" ? VM_POWER_CONTROLS : VMS, text),
      ],
      // The docs name the Manage menu only through its items, as "Manage > …".
      usedIn: [
        key === "manage"
          ? { file: doc("projects"), text: "**Manage > " }
          : bold("projects", label),
      ],
    }),
  ),
  ...(
    [
      ["set-deletion-deadline", "Set deletion deadline"],
      ["change-machine-type", "Change machine type"],
      ["create-similar", "Create similar"],
      ["change-funding", "Change funding"],
      ["delete-vm", "Delete VM"],
    ] as const
  ).map(
    ([key, label]): UiVocabularyEntry => ({
      id: `vms.${key}`,
      label,
      anchors: [def(VMS, `"${label}"`)],
      usedIn: [{ file: doc("projects"), text: `Manage > ${label}` }],
    }),
  ),

  // Admin, account, collaboration and course
  ...(
    [
      ["user-search", "User Search"],
      ["site-licenses", "Site Licenses"],
    ] as const
  ).map(
    ([key, label]): UiVocabularyEntry => ({
      id: `admin.${key}`,
      label,
      anchors: [def(ADMIN_PAGE, `"${label}"`)],
      usedIn: [bold("admin", label)],
    }),
  ),
  {
    id: "admin.rootfs-images",
    label: "RootFS Images",
    anchors: [def(ADMIN_PAGE, '"RootFS Images"')],
    usedIn: [
      conventions("the RootFS Images admin page"),
      {
        file: entries("admin"),
        text: "Open the Admin -> RootFS Images section.",
      },
    ],
  },
  {
    id: "admin.customers.views",
    label: "Views",
    anchors: [def("frontend/admin/customers/index.tsx", ">Views<")],
    usedIn: [bold("admin", "Views")],
  },
  {
    id: "admin.outreach.view-observed",
    label: "View observed, no reply",
    anchors: [
      def("frontend/admin/customers/outreach.tsx", '"View observed, no reply"'),
    ],
    usedIn: [{ file: doc("admin") }],
  },
  ...(
    [
      ["account-id", "Account ID"],
      ["created", "Created"],
    ] as const
  ).map(
    ([key, label]): UiVocabularyEntry => ({
      id: `account.profile.${key}`,
      label,
      anchors: [
        def("frontend/account/settings/account-settings.tsx", `"${label}"`),
      ],
      usedIn: [bold("account", label)],
    }),
  ),
  {
    id: "collaborators.viewer-file-access",
    label: "Viewer file access",
    anchors: [
      def(
        "frontend/collaborators/viewer-read-policy.tsx",
        "Viewer file access",
      ),
    ],
    usedIn: [bold("research", "Viewer file access")],
  },
  // The People page in the sidebar is not the project's People settings
  // (settings.people); the support conventions tell the two apart.
  {
    id: "nav.people",
    label: "People",
    anchors: [
      // The sidebar section's header button, as shown (with its unread
      // count), and its label prop, which names the section and its Expand
      // or Collapse toggle.
      def(WORKSPACE_PAGE, "> People <PeopleUnreadBadge /> </Button>"),
      def(WORKSPACE_PAGE, 'label="People"'),
      def(
        "frontend/app/compact-agents-top-nav.tsx",
        "<> People <PeopleUnreadBadge /> </>",
      ),
      def("frontend/people/page.tsx", ">People</h1>"),
    ],
    usedIn: [conventions("The People page in the sidebar is a different page")],
  },
  ...(
    [
      ["conversations", "Project Conversations"],
      ["collaborators", "Collaborators"],
      ["invites", "Invites"],
    ] as const
  ).map(
    ([key, label]): UiVocabularyEntry => ({
      id: `people.tabs.${key}`,
      label,
      anchors: [
        def("frontend/people/page.tsx", `key: "${key}", label: "${label}",`),
      ],
      usedIn: [
        conventions(
          "with the tabs Project Conversations, Direct Messages, Collaborators and Invites",
        ),
      ],
    }),
  ),
  {
    id: "people.tabs.messages",
    label: "Direct Messages",
    anchors: [def("frontend/people/page.tsx", ': "Direct Messages",')],
    usedIn: [
      conventions(
        "with the tabs Project Conversations, Direct Messages, Collaborators and Invites",
      ),
    ],
  },
  {
    id: "people.invite",
    label: "Invite to projects",
    anchors: [
      def("frontend/people/collaborators.tsx", "Invite to projects</Button>"),
    ],
    usedIn: [conventions("A person's page there offers Invite to projects")],
  },
  {
    id: "editor.build-log",
    label: "Build Log",
    anchors: [
      def("frontend/frame-editors/qmd-editor/editor.ts", '"Build Log"'),
      def("frontend/frame-editors/rmd-editor/editor.ts", '"Build Log"'),
    ],
    usedIn: [
      bold("files", "Build Log"),
      bold("research-specialist", "Build Log"),
    ],
  },
  // The LaTeX editor's build controls (latex/build-papers)
  {
    id: "latex.output.build-tab",
    label: "Build",
    anchors: [
      msg(
        COMMON,
        "editor.build_control_and_log.title.short",
        'defaultMessage: "Build"',
      ),
      ren(
        "frontend/frame-editors/latex-editor/output.tsx",
        "intl.formatMessage(editor.build_control_and_log_title_short)",
      ),
    ],
    usedIn: [
      { file: doc("files"), text: "The **Build** tab in the output panel" },
    ],
  },
  {
    id: "latex.build.engine-menu",
    label: "Engine...",
    anchors: [
      def(LATEX_BUILD_COMMAND, 'placeholder="Engine..."'),
      ren(LATEX_BUILD_COMMAND, "options={engineOptions()}"),
    ],
    usedIn: [bold("files", "Engine...")],
  },
  ...(
    [
      ["pdflatex", "PDFLaTeX", 'LATEX_ENGINES = [ "PDFLaTeX",'],
      ["xelatex", "XeLaTeX", '"XeLaTeX",'],
      ["luatex", "LuaTex", '"LuaTex",'],
      ["shell-escape", "PDFLaTeX (shell-escape)", '"PDFLaTeX (shell-escape)",'],
      [
        "no-output-dir",
        "(no output dir)",
        'export const NO_OUTPUT_DIR = "(no output dir)";',
      ],
    ] as const
  ).map(
    ([key, label, text]): UiVocabularyEntry => ({
      id: `latex.build.engine.${key}`,
      label,
      anchors: [
        def(LATEX_ENGINES, text),
        ren(LATEX_BUILD_COMMAND, "options={engineOptions()}"),
      ],
      usedIn: [bold("files", label)],
    }),
  ),
  ...(
    [
      ["hardcoded", "Hardcoded build-command", "Hardcoded build-command"],
      ["rescan", "Rescan", '<Icon name="reload" /> Rescan'],
    ] as const
  ).map(
    ([key, label, text]): UiVocabularyEntry => ({
      id: `latex.build.${key}`,
      label,
      anchors: [def(LATEX_BUILD_COMMAND, text)],
      usedIn: [bold("files", label)],
    }),
  ),
  // The log tab of each build stage.
  ...(["Knitr", "SageTex", "PythonTeX"] as const).map(
    (label): UiVocabularyEntry => ({
      id: `latex.build.log.${label.toLowerCase()}`,
      label,
      anchors: [
        def(
          "frontend/frame-editors/latex-editor/types.ts",
          `label: "${label}"`,
        ),
        ren(
          "frontend/frame-editors/latex-editor/build.tsx",
          "const title = BUILD_SPECS[stage].label;",
        ),
      ],
      usedIn: [bold("files", label)],
    }),
  ),
  ...(
    [
      ["force-build", "Force Build", "command.generic.force_build.label"],
      ["clean", "Delete Aux Files", "command.generic.clean.label"],
    ] as const
  ).map(
    ([key, label, messageId]): UiVocabularyEntry => ({
      id: `latex.build.${key}`,
      label,
      anchors: [msg(GENERIC_COMMANDS, messageId, `defaultMessage: "${label}"`)],
      usedIn: [bold("files", label)],
    }),
  ),
  // The menu beside the Build button labels its items itself; there Delete
  // Aux Files is called Clean.
  ...(
    [
      ["force-build", "Force Build"],
      ["clean", "Clean"],
    ] as const
  ).map(
    ([key, label]): UiVocabularyEntry => ({
      id: `latex.build.menu.${key}`,
      label,
      anchors: [
        def(
          "frontend/frame-editors/latex-editor/output-control-build.tsx",
          `key: "${key}", label: "${label}",`,
        ),
        ren(
          LATEX_BUILD_COMMAND,
          "<BuildControls actions={actions} narrow={true} />",
        ),
      ],
      usedIn: [bold("files", label)],
    }),
  ),
  {
    id: "course.no-matching-license",
    label: "No matching site license found",
    anchors: [
      def(
        "frontend/course/configuration/student-pay.tsx",
        '"No matching site license found"',
      ),
    ],
    usedIn: [bold("teaching", "No matching site license found")],
  },
  {
    id: "course.create-shared-project",
    label: "Create Shared Project",
    anchors: [
      msg(
        COMMON,
        "course.create_shared_project",
        'defaultMessage: "Create Shared Project"',
      ),
    ],
    usedIn: [bold("teaching", "Create Shared Project")],
  },

  // Claude Code and an agent's CoCalc connector
  {
    id: "claude.connect-subscription",
    label: "Connect Claude Pro/Max",
    anchors: [
      def(
        "frontend/chat/claude-subscription-connect.tsx",
        '"Connect Claude Pro/Max"',
      ),
      ren(
        "frontend/agents/new-agent-harness-controls.tsx",
        "<ClaudeSubscriptionConnect",
      ),
    ],
    usedIn: [bold("claude-code", "Connect Claude Pro/Max")],
  },
  {
    // The heading that tells the first-run new-agent form, which has no
    // name or project choice, from the full form.
    id: "claude.first-run-form",
    label: "What would you like to work on?",
    anchors: [
      def(
        WORKSPACE_PAGE,
        '? "What would you like to work on?" : "What should your new agent do?"',
      ),
    ],
    usedIn: [bold("claude-code", "What would you like to work on?")],
  },
  {
    id: "agents.connector.cocalc",
    label: "CoCalc access",
    anchors: [
      def("frontend/agents/composer-connectors.tsx", 'label: "CoCalc access"'),
    ],
    usedIn: [{ file: doc("cocalc-access"), text: "**+ > CoCalc access**" }],
  },
  ...(
    [
      ["enable", "Enable CoCalc access"],
      ["save", "Save access"],
      ["remove", "Remove connector"],
    ] as const
  ).map(
    ([key, label]): UiVocabularyEntry => ({
      id: `agents.connector.${key}`,
      label,
      anchors: [
        def("frontend/agents/cocalc-connector.tsx", `> ${label} <`),
        ren("frontend/agents/composer-connectors.tsx", "<CocalcConnector"),
      ],
      usedIn: [bold("cocalc-access", label)],
    }),
  ),
];

const USERS_RETIRED =
  "Commit c2c669576c retired the Users rail entry so that project Settings is the single place to manage collaborators. The support conventions (conat/hub/api/admin-support.ts) say there is no Users tab on the left rail and that Quick Navigation opens Users as a flyout. Reversing the retirement needs the maintainer's agreement; if it happens, update those rules and the collaborator documentation.";

export const UI_VOCABULARY_FACTS: readonly UiVocabularyFact[] = [
  {
    id: "rail.users-retirement-test",
    file: "frontend/project/page/activity-bar-preferences.test.ts",
    kind: "present",
    text: "drops the retired users tab from stored activity bar preferences",
    reason: USERS_RETIRED,
  },
  {
    id: "rail.users-not-in-default-order",
    file: "frontend/project/page/activity-bar-preferences.ts",
    kind: "absent-between",
    after: "const DEFAULT_ORDER",
    before: "] as const;",
    text: '"users"',
    reason: USERS_RETIRED,
  },
  {
    id: "shares.sign-in-required",
    file: "server/public-directory-shares/index.ts",
    kind: "present",
    text: "anonymous public directory shares are not supported",
    reason:
      'The "Publish project files" guide (docs/src/content/projects.ts, sections "Share URLs and slugs" and "Viewer access model") says only someone signed in to the site can open an unlisted share. If the message only moved, point this fact at its new location. If anonymous shares become possible, update those sections, then this fact.',
  },
  {
    id: "recovery.status.snapshot-date-scheduled-only",
    file: "project-host/file-server.ts",
    kind: "present",
    text: ".filter(isISODate) .sort();",
    reason:
      'The Local snapshots status date comes from the newest date-named (scheduled) snapshot only, while Find searches every retained snapshot. The Files guide (docs/src/content/files.ts, "Find a retained file when its path is unknown") says so. If the filter only moved, point this fact at its new location. If the date starts counting other snapshots, update that paragraph, then this fact.',
  },
  {
    id: "latex.directive.builds-use-it",
    file: "apps/document-build/src/latex/config.ts",
    kind: "present",
    text: "if (directives.cocalc != null) { return { build_command: sanitizeLatexBuildCommand( directives.cocalc,",
    reason:
      'Every build reads a "% !TeX cocalc = ..." line from the document and uses its command before the saved one. The LaTeX guide (docs/src/content/files.ts, "Choose how the document builds") says builds use that command while the line is present. If the check only moved, point this fact at its new location; otherwise update that bullet, then this fact.',
  },
  {
    id: "latex.directive.saved-as-command",
    file: "frontend/frame-editors/latex-editor/actions.ts",
    kind: "present",
    text: "this.set_build_command(cocalc_cmd); this.setState({ build_command_hardcoded: true });",
    reason:
      'When the editor reads a "% !TeX cocalc = ..." line, it saves its command as the document\'s build command, which stays after the line is removed and the document is rescanned. The LaTeX guide (docs/src/content/files.ts, "Choose how the document builds") says so. If the code only moved, point this fact at its new location; otherwise update that bullet, then this fact.',
  },
  {
    id: "cli.install.site-release",
    file: "hub/servers/app/cli-distribution.ts",
    kind: "present",
    text: "const site = await r.site(); const { text, manifest } = await r.manifest(site.manifest);",
    reason:
      'When a site serves CLI releases, its /cli/install.sh is generated for the release the site currently serves, the one its /cli/site.json names; that installer has no release channel to choose. The CLI guide (docs/src/content/cli.ts, "Step 1: Install on your own computer") says the Unix installer installs that release. If the code only moved, point this fact at its new location; otherwise update that paragraph, then this fact.',
  },
  {
    id: "cli.install.standalone-fallback",
    file: "hub/servers/app/cli-distribution.ts",
    kind: "present",
    text: 'res.type("text/plain; charset=utf-8").send(legacyInstallScript());',
    reason:
      'A site that serves no CLI releases, whose /cli/site.json returns 404, answers /cli/install.sh with a short script that runs the standalone installer. The CLI guide (docs/src/content/cli.ts, "Step 1: Install on your own computer") says so. If the code only moved, point this fact at its new location; otherwise update that paragraph, then this fact.',
  },
  {
    id: "cli.install.standalone-default-channel",
    file: "cli/install.sh",
    kind: "present",
    text: 'CHANNEL="${COCALC_CLI_CHANNEL:-latest}"',
    reason:
      'The standalone installer, which /cli/install.sh runs on a site that serves no CLI releases, installs the latest channel unless COCALC_CLI_CHANNEL names another. The CLI guide (docs/src/content/cli.ts, "Step 1: Install on your own computer") says it defaults to the latest channel. If the default only moved, point this fact at its new location; otherwise update that paragraph, then this fact.',
  },
];

export const UI_VOCABULARY_ALIAS_EXCEPTIONS: readonly UiVocabularyAliasException[] =
  [
    {
      file: doc("files"),
      line: "The file explorer is the project file browser.",
      reason:
        "Describes the Files page in a section whose naming (Files or file explorer) awaits a product decision.",
    },
    {
      file: entries("files"),
      line: "A project file browser with folders, file types, and search",
      reason:
        "Summary of the same entry, whose naming awaits the same product decision.",
    },
  ];
