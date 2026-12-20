/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { cocalcCliInstallCommand } from "./consts/ui";
import { describesPublicPlus } from "./public-product-availability";
import { PUBLIC_PRODUCTS_PAGE_LINK } from "./public-products-content";
import {
  CANONICAL_PUBLIC_SITE_ORIGIN,
  isCanonicalPublicSiteHost,
} from "./public-site-policy";
import { trimTrailingSlashes } from "./linear-text";

export interface PublicFeatureCard {
  body: string;
  link?: { href: string; label: string };
  title: string;
}

export interface PublicFeatureSection {
  bullets?: string[];
  // Titled cards after the paragraphs, such as one card per option.
  cards?: PublicFeatureCard[];
  // When set, the bullets are collapsed under this label: a <details>
  // element on the page and in its crawler fallback.
  detailsLabel?: string;
  links?: Array<{ href: string; label: string }>;
  paragraphs?: string[];
  title: string;
}

export interface PublicFeaturePage {
  aliases?: string[];
  docsUrl?: string;
  // Short labels shown beside a feature page's hero and in its crawler
  // fallback.
  highlights?: string[];
  image?: string;
  index: boolean;
  // Link preview image, when it should differ from the page image.
  metadataImage?: string;
  metadataSummary?: string;
  metadataTitle?: string;
  // Short label for the feature sub-navigation (side rail and the
  // "Features" dropdown in the public top nav). Pages without a navLabel
  // do not appear there. Nav order follows the order of this array.
  navLabel?: string;
  sections?: PublicFeatureSection[];
  // Label of the sign-up link for signed-out visitors, on the page and in its
  // crawler fallback. It names CoCalc.ai and shows on cocalc.ai only: read it
  // through getPublicFeatureSignUpLabel in public-site-policy, which gives
  // other sites, and pages without one, PUBLIC_SIGN_UP_LABEL.
  signUpLabel?: string;
  slug: string;
  summary: string;
  tagline: string;
  title: string;
}

// Accept unprefixed catalog links authored relative to the site root, not
// URLs already resolved for a deployment. A catalog path may itself start with
// the deployment prefix. Preserve external URLs, queries, and fragments.
export function publicFeatureHref(
  catalogHref: string,
  basePath: string,
): string {
  if (!catalogHref.startsWith("/") || catalogHref.startsWith("//")) {
    return catalogHref;
  }
  return `${trimTrailingSlashes(basePath)}${catalogHref}`;
}

// The CLI and API page (/features/api). Its React page renders these
// sentences too.
export const PUBLIC_CLI_IN_PROJECTS =
  "Inside every CoCalc.ai project, agents use the CoCalc CLI to work with notebooks, terminals, the shared browser and other agents.";

export const PUBLIC_CLI_ON_YOUR_COMPUTER =
  "On your own computer, install the CLI to move files, run notebooks and start a Codex turn in a project.";

export const PUBLIC_CLI_TERMS =
  "Your use of CoCalc.ai through the CLI is covered by the CoCalc.ai Terms of Service, including their API Terms.";

export const PUBLIC_API_HTTP_INTEGRATIONS =
  "Use the HTTP API for targeted integrations with external services. Run computations against an authorized project and save the results as project files your team can reopen and review. Check the reference exposed by your deployment for available routes and permissions.";

export const PUBLIC_CLI_START_AUTOMATING =
  "Agents use the CLI in their projects. Use it, or the HTTP API, from your own scripts. If your integration depends on provisioning, scheduling, or deployment support, talk with us.";

// The page's section on installing the CLI on your own computer, after its
// two CLI sentences: the platforms the installer has builds for, the install
// command, Windows, and two commands to run from your computer, each with
// what it does. Both renderers show it.
export const PUBLIC_CLI_INSTALL_TITLE = "Install the CLI on your own computer";

export const PUBLIC_CLI_INSTALL_STEP =
  "On Linux (x64 or ARM64, with glibc) or macOS (Apple silicon or Intel), run this in a terminal:";

// The command installs the CLI from CoCalc.ai, on every site: the page
// describes the CLI that CoCalc.ai serves, and a site that serves no CLI
// releases answers its own /cli/install.sh with an older standalone installer.
export const PUBLIC_CLI_INSTALL_COMMAND = cocalcCliInstallCommand(
  CANONICAL_PUBLIC_SITE_ORIGIN,
);

export const PUBLIC_CLI_INSTALL_WINDOWS = "On Windows, install it inside WSL2.";

export const PUBLIC_CLI_COMPUTER_COMMANDS: readonly {
  code: string;
  text: string;
}[] = [
  {
    code: "cocalc project browser connect",
    text: "opens a Chrome browser on your computer that agents in a project can drive. Anything in the project then fully controls that browser, including opening files on your computer and addresses on your local network, so connect only projects you trust.",
  },
  {
    code: "cocalc project build <path>",
    text: "builds a saved LaTeX, Knitr, R Markdown or Quarto document in a project.",
  },
];

// What the feature pages say about CoCalc Plus, each a sentence of its own.
// Both renderers show these only where describesPublicPlus allows:
// getPublicFeaturePage leaves them out of the records elsewhere, and the React
// pages render them through PlusSentence. CoCalc Plus runs directly on the
// user's Linux computer or Apple silicon Mac, with its operating system and
// installed software; its installer has no Windows build.
export const PUBLIC_PLUS_FEATURE_LINES = {
  jupyter:
    "CoCalc Plus uses your computer's operating system and installed tools.",
  octave:
    "CoCalc Plus uses your computer's operating system and installed tools.",
  python:
    "Local CoCalc Plus uses your computer's operating system and installed software.",
  // On the React page only.
  pythonStorage:
    "Local Plus uses local storage and your computer's backup arrangements.",
  sage: "CoCalc Plus uses the software installed on your computer.",
} as const;

// The LaTeX page's bullet about TeX tools, with and without its CoCalc Plus
// clause.
const LATEX_TOOLS_BULLET = "Use a hosted image with the required TeX tools";
const LATEX_TOOLS_BULLET_WITH_PLUS = `${LATEX_TOOLS_BULLET}, or install the tools for local CoCalc Plus`;

// Only cocalc.ai can say this; see getPublicFeaturePage.
const RESEARCH_COMPUTE_COST_LINE =
  "On CoCalc.ai, creating a dedicated machine on your own account needs a paid membership, and its usage is billed to your account.";

export const PUBLIC_FEATURE_PAGES: PublicFeaturePage[] = [
  {
    slug: "research-compute",
    title: "Research Compute",
    navLabel: "Compute",
    metadataTitle: "CPU, RAM, and GPU Compute for Research",
    tagline: "Compute for demanding analysis and simulation.",
    summary:
      "Run the whole project on a dedicated machine or send notebook computation to a machine you already have.",
    metadataSummary:
      "Run a project on a dedicated machine or connect a notebook to a remote Jupyter kernel.",
    docsUrl: "/docs/hosts/choose-compute",
    index: true,
    signUpLabel: "Start on CoCalc.ai",
    sections: [
      {
        title: "Two ways to get more compute",
        paragraphs: [RESEARCH_COMPUTE_COST_LINE],
        cards: [
          {
            title: "Move the whole project to a dedicated machine.",
            body: "Its files, applications, and processes run on the machine you choose, including GPU machines.",
            link: {
              href: "/docs/hosts/project-hosts",
              label: "Use project hosts",
            },
          },
          {
            title: "Connect a notebook to a machine you already have.",
            body: "Keep the notebook in CoCalc while its kernel runs on your machine over SSH. Files are not synchronized.",
            link: {
              href: "/docs/jupyter/remote-kernels",
              label: "Remote Jupyter kernels",
            },
          },
        ],
      },
      {
        title: "Size the job from a representative run.",
        paragraphs: [
          "Record a smaller run's memory, CPU, GPU, and storage use, then choose a machine that fits. A listed machine may still be unavailable; check the live machine catalog before you plan around it.",
        ],
        detailsLabel: "Technical details",
        bullets: [
          "Parallel workers can share cores with other projects, so more visible cores do not always mean faster runs.",
          "GPU-enabled projects on a host can use all of the host's GPUs, and projects on the same host can use the same devices.",
          "Moving a project goes through backup and restore: saved files move to the new machine, but running processes and files in /tmp do not.",
          "A remote Jupyter kernel runs over SSH from a CoCalc project; files are not synchronized. Check that your project has the network access the connection needs.",
          "Save checkpoints and logs to files so a stopped or interrupted run can resume.",
          "Signed in to your account, the CoCalc CLI shows the hosts visible to you (cocalc host list) and the project-host catalog (cocalc host catalog).",
        ],
        links: [
          {
            href: "/docs/hosts/choose-compute",
            label: "Choose compute for research",
          },
        ],
      },
    ],
  },
  {
    slug: "jupyter-notebook",
    title: "Jupyter Notebooks",
    navLabel: "Jupyter",
    metadataTitle: "Online Jupyter Notebooks",
    tagline:
      "Collaborative notebooks with shared kernels and full edit history.",
    summary:
      "Use collaborative Jupyter notebooks when output, files, terminals, history, and review need to stay together.",
    metadataSummary:
      "Run collaborative Jupyter notebooks with cell chat, TimeTravel history, course workflows, and AI agent tools. Select a local or remote kernel with the language and packages your analysis needs.",
    image: "/public/features/cocalc-jupyter2-20170508.png",
    index: true,
    sections: [
      {
        title: "Run Jupyter notebooks online",
        paragraphs: [
          "Use hosted Jupyter notebooks without installing the hosted runtime on your computer. Computations can continue after you close a tab while their kernel runtime remains running.",
          `Choose an image, custom kernel, or registered remote kernel with the required language and packages. ${PUBLIC_PLUS_FEATURE_LINES.jupyter} Collaborators share the selected notebook kernel session.`,
        ],
        bullets: [
          "Real-time collaborative editing with visible cursors and shared kernel sessions",
          "Chat threads anchored to individual cells, plus TimeTravel edit history",
          "Course workflows for distributing, collecting, and grading notebook assignments",
          "CPU and memory gauges inform interrupt or restart decisions; save intermediate results before long runs",
        ],
      },
    ],
  },
  {
    slug: "latex-editor",
    title: "LaTeX Editor",
    navLabel: "LaTeX",
    metadataTitle: "Online LaTeX Editor",
    tagline: "Write papers, notes, and handouts collaboratively online.",
    summary:
      "Edit LaTeX in the browser with collaboration, build output, history, and project files close by.",
    metadataSummary:
      "Write LaTeX online with collaboration, PDF preview, source synchronization, anchored discussions and edit history. Use SageTeX, PythonTeX and Knitr when their tools are installed in the project.",
    image: "/public/features/latex-editor-main-20251003.png",
    index: true,
    sections: [
      {
        title: "Write LaTeX online",
        paragraphs: [
          "Edit LaTeX alongside its compiled PDF, use Sync to move from source to output, and inspect build diagnostics. Build on save and automatic source-to-PDF synchronization follow your editor settings.",
          "Collaborators edit the same document in real time, discussions attach to specific lines, and TimeTravel provides document edit history. Rich text widgets preview supported constructs; check the compiled PDF for final layout.",
        ],
        bullets: [
          LATEX_TOOLS_BULLET_WITH_PLUS,
          "Knitr, SageTeX, and PythonTeX builds require the corresponding language runtimes and packages",
          "Multi-file projects with a table of contents across subfiles",
          "Bibliographies, figures, and data live in the same project",
        ],
      },
    ],
  },
  {
    slug: "terminal",
    title: "Linux Terminal",
    navLabel: "Terminal",
    metadataTitle: "Online Linux Terminal",
    tagline: "A Linux terminal for you and your agents.",
    summary:
      "Agents run commands and save their work in the project. Open a terminal to check the output, rerun a command, or work directly.",
    metadataSummary:
      "Agents can run commands in a CoCalc project. Open its Linux terminal to check or rerun them, work with collaborators, and save outputs before the project stops.",
    image: "/public/landing/project-terminal-20260916.jpg",
    highlights: [
      "Agents can run project commands",
      "Files and results stay in the project",
      "Open a shell for direct control",
      "Share a live terminal with a collaborator",
    ],
    index: true,
    signUpLabel: "Start on CoCalc.ai",
    sections: [
      {
        title: "Run build tools, Git, and tests",
        paragraphs: [
          "The terminal has the software in your project's image. If your project has network access, add packages with the image's package manager, such as sudo apt-get install.",
        ],
        links: [
          { href: "/docs/terminal/use-terminal", label: "Use terminals" },
          {
            href: "/features/software-environment",
            label: "Learn about software environments",
          },
        ],
      },
      {
        title: "Bring a collaborator into the same shell",
        paragraphs: [
          "Collaborators on the project can open the same terminal and see the same output live.",
        ],
      },
      {
        title: "Let the agent work in your terminal",
        paragraphs: [
          "When AI is enabled for your site, account, and project, click the Agent button in a terminal's title bar, and the agent can read that session and run commands in it. Commands it runs on its own show in its chat, not in your terminal, so check the files and output, or rerun a command yourself.",
          "With network access, you can also install and run other command-line agents as ordinary Linux tools.",
        ],
      },
      {
        title: "Keep the result after the process ends",
        paragraphs: [
          "A browser disconnect does not itself terminate the backend shell. You can reconnect while the project runtime is still running. Project stops, restarts, failures, or a configured browser-idle timeout end running processes, even during a computation. Save logs and checkpoints so important jobs can resume.",
        ],
      },
    ],
  },
  {
    slug: "web-browser",
    title: "Web Browser",
    navLabel: "Browser",
    metadataTitle: "A Web Browser You Share With Your AI Agents",
    tagline: "A web browser for you and your agents.",
    summary:
      "Agents browse the web in a real Chromium that belongs to your project. Watch them work, take over to sign in or solve a CAPTCHA, then hand it back.",
    metadataSummary:
      "Give AI agents a real Chromium browser in your CoCalc project. Watch it live, take over for sign-ins and CAPTCHAs, test your own web app, and keep downloads in the project.",
    image: "/public/landing/project-web-browser-20261011.jpg",
    docsUrl: "/docs/projects/web-browser",
    highlights: [
      "Agents browse in a real Chromium",
      "Watch live, take over, hand back",
      "Sign in once; sign-ins stay encrypted",
      "Downloads land in ~/Downloads",
    ],
    index: true,
    signUpLabel: "Start on CoCalc.ai",
    sections: [
      {
        title: "Watch the agent, and step in when it needs you",
        paragraphs: [
          "An agent's browser appears live in its chat, and a .browser file is a browser of your own that you open like any document. Click Take over to sign in, enter a two-factor code, or solve a CAPTCHA; the agent waits until you hand it back, and can ask you to take over.",
          "Browsing the web needs a project with internet access; without it, the browser opens only the servers running in the project.",
        ],
        links: [
          { href: "/docs/projects/web-browser", label: "Use the web browser" },
        ],
      },
      {
        title: "Test the web app you are building",
        paragraphs: [
          "Start a development server in the project and ask an agent to click through it, fill in forms, and report what breaks. A new tab's start page lists the servers running in the project; the browser reaches them once it is on the project's network.",
        ],
      },
      {
        title: "Works with the tools agents already use",
        paragraphs: [
          "Agents drive it with the CoCalc CLI (open, click, type, read, screenshot), or connect Playwright, Puppeteer, or chrome-devtools-mcp to its DevTools endpoint. Files it downloads land in the project's ~/Downloads.",
        ],
      },
      {
        title: "Isolated, and light on resources",
        paragraphs: [
          "Each browser runs in a container of its own with Chromium's sandbox, and sees none of the project's files. Its sign-ins are encrypted with a project secret and kept outside the project's files and backups. It renders only as often as someone needs, so a browser nobody is watching costs almost nothing.",
        ],
      },
    ],
  },
  {
    slug: "linux",
    title: "Online Linux Environment",
    navLabel: "Linux",
    tagline: "A browser-based Linux workspace for technical projects.",
    summary:
      "Use CoCalc projects as collaborative Linux environments with editors, terminals, files, and web services.",
    metadataSummary:
      "Use a hosted Linux environment with collaborative editors and terminals, project storage, SSH, and web apps. Choose an image and check its software and storage policies.",
    image: "/public/features/cocalc-shell-script-run.png",
    index: true,
    sections: [
      {
        title: "A complete Linux environment online",
        paragraphs: [
          "Hosted projects provide a Linux environment. CoCalc Basic includes Ubuntu tools such as bash, Git, curl, and Python; other images can provide different packages and package managers.",
          "On images with sudo enabled, passwordless sudo installs packages inside the project container, not on its host machine. Installs in persistent home or writable system storage survive normal restarts and are included in project backups and moves.",
        ],
        bullets: [
          "Persistent home directory, configurable snapshot retention, and completed off-host backup recovery points",
          "Inspect detected HTTP apps and configure their readiness, base path, and proxy settings",
          "SSH, scp, sftp, and rsync access, including project-to-project SSH",
          "Inspect memory and CPU usage, then check access, compatible hardware, and backup freshness before a host move",
        ],
      },
    ],
  },
  {
    slug: "x11",
    title: "Linux Graphical Applications",
    navLabel: "X11",
    metadataTitle: "Run Linux Graphical Applications Online",
    tagline: "Wayland and X11 applications streamed into your browser.",
    summary:
      "Run Linux GUI applications in a shared project with compatible graphical support, clipboard permissions, sound, and application launchers.",
    metadataSummary:
      "Stream Wayland and X11 application windows from a Linux project with graphical support. Share a live display, use browser clipboard permissions and PipeWire audio, and choose compatible launchers.",
    docsUrl: "/app-docs/terminal/graphical-applications",
    index: true,
    sections: [
      {
        title: "Linux GUI applications in the browser",
        paragraphs: [
          "In a Linux project with graphical support installed, open an .x11 file and launch Wayland or X11 applications. Automatic dependency installation needs compatible package tools and sudo permissions.",
          "CoCalc embeds Blit's headless Wayland compositor and uses xwayland-satellite for X11 compatibility, so applications appear as focused browser surfaces instead of inside a traditional remote desktop.",
        ],
        bullets: [
          "Browser clipboard and PipeWire application audio",
          "Install-on-demand launchers and a ready-made X11 software environment",
          "One shared live display; stopping the project or graphical app ends its running applications",
          "Check DISPLAY in the running graphical terminal before launching X11 programs from another terminal or notebook in the same project runtime",
        ],
        links: [{ href: "https://blit.sh/", label: "Learn about Blit" }],
      },
    ],
  },
  {
    slug: "software-environment",
    title: "Software Environments",
    navLabel: "Software",
    metadataTitle: "Online Software Environments",
    tagline: "Pick the software image your project runs on.",
    summary:
      "Choose a software image per project — from lean base systems to full scientific stacks — and customize it from there.",
    metadataSummary:
      "Choose an available image for a hosted CoCalc project, from a lean base to a scientific stack. Check included software, customize persistent storage, and record versions for reruns.",
    index: true,
    sections: [
      {
        title: "Pick the software, keep your changes",
        paragraphs: [
          "Hosted CoCalc projects use runtime images. Check the catalog entry for included languages, kernels, apps, version, and compatible hardware; choosing a GPU image does not provide GPU hardware.",
          "Installs in persistent home or writable system storage survive normal restarts. Publish a configured system environment for a team or course, preserving research data separately from the image.",
        ],
        bullets: [
          "Check catalog software, versions, and release channels before selecting an image",
          "Changing a running project's image queues a restart; one previous image is retained for rollback",
          "Build custom images from a declarative recipe or a Binder-style repository",
          "Managed base-image layers do not use project disk quota; writable project files and changes do",
        ],
      },
    ],
  },
  {
    slug: "ai",
    aliases: ["openai-chatgpt"],
    title: "AI Agents in CoCalc",
    navLabel: "AI Agents",
    metadataTitle: "AI Agents",
    // The page's headline, except where util/public-ai-page-content.ts names
    // Claude Code in it.
    tagline:
      "Run AI agents where files, notebooks, compute, and teams stay together.",
    summary:
      "Use integrated Codex or terminal-based agents alongside your files, notebooks, terminals, review notes, and collaborators.",
    metadataSummary:
      "Use integrated Codex near files, notebooks, terminals, screenshots, patches, review notes, and live notebook state, or run other agents as terminal tools.",
    image: "/public/features/chatgpt-fix-code.png",
    metadataImage: "/public/landing/cocalc-brand-social-20260925.png",
    docsUrl: "/docs/ai/codex-chat",
    index: true,
    // The page's agent cards, under "Use the agent interface that fits the
    // task." Both renderers take them from getPublicAiCards in
    // util/public-ai-page-content.ts, which adds a line on hosted sites.
    sections: [
      {
        title: "Integrated Codex and Claude Code",
        paragraphs: [
          "Codex works with project files, terminals, commands, and live notebook state through CoCalc's project chat. On sites that enable it, Claude Code is integrated too. Both use your own subscription or API key: a ChatGPT plan or OpenAI API key for Codex, and a Claude Pro or Max subscription or an Anthropic API key for Claude Code. On sites whose memberships include AI usage, Codex can also use that allowance.",
        ],
        links: [
          { href: "/docs/ai/codex-chat", label: "Read the Codex guide" },
          {
            href: "/docs/ai/claude-code",
            label: "Claude Code in CoCalc",
          },
        ],
      },
      {
        title: "Terminal-based agents",
        paragraphs: [
          "Install and run other command-line agents as ordinary Linux tools in a project terminal.",
        ],
        links: [
          { href: "/features/terminal", label: "Explore terminal workflows" },
        ],
      },
    ],
  },
  {
    slug: "whiteboard",
    title: "Whiteboard & Slides",
    navLabel: "Whiteboard",
    metadataTitle: "Whiteboard & Slides",
    tagline: "A collaborative technical canvas for math, code, and sketches.",
    summary:
      "Use a collaborative canvas with markdown, KaTeX, Jupyter cells, multiple pages and JSONL documents. Run connected code cells as a rooted tree with an available kernel.",
    metadataSummary:
      "Use collaborative whiteboards for math, diagrams and Jupyter cells. Run Tree follows a rooted code-cell tree; TimeTravel reviews document history rather than restoring live kernel state.",
    image: "/public/features/whiteboard-sage.png",
    index: true,
  },
  {
    slug: "slides",
    title: "Slides",
    navLabel: "Slides",
    tagline: "Present from slide-sized technical whiteboards.",
    summary:
      "Build editable decks from slide-sized whiteboard pages with markdown, math, diagrams and Jupyter cells. Running code needs an available kernel; shared previews show stored content.",
    metadataSummary:
      "Present collaborative technical slides in a project with markdown, math, diagrams and Jupyter cells, and use an available kernel for live code execution.",
    image: "/public/features/whiteboard-sage.png",
    index: false,
  },
  {
    slug: "teaching",
    title: "Teaching a Course",
    navLabel: "Teaching",
    tagline:
      "Run technical courses and labs with shared infrastructure and grading tools.",
    summary:
      "Manage assignments, shared environments, collection, grading, and student help for technical courses and labs.",
    metadataSummary:
      "Organize assignments, distribute files, collect work, and grade notebooks or other project files with a workflow built for technical courses, labs, and training environments.",
    image: "/public/features/cocalc-course-assignments-2019.png",
    index: true,
    sections: [
      {
        title: "Designed for technical classes",
        bullets: [
          "Course management for assignments and shared course resources",
          "Notebook grading workflows including nbgrader support",
          "A single environment for coding, computation, handouts, and collaboration",
        ],
      },
    ],
  },
  {
    slug: "exam-scratchpads",
    title: "Computational Exam Scratchpads",
    navLabel: "Exams",
    metadataTitle: "Secure Computational Scratchpads for In-Person Exams",
    tagline:
      "Give every student a clean, temporary notebook environment on dedicated compute.",
    summary:
      "Run browser-based Jupyter and computational scratchpads with a frozen software environment, disabled outbound networking, configurable capacity, and automatic erasure.",
    metadataSummary:
      "CoCalc exam scratchpad hosts provide ephemeral, network-isolated Jupyter projects for in-person university exams on instructor-controlled dedicated compute.",
    docsUrl: "/docs/hosts/exam-scratchpads",
    index: false,
    sections: [
      {
        title: "A calculator, not another assessment platform",
        paragraphs: [
          "Students receive anonymous computational scratch space and copy answers into the institution's existing assessment workflow or onto paper. CoCalc does not require exam questions, student identities, submissions, grading, or proctoring.",
        ],
      },
      {
        title: "Predictable software and capacity",
        bullets: [
          "Freeze one RootFS image and digest for the whole exam",
          "Choose CPU, memory, disk, and maximum simultaneous projects",
          "Use Jupyter, files, kernels, and optionally terminals",
          "Run on an on-demand private host sized for the exam window",
        ],
      },
      {
        title: "Ephemeral by design",
        bullets: [
          "Disable outbound project networking and verify it before admission opens",
          "Disable backups and snapshots for exam projects",
          "Erase every project and its TimeTravel history at the deadline",
          "Automatically power off compute while retaining the reusable host and cached software",
        ],
      },
    ],
  },
  {
    slug: "python",
    title: "Python",
    navLabel: "Python",
    metadataTitle: "Online Python Environment",
    tagline: "A scientific Python environment you can shape yourself.",
    summary:
      "Use Python in Jupyter notebooks, scripts, terminals, JupyterLab, and VS Code. Choose an environment and available compute for your workload.",
    metadataSummary:
      "Use Python online with Jupyter notebooks, scripts, terminals, and web apps. Select and verify the environment used by each tool; use compatible hosted GPU resources where available.",
    image: "/public/features/jupyter-classic-20260817.png",
    index: true,
    sections: [
      {
        title: "A full Python environment online",
        paragraphs: [
          `Hosted CoCalc projects run the software supplied by their selected Linux image. Choose a Python image for scientific work. ${PUBLIC_PLUS_FEATURE_LINES.python}`,
          "Install dependencies in the intended environment using the tools and permissions available. Record versions and install locations, and check HOME and RootFS retention before relying on a restore or move.",
        ],
        bullets: [
          "Python images ship NumPy, pandas, SciPy, scikit-learn, SymPy, matplotlib, and JupyterLab",
          ".py files with a terminal pane next to the source, Jupyter notebooks, and real Linux terminals",
          "With the required software installed, JupyterLab and VS Code launch from Apps and can select their own Python environment",
          "Choose available hosted capacity and verify GPU access from the selected kernel before training",
          "Flask, FastAPI, and other Python web apps run behind an authenticated project URL",
        ],
      },
    ],
  },
  {
    slug: "r-statistical-software",
    title: "R Statistical Software",
    navLabel: "R",
    metadataTitle: "R Statistical Software Online",
    tagline: "Use R when statistics is part of a larger project workflow.",
    summary:
      "Work with R in Jupyter notebooks, a browser-based IDE, terminals, scripts, RMarkdown and Quarto documents, knitr LaTeX papers, and shared course projects.",
    metadataSummary:
      "Use R online in a collaborative project. Choose an image with the R kernel, IDE, and document tools needed for notebooks, RMarkdown, Quarto, knitr, or scripts.",
    image: "/public/features/cocalc-r-hero-ggplot2-20260731.png",
    index: true,
    sections: [
      {
        title: "R statistical software online",
        paragraphs: [
          "Select an R environment with the required tools, then use its notebook kernel, IDE launcher, document renderer, or terminal for the task.",
          "Keep data, package requirements, notebooks, and reports in the same project. Record versions and checked outputs for reruns; TimeTravel covers supported collaborative editors, not every filesystem change.",
        ],
        bullets: [
          "CoCalc renders .Rmd files with rmarkdown::render and .qmd files with quarto render",
          ".Rnw and .Rtex knitr documents build in the LaTeX editor with forward and inverse search",
          "Images with Shiny and its bundled example offer a project app through the authenticated proxy",
          "Installs in persistent project storage survive normal restarts; running jobs need logs and checkpoints",
        ],
      },
    ],
  },
  {
    slug: "julia",
    title: "Julia",
    navLabel: "Julia",
    metadataTitle: "Run Julia Online",
    tagline: "Use Julia in notebooks, terminals, Pluto, and source files.",
    summary:
      "Run Julia in Jupyter notebooks, Pluto, package environments, source files, and terminals.",
    metadataSummary:
      "Run Julia online in a collaborative CoCalc project: the Julia image with its Jupyter kernel, Pluto reactive notebooks, VS Code in the browser, package environments that live with your files, and .jl scripts in a real Linux terminal.",
    image: "/public/features/julia-jupyter.png",
    index: true,
    sections: [
      {
        title: "Run Julia online",
        paragraphs: [
          "Run Julia in your browser without installing anything: start a project on the Julia image and it comes with the Julia Jupyter kernel, Pluto for reactive notebooks, and VS Code in the browser.",
          "Keep data, notebooks, and environment records in the shared project. Collaborators should verify the Julia version and active environment before comparing results.",
        ],
        bullets: [
          "Julia notebooks with real-time collaboration, cell chat, and TimeTravel history",
          "Pluto reactive notebooks start from the project's Apps panel, with bundled examples",
          "Keep Project.toml and Manifest.toml with the analysis to record dependencies and resolved versions",
          ".jl files open in the collaborative editor with a one-click julia REPL",
          "Terminal computations can continue after browser disconnect while the project runtime remains running",
        ],
      },
    ],
  },
  {
    slug: "sage",
    title: "SageMath",
    navLabel: "SageMath",
    metadataTitle: "Use SageMath Online",
    tagline:
      "Use SageMath in the collaborative environment with deep roots in Sage.",
    summary:
      "Use SageMath for computational math in notebooks, courses, SageTeX documents, and research.",
    metadataSummary:
      "Use a hosted Sage image for collaborative notebooks, the sage command line and teaching. SageTeX needs matching TeX tools; long computations also need a running project runtime.",
    image: "/public/features/sagemath-jupyter.png",
    index: true,
    sections: [
      {
        title: "Use SageMath online",
        paragraphs: [
          `Choose a hosted Sage image with its Sage Jupyter kernel, command-line REPL and .sage support. ${PUBLIC_PLUS_FEATURE_LINES.sage} Check the image, Sage version and additional packages before reproducing a calculation.`,
          "Sage images select the SageMath kernel by default. With Sage and compatible TeX tools installed, the LaTeX build pipeline can run the SageTeX stage. Inspect the build logs and PDF after changes.",
        ],
        bullets: [
          "SageMath notebooks with real-time collaboration and TimeTravel history",
          "SageTeX: embed live Sage computations in LaTeX papers and handouts",
          "Legacy .sagews opening can reuse an existing notebook; conversion creates source cells without historical outputs",
          "Configure student Sage environments and choose the nbgrader grading location and dependencies",
        ],
      },
    ],
  },
  {
    slug: "octave",
    title: "GNU Octave",
    navLabel: "Octave",
    metadataTitle: "Run GNU Octave Online",
    tagline: "Run Octave online in notebooks, scripts, and terminals.",
    summary:
      "Use GNU Octave for MATLAB-style numerical computing in collaborative projects with notebooks, .m files, terminals, plots, and teaching workflows.",
    metadataSummary:
      "Use an available hosted Octave image for notebooks, .m files, terminals and collaboration. Check package requirements, installation locations and configured backup coverage.",
    image: "/public/features/cocalc-octave-sombrero-20260811.png",
    index: true,
    sections: [
      {
        title: "Run GNU Octave online",
        paragraphs: [
          `GNU Octave provides largely MATLAB-compatible numerical computing. A hosted Octave image supplies the tools, while system installation permissions and snapshot coverage depend on the image and deployment. ${PUBLIC_PLUS_FEATURE_LINES.octave}`,
          "Octave is the default Jupyter kernel on the Octave image, and .m files open with Octave syntax highlighting. Terminal work can continue after a browser disconnect while its project runtime remains running.",
        ],
        bullets: [
          "Octave built from source with the statistics, control, signal, image, optim, and symbolic packages",
          "Jupyter kernels for Octave and Python, plus JupyterLab from the project's Apps panel",
          ".m files open in the collaborative editor with a one-click octave shell",
          "Collaborative editing and document history, with backup coverage checked for the project and file locations",
        ],
      },
    ],
  },
  {
    slug: "api",
    title: "CLI and API",
    navLabel: "CLI and API",
    tagline: "The CLI your agents use, and your scripts can too.",
    // Both renderers follow it with the install section above.
    summary: `${PUBLIC_CLI_IN_PROJECTS} ${PUBLIC_CLI_ON_YOUR_COMPUTER}`,
    metadataSummary: PUBLIC_CLI_IN_PROJECTS,
    image: "/public/features/api-screenshot.png",
    index: true,
    sections: [
      {
        title: "Use cases",
        paragraphs: [PUBLIC_API_HTTP_INTEGRATIONS],
        bullets: [
          "Call documented endpoints available on your deployment",
          "Use scoped credentials and the permissions required by each operation",
          "Save result artifacts independently of returned command output",
        ],
      },
      {
        title: "Start automating",
        paragraphs: [PUBLIC_CLI_START_AUTOMATING],
      },
      {
        title: "Terms",
        paragraphs: [PUBLIC_CLI_TERMS],
        links: [
          {
            href: `${CANONICAL_PUBLIC_SITE_ORIGIN}/policies/terms`,
            label: "CoCalc.ai Terms of Service",
          },
          {
            href: `${CANONICAL_PUBLIC_SITE_ORIGIN}/policies/terms#api-terms`,
            label: "API Terms",
          },
        ],
      },
    ],
  },
  {
    slug: "compare",
    title: "CoCalc vs AI Agent Sandboxes",
    navLabel: "Compare",
    tagline: "Choose the execution model that matches the work.",
    summary:
      "Compare CoCalc's persistent shared projects with API-first agent sandboxes, then choose based on who needs to use and review the environment.",
    metadataSummary:
      "Compare CoCalc's persistent shared projects with API-first AI agent sandboxes for collaboration, review, durable project work, and deployment.",
    index: true,
    sections: [
      {
        title: "Shared project or agent sandbox?",
        paragraphs: [
          "Agent sandboxes are built to launch isolated execution environments from an API or SDK. Some support persistent files, snapshots, pause and resume, or full virtual machines. CoCalc is built around a persistent shared project that people and agents open and use together.",
        ],
      },
      {
        title: "Choose an agent sandbox when",
        bullets: [
          "You are embedding isolated code execution inside an agent product",
          "Programmatic lifecycle, concurrency, and per-run environments are the main requirements",
          "People will review results somewhere outside the execution environment",
        ],
      },
      {
        title: "Choose CoCalc when",
        bullets: [
          "People and agents work directly in the same notebooks, files, documents, terminals, and services",
          // Per site: see getPublicCompareSections in public-compare-content.
          "Collaborators need live work and history in the same project",
          "The work must persist across sessions, collaborators, reviews, and handoffs",
          // Names only the products the public pages show: see
          // getPublicCompareSections.
          "You need a hosted service, a local or single-VM installation, or a customer-operated private deployment path",
        ],
      },
      {
        title: "Check the operating boundary",
        paragraphs: [
          "Use the product and compute guides to confirm what is available for your deployment, account, and workload. If your design requires automatic fleets of per-run environments, GPU autoscaling, or exclusive GPU capacity, evaluate infrastructure built for those requirements.",
        ],
        links: [
          { href: "/features/ai", label: "Explore agent workflows" },
          {
            href: "/docs/hosts/choose-compute",
            label: "Evaluate research compute",
          },
          {
            href: `/${PUBLIC_PRODUCTS_PAGE_LINK.href}`,
            label: PUBLIC_PRODUCTS_PAGE_LINK.label,
          },
        ],
      },
    ],
  },
  {
    slug: "icons",
    title: "Feature Assets",
    tagline: "Legacy asset references used by older public links.",
    summary:
      "This route is kept available so older links to feature assets still resolve cleanly.",
    index: false,
  },
  {
    slug: "i18n",
    title: "Internationalization",
    tagline: "Localization and translation support across the public site.",
    summary:
      "CoCalc supports translated public pages and localized product interfaces.",
    index: false,
  },
];

const PUBLIC_FEATURE_PAGE_MAP = new Map<string, PublicFeaturePage>();

for (const page of PUBLIC_FEATURE_PAGES) {
  PUBLIC_FEATURE_PAGE_MAP.set(page.slug, page);
  for (const alias of page.aliases ?? []) {
    PUBLIC_FEATURE_PAGE_MAP.set(alias, page);
  }
}

// Research Compute on a site other than cocalc.ai, such as a
// customer-operated Launchpad or Rocket site: without the cost line, which
// describes CoCalc.ai's memberships and billing, and with the default sign-up
// label instead of "Start on CoCalc.ai".
const RESEARCH_COMPUTE_PAGE = PUBLIC_FEATURE_PAGE_MAP.get("research-compute")!;
const RESEARCH_COMPUTE_PAGE_ELSEWHERE: PublicFeaturePage = {
  ...RESEARCH_COMPUTE_PAGE,
  signUpLabel: undefined,
  sections: RESEARCH_COMPUTE_PAGE.sections?.map((section) => ({
    ...section,
    paragraphs: section.paragraphs?.filter(
      (paragraph) => paragraph !== RESEARCH_COMPUTE_COST_LINE,
    ),
  })),
};

// The text without its sentences about CoCalc Plus.
function withoutPlusLines(text: string): string {
  return Object.values(PUBLIC_PLUS_FEATURE_LINES).reduce(
    (result, line) => result.replace(` ${line}`, ""),
    text === LATEX_TOOLS_BULLET_WITH_PLUS ? LATEX_TOOLS_BULLET : text,
  );
}

function mentionsPlus(page: PublicFeaturePage): boolean {
  return (page.sections ?? []).some(({ bullets = [], paragraphs = [] }) =>
    [...bullets, ...paragraphs].some((text) => withoutPlusLines(text) !== text),
  );
}

// Each page that describes CoCalc Plus, and the same page without those
// sentences.
const PAGES_WITHOUT_PLUS = new Map<PublicFeaturePage, PublicFeaturePage>(
  PUBLIC_FEATURE_PAGES.filter(mentionsPlus).map((page) => [
    page,
    {
      ...page,
      sections: page.sections?.map((section) => ({
        ...section,
        bullets: section.bullets?.map(withoutPlusLines),
        paragraphs: section.paragraphs?.map(withoutPlusLines),
      })),
    },
  ]),
);

export function getPublicFeaturePage(
  slug?: string,
  config?: { cocalc_product?: string; dns?: string },
): PublicFeaturePage | undefined {
  const page = getSitePublicFeaturePage(slug, config);
  // Sentences about CoCalc Plus show only where describesPublicPlus allows.
  return page != null && !describesPublicPlus(config)
    ? (PAGES_WITHOUT_PLUS.get(page) ?? page)
    : page;
}

function getSitePublicFeaturePage(
  slug?: string,
  config?: { cocalc_product?: string; dns?: string },
): PublicFeaturePage | undefined {
  if (!slug) return;
  const page = PUBLIC_FEATURE_PAGE_MAP.get(slug);
  // CoCalc Plus runs one local project, without the project hosts the web
  // browser runs on, and its docs leave the browser out.
  if (page?.slug === "web-browser" && config?.cocalc_product === "plus") {
    return;
  }
  // Omitted config is the authoring catalog. Renderers supply config even
  // before the product is known, so unavailable compute links stay hidden.
  if (
    page?.slug === "research-compute" &&
    config !== undefined &&
    config.cocalc_product !== "launchpad" &&
    config.cocalc_product !== "rocket"
  ) {
    return;
  }
  // cocalc.ai is Launchpad on the canonical host. `config.dns` is the request
  // host on both sides: the crawler fallback reads it from the request, and
  // /customize sets it from the Host header for the browser.
  if (
    page?.slug === "research-compute" &&
    config !== undefined &&
    !(
      config.cocalc_product === "launchpad" &&
      isCanonicalPublicSiteHost(config.dns)
    )
  ) {
    return RESEARCH_COMPUTE_PAGE_ELSEWHERE;
  }
  return page;
}

export function getPublicFeatureIndexPages(config?: {
  cocalc_product?: string;
}): PublicFeaturePage[] {
  return PUBLIC_FEATURE_PAGES.filter(
    (page) => page.index && getPublicFeaturePage(page.slug, config) != null,
  );
}

// The feature sub-navigation (side-rail pills on the feature pages and the
// "Features" dropdown in the public top nav), derived from the page
// definitions above: every page with a navLabel, in definition order.
export const PUBLIC_FEATURE_NAV_ITEMS: ReadonlyArray<{
  label: string;
  slug: string;
}> = PUBLIC_FEATURE_PAGES.filter((page) => page.navLabel != null).map(
  (page) => ({ label: page.navLabel!, slug: page.slug }),
);
