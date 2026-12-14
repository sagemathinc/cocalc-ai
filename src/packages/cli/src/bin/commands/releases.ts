/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { readFile } from "node:fs/promises";
import type { HubApi } from "@cocalc/conat/hub/api";
import {
  APPENDABLE_RELEASE_EVENT_KINDS,
  RELEASE_REVIEW_VERDICTS,
  type ReleaseEventKind,
  type ReleaseReviewVerdict,
} from "@cocalc/conat/hub/api/releases";
import { isValidUUID } from "@cocalc/util/misc";
import { releasePlanSha256 } from "@cocalc/util/release-plan";
import { Command } from "commander";
import { parseExpires } from "./release-approvals";

export type ReleasesCommandDeps = {
  withContext: (
    command: Command,
    label: string,
    fn: (ctx: { hub: Pick<HubApi, "releases"> }) => Promise<unknown>,
  ) => Promise<void>;
  readText?: (path: string) => Promise<string>;
};

const MAX_FILE_BYTES = 1024 * 1024 + 4096;

function requiredText(value: string | undefined, label: string): string {
  const text = `${value ?? ""}`.trim();
  if (!text) throw new Error(`${label} must not be empty`);
  return text;
}

function releaseNumber(value: string): number {
  const n = Number(`${value ?? ""}`.trim());
  if (!Number.isInteger(n) || n < 1) {
    throw new Error("release number must be a positive integer");
  }
  return n;
}

function sha256(value: string, label: string): string {
  const s = `${value ?? ""}`.trim().toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(s)) throw new Error(`${label} must be a SHA-256`);
  return s;
}

async function readJsonObject(
  path: string,
  label: string,
  readText: (path: string) => Promise<string>,
): Promise<Record<string, unknown>> {
  const text = await readText(requiredText(path, label));
  if (Buffer.byteLength(text, "utf8") > MAX_FILE_BYTES) {
    throw new Error(`${label} is too large`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error(`${label} must be JSON`);
  }
  if (parsed == null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`${label} must be a JSON object`);
  }
  return parsed as Record<string, unknown>;
}

export function registerAdminReleaseCommand(
  admin: Command,
  {
    withContext,
    readText = (path) => readFile(path, "utf8"),
  }: ReleasesCommandDeps,
): Command {
  const cmd = admin
    .command("release")
    .description(
      "release records: an immutable plan, its approval and its event timeline",
    );

  cmd
    .command("create")
    .description("store a draft release with its full resolved plan (admin)")
    .requiredOption("--title <text>", "short title")
    .requiredOption("--plan-file <path>", "the resolved plan (JSON object)")
    .requiredOption(
      "--binding-file <path>",
      "JSON: site, action, commits, digests (the hub computes plan_sha256)",
    )
    .option("--supersedes <number>", "the release this one replaces")
    .action(
      async (
        opts: {
          title: string;
          planFile: string;
          bindingFile: string;
          supersedes?: string;
        },
        command: Command,
      ) => {
        await withContext(command, "admin release create", async ({ hub }) => {
          const plan = await readJsonObject(
            opts.planFile,
            "--plan-file",
            readText,
          );
          const binding = await readJsonObject(
            opts.bindingFile,
            "--binding-file",
            readText,
          );
          for (const key of Object.keys(binding)) {
            if (!["site", "action", "commits", "digests"].includes(key)) {
              throw new Error(`unknown --binding-file field: ${key}`);
            }
          }
          const expected = releasePlanSha256(plan);
          const release = await hub.releases.create({
            title: requiredText(opts.title, "--title"),
            site: binding.site as string,
            action: binding.action as string,
            commits: binding.commits as Record<string, string>,
            digests: binding.digests as Record<string, string>,
            plan,
            ...(opts.supersedes != null
              ? { supersedes: releaseNumber(opts.supersedes) }
              : {}),
          });
          if (release?.plan_sha256 !== expected) {
            throw new Error(
              `the hub stored a plan with hash ${release?.plan_sha256}, not ${expected}`,
            );
          }
          return release;
        });
      },
    );

  cmd
    .command("show <number>")
    .description("a release, its plan hash and its event timeline (admin)")
    .option("--plan", "include the full plan document")
    .action(
      async (number: string, opts: { plan?: boolean }, command: Command) => {
        await withContext(command, "admin release show", async ({ hub }) => {
          const got = await hub.releases.get({ number: releaseNumber(number) });
          return opts.plan ? got : { release: got.release, events: got.events };
        });
      },
    );

  cmd
    .command("list")
    .description("releases, newest first (admin)")
    .option("--limit <n>", "at most this many (1-500)", "50")
    .action(async (opts: { limit: string }, command: Command) => {
      await withContext(command, "admin release list", async ({ hub }) =>
        hub.releases.list({ limit: Number(opts.limit) }),
      );
    });

  cmd
    .command("approve <number>")
    .description(
      "approve a draft release's stored plan (admin; fresh auth with a second factor)",
    )
    .requiredOption(
      "--plan-sha256 <sha>",
      "the plan hash you reviewed (from 'release show'); refused unless it is the stored plan",
    )
    .requiredOption(
      "--consumer-account-id <uuid>",
      "the only account that may consume the approval (the runner's account)",
    )
    .requiredOption("--reason <text>", "audit reason")
    .option(
      "--expires <duration>",
      "time to expiry, e.g. 3600, 90m or 4h",
      "4h",
    )
    .option("--yes", "confirm approving this release")
    .action(
      async (
        number: string,
        opts: {
          planSha256: string;
          consumerAccountId: string;
          reason: string;
          expires: string;
          yes?: boolean;
        },
        command: Command,
      ) => {
        await withContext(command, "admin release approve", async ({ hub }) => {
          const n = releaseNumber(number);
          const plan_sha256 = sha256(opts.planSha256, "--plan-sha256");
          const consumer = `${opts.consumerAccountId ?? ""}`
            .trim()
            .toLowerCase();
          if (!isValidUUID(consumer)) {
            throw new Error("--consumer-account-id must be a UUID");
          }
          if (!opts.yes) {
            throw new Error(
              `pass --yes to approve release ${n} with plan ${plan_sha256}`,
            );
          }
          return await hub.releases.approve({
            number: n,
            plan_sha256,
            consumer_account_id: consumer,
            reason: requiredText(opts.reason, "--reason"),
            expires_in_seconds: parseExpires(opts.expires),
          });
        });
      },
    );

  cmd
    .command("event <number>")
    .description(
      "append an event to a release's timeline (admin; run events only by the approval's consumer)",
    )
    .requiredOption("--kind <kind>", APPENDABLE_RELEASE_EVENT_KINDS.join(" | "))
    .option("--detail-file <path>", "event detail (JSON object)")
    .action(
      async (
        number: string,
        opts: { kind: string; detailFile?: string },
        command: Command,
      ) => {
        await withContext(command, "admin release event", async ({ hub }) => {
          if (
            !APPENDABLE_RELEASE_EVENT_KINDS.includes(
              opts.kind as ReleaseEventKind,
            )
          ) {
            throw new Error(
              `--kind must be one of ${APPENDABLE_RELEASE_EVENT_KINDS.join(", ")}`,
            );
          }
          const detail =
            opts.detailFile == null
              ? undefined
              : await readJsonObject(
                  opts.detailFile,
                  "--detail-file",
                  readText,
                );
          return await hub.releases.appendEvent({
            number: releaseNumber(number),
            kind: opts.kind as ReleaseEventKind,
            ...(detail ? { detail } : {}),
          });
        });
      },
    );

  cmd
    .command("verdict <number>")
    .description(
      "record a reviewer's verdict on a release's timeline (admin; never changes its status)",
    )
    .requiredOption("--verdict <verdict>", RELEASE_REVIEW_VERDICTS.join(" | "))
    .option("--reviewer <name>", "who reviewed, e.g. an agent name")
    .option("--ref <text>", "what was reviewed, e.g. plan, approval or record")
    .option("--note <text>", "the verdict's summary")
    .action(
      async (
        number: string,
        opts: {
          verdict: string;
          reviewer?: string;
          ref?: string;
          note?: string;
        },
        command: Command,
      ) => {
        await withContext(command, "admin release verdict", async ({ hub }) => {
          const verdict = `${opts.verdict ?? ""}`.trim().toUpperCase();
          if (
            !RELEASE_REVIEW_VERDICTS.includes(verdict as ReleaseReviewVerdict)
          ) {
            throw new Error(
              `--verdict must be one of ${RELEASE_REVIEW_VERDICTS.join(", ")}`,
            );
          }
          return await hub.releases.appendEvent({
            number: releaseNumber(number),
            kind: "review_verdict",
            detail: {
              verdict,
              ...(opts.reviewer ? { reviewer: opts.reviewer } : {}),
              ...(opts.ref ? { ref: opts.ref } : {}),
              ...(opts.note ? { note: opts.note } : {}),
            },
          });
        });
      },
    );

  return cmd;
}
