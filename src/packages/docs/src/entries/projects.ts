/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { DocsEntry } from "../types";
import { docsIcon, projectActionParameters } from "../helpers";
import { COLLABORATORS_BODY } from "../content/collaboration";
import {
  CREATE_PROJECT_BODY,
  PROJECT_LIST_BODY,
  PROJECT_SECRETS_BODY,
  PUBLISH_FILES_BODY,
  PUBLISH_ROOTFS_BODY,
  RSTUDIO_PROJECT_BODY,
  VIRTUAL_MACHINES_BODY,
} from "../content/projects";
import { CLOUD_DRIVE_BODY } from "../content/cloud-drive";
import { OPEN_TERMINAL_BODY } from "../content/terminal";
import { WEB_BROWSER_BODY } from "../content/web-browser";
import { RESEARCH_HANDOFF_BODY } from "../content/research";
import { ROOTFS_BODY } from "../content/jupyter";
import { TASKS_BODY } from "../content/files";

export const PROJECTS_ENTRIES: DocsEntry[] = [
  {
    actions: [
      {
        description: "Open the top-level Projects page.",
        executable: true,
        id: "projects.create.open",
        label: "Open projects",
      },
    ],
    audiences: ["agents", "instructors", "researchers", "students", "teams"],
    body: CREATE_PROJECT_BODY.trim(),
    category: "Projects",
    id: "projects.create-project",
    image: docsIcon(
      "/public/docs/create-project-5b221552.webp",
      "A new CoCalc project folder with notebook, terminal, and chat tools",
    ),
    lastReviewed: "2026-05-24",
    slug: "projects/create-project",
    status: "ready",
    summary:
      "Create a durable Linux workspace for files, notebooks, terminals, chat, and agents.",
    title: "Create a project",
  },
  {
    audiences: ["agents", "researchers", "teams"],
    body: RESEARCH_HANDOFF_BODY.trim(),
    category: "Projects",
    id: "projects.research-handoff",
    image: docsIcon(
      "/public/docs/create-project-5b221552.webp",
      "A CoCalc project containing notebooks, files, and chat",
    ),
    lastReviewed: "2026-09-11",
    noActionReason:
      "The walkthrough starts from the linked Essential projects page and uses files chosen by the reader.",
    searchKeywords:
      "essential research handoff resume reviewer notebook saved output recent browser coauthor",
    slug: "projects/research-handoff",
    status: "ready",
    summary:
      "Create and check a small analysis in Essential, save its context, and let a collaborator or viewer pick it up.",
    title: "Start and hand off a research task",
  },
  {
    actions: [
      {
        description:
          "Open the project Settings -> Environment -> Secrets panel.",
        executable: true,
        id: "settings.environment.secrets",
        label: "Open project secrets",
        parameters: projectActionParameters(),
      },
    ],
    audiences: ["agents", "researchers", "students", "teams"],
    body: PROJECT_SECRETS_BODY.trim(),
    category: "Projects",
    id: "projects.project-secrets",
    image: docsIcon(
      "/public/docs/project-secrets-ea9872ae.webp",
      "Project secrets mounted as protected read-only files",
    ),
    lastReviewed: "2026-09-11",
    searchKeywords:
      "project secrets environment variables CLI copy names overwrite conflicts missing mount refresh stdin",
    slug: "projects/project-secrets",
    status: "ready",
    summary:
      "Store runtime credentials as encrypted, read-only files, select secrets to copy with the CLI, and check mount-refresh results.",
    title: "Project secrets",
  },
  {
    actions: [
      {
        description: "Open a terminal in the active project.",
        executable: true,
        id: "project.terminal.open",
        label: "Open terminal",
        parameters: projectActionParameters(),
      },
    ],
    audiences: ["agents", "researchers", "students", "teams"],
    body: OPEN_TERMINAL_BODY.trim(),
    category: "Projects",
    id: "projects.open-terminal",
    image: docsIcon(
      "/public/docs/open-terminal-5c56d2b5.webp",
      "A project folder opening a durable terminal session",
    ),
    lastReviewed: "2026-05-24",
    slug: "projects/open-terminal",
    status: "ready",
    summary:
      "Use durable collaborative terminals backed by real project Linux processes.",
    title: "Open a terminal",
  },
  {
    audiences: ["agents", "instructors", "researchers", "students", "teams"],
    body: WEB_BROWSER_BODY.trim(),
    category: "Projects",
    id: "projects.web-browser",
    lastReviewed: "2026-10-10",
    searchKeywords:
      "web browser chromium chrome .browser shared browser agent take over hand back login sign in captcha playwright puppeteer cdp localhost test web app screenshot scrape forms run on my computer laptop connect X twitter membership internet",
    slug: "projects/web-browser",
    status: "ready",
    summary:
      "A real web browser in your project that agents drive while you watch, take over, and hand back; it can also run on your own computer.",
    title: "Use a web browser with agents",
  },
  {
    actions: [
      {
        description: "Open the top-level Projects page.",
        executable: true,
        id: "projects.list.open",
        label: "Open projects",
      },
    ],
    audiences: ["agents", "instructors", "researchers", "students", "teams"],
    body: PROJECT_LIST_BODY.trim(),
    category: "Projects",
    id: "projects.project-list",
    image: docsIcon(
      "/public/docs/create-project-5b221552.webp",
      "A projects page with recent work and a create-project control",
    ),
    lastReviewed: "2026-05-25",
    slug: "projects/project-list",
    status: "ready",
    summary:
      "Find, open, create, and organize the CoCalc projects you can access.",
    title: "Use the projects page",
  },
  {
    actions: [
      {
        description: "Open the virtual machines page in a selected project.",
        executable: true,
        id: "project.virtual-machines.open",
        label: "Open project VMs",
        parameters: projectActionParameters(),
      },
    ],
    audiences: ["agents", "instructors", "researchers", "students", "teams"],
    body: VIRTUAL_MACHINES_BODY.trim(),
    category: "Projects",
    id: "projects.virtual-machines",
    lastReviewed: "2026-08-13",
    requiredFeatures: ["compute-vms"],
    searchKeywords:
      "managed compute dedicated virtual machines vm ssh rsync scp rdp windows ubuntu home volume spot standard egress billing pricing gcp nebius gpu arm dns agent",
    slug: "projects/virtual-machines",
    status: "ready",
    summary:
      "Create and operate managed Linux or Windows VMs with SSH, stable DNS, GPUs, metered costs, and persistent storage.",
    title: "Virtual machines",
  },
  {
    audiences: ["agents", "instructors", "researchers", "students", "teams"],
    body: CLOUD_DRIVE_BODY.trim(),
    category: "Projects",
    id: "projects.cloud-drive",
    lastReviewed: "2026-12-23",
    noActionReason:
      "Reference page about how a drive works; it is chosen in the form that creates a VM.",
    requiredFeatures: ["compute-vms"],
    searchKeywords:
      "cloud drive cloud home /home persistent disk vm gpu save restore speed region provider move portable r2 rustic restic encrypted cache apt startup script not backed up rsync delete",
    slug: "projects/cloud-drive",
    status: "ready",
    summary:
      "How a VM's cloud drive (/home/user) moves between regions and providers, how long it takes, what it doesn't keep, and what happens when a save fails.",
    title: "VM cloud drive",
  },
  {
    audiences: ["agents", "instructors", "researchers", "students", "teams"],
    body: PUBLISH_FILES_BODY.trim(),
    category: "Projects",
    id: "projects.publish-files",
    image: docsIcon(
      "/public/docs/create-project-5b221552.webp",
      "A project file or folder with a read-only public share link",
    ),
    lastReviewed: "2026-08-06",
    noActionReason:
      "This page is normally opened from the publishing UI, so an action that reopens the same panel is redundant.",
    searchKeywords:
      "public exact file directory shares publish files folders whole project unlisted viewer copy slug legacy",
    slug: "projects/publish-files",
    status: "ready",
    summary:
      "Publish an exact file, a folder, or the whole project with an unlisted signed-in share link.",
    title: "Publish project files",
  },
  {
    actions: [
      {
        description: "Create a task file in the active project.",
        executable: true,
        id: "projects.tasks.open",
        label: "Create task file",
        parameters: projectActionParameters(),
      },
    ],
    audiences: ["agents", "instructors", "researchers", "students", "teams"],
    body: TASKS_BODY.trim(),
    category: "Projects",
    id: "projects.tasks",
    image: docsIcon(
      "/public/docs/tasks-07a6952f.webp",
      "A project task list with checked items, tags, and progress",
    ),
    lastReviewed: "2026-05-25",
    slug: "projects/tasks",
    status: "ready",
    summary:
      "Use task files for shared checklists, project plans, and durable TODO lists.",
    title: "Use task files",
  },
  {
    actions: [
      {
        description: "Open project Settings -> Environment -> Image.",
        executable: true,
        id: "settings.runtime.rootfs",
        label: "Open image",
        parameters: projectActionParameters(),
      },
    ],
    audiences: ["agents", "instructors", "researchers", "teams"],
    body: ROOTFS_BODY.trim(),
    category: "Projects",
    id: "projects.runtime-image",
    image: docsIcon(
      "/public/docs/runtime-image-09add8c9.webp",
      "A layered project image that defines a project's software stack",
    ),
    lastReviewed: "2026-05-24",
    searchKeywords:
      "rootfs runtime image project image software environment managed image",
    slug: "projects/runtime-image",
    status: "ready",
    summary:
      "Choose, customize, and reuse the Linux software stack for a project.",
    title: "Project images",
  },
  {
    actions: [
      {
        description: "Open the top-level Projects page.",
        executable: true,
        id: "projects.create.open",
        label: "Open projects",
      },
    ],
    audiences: ["researchers", "students", "teams"],
    body: RSTUDIO_PROJECT_BODY.trim(),
    category: "Projects",
    id: "projects.rstudio-project",
    image: docsIcon(
      "/public/docs/runtime-image-09add8c9.webp",
      "A layered project image that defines a project's software stack",
    ),
    lastReviewed: "2026-07-04",
    searchKeywords:
      "rstudio rstudio server r jupyter project image rootfs tidyverse",
    siteProfiles: ["cocalc-ai"],
    slug: "projects/rstudio-project",
    status: "ready",
    summary:
      "Create a CoCalc AI project with the RStudio and Jupyter image, then launch RStudio Server.",
    title: "Create a project with RStudio",
  },
  {
    actions: [
      {
        description: "Open project Settings -> Environment -> Image.",
        executable: true,
        id: "settings.runtime.rootfs.publish",
        label: "Open image publishing",
        parameters: projectActionParameters(),
      },
    ],
    audiences: ["agents", "instructors", "researchers", "teams"],
    body: PUBLISH_ROOTFS_BODY.trim(),
    category: "Projects",
    id: "projects.publish-rootfs",
    image: docsIcon(
      "/public/docs/runtime-image-09add8c9.webp",
      "A project image catalog entry with a public landing page and app launcher",
    ),
    lastReviewed: "2026-06-17",
    searchKeywords:
      "rootfs publish project image runtime image managed image catalog public slug discovery app launcher cli",
    slug: "projects/publish-rootfs",
    status: "ready",
    summary:
      "Publish project images with metadata, public slugs, discovery actions, app launchers, and CLI automation.",
    title: "Publish project images",
  },
  {
    actions: [
      {
        description: "Open project Settings -> People.",
        executable: true,
        id: "settings.people.collaborators",
        label: "Manage collaborators",
        parameters: projectActionParameters(),
      },
    ],
    audiences: ["instructors", "researchers", "students", "teams"],
    body: COLLABORATORS_BODY.trim(),
    category: "Projects",
    id: "projects.collaborators",
    image: docsIcon(
      "/public/docs/collaborators-8ce1955f.webp",
      "Collaborators sharing a project folder with realtime cursors",
    ),
    lastReviewed: "2026-10-21",
    searchKeywords:
      "collaborator viewer reviewer read-only access selected files directories invitation read policy promote revoke remove authorized_keys ssh security",
    slug: "projects/collaborators",
    status: "ready",
    summary:
      "Invite collaborators or read-only reviewers, select visible files, and manage access as the work changes.",
    title: "Add project collaborators",
  },
];
