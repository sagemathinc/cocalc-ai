/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { readFile } from "node:fs/promises";
import type { HubApi } from "@cocalc/conat/hub/api";
import type { ReleaseApprovalState } from "@cocalc/conat/hub/api/release-approvals";
import { isValidUUID } from "@cocalc/util/misc";
import {
  normalizeReleaseApprovalBinding,
  releaseApprovalBindingSha256,
  type ReleaseApprovalBinding,
} from "@cocalc/util/release-approval-binding";
import { Command } from "commander";

export type ReleaseApprovalsCommandDeps = {
  withContext: (
    command: Command,
    label: string,
    fn: (ctx: { hub: Pick<HubApi, "releaseApprovals"> }) => Promise<unknown>,
  ) => Promise<void>;
  readText?: (path: string) => Promise<string>;
};

const MAX_BINDING_FILE_BYTES = 64 * 1024;
const STATES = ["active", "consumed", "revoked", "expired"];

function requiredText(value: string | undefined, label: string): string {
  const text = `${value ?? ""}`.trim();
  if (!text) throw new Error(`${label} must not be empty`);
  return text;
}

function approvalId(value: string): string {
  const id = `${value ?? ""}`.trim().toLowerCase();
  if (!isValidUUID(id)) throw new Error("approval_id must be a UUID");
  return id;
}

// "3600", "90m" or "4h" -> seconds. The hub enforces the allowed range.
export function parseExpires(value: string): number {
  const m = /^(\d+)\s*([smh]?)$/.exec(`${value ?? ""}`.trim());
  if (!m) throw new Error("--expires must look like 3600, 90m or 4h");
  const n = Number(m[1]);
  return m[2] === "h" ? n * 3600 : m[2] === "m" ? n * 60 : n;
}

async function readBinding(
  path: string,
  readText: (path: string) => Promise<string>,
): Promise<{ binding: ReleaseApprovalBinding; binding_sha256: string }> {
  const text = await readText(requiredText(path, "--binding-file"));
  if (Buffer.byteLength(text, "utf8") > MAX_BINDING_FILE_BYTES) {
    throw new Error("binding file is too large");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new Error("binding file must be JSON");
  }
  const binding = normalizeReleaseApprovalBinding(parsed);
  return { binding, binding_sha256: releaseApprovalBindingSha256(binding) };
}

// The hub computes the binding hash itself. Refuse to report success unless
// it bound exactly what this command computed locally.
function requireSameBinding(
  expected: string,
  actual: string | undefined,
): void {
  if (actual !== expected) {
    throw new Error(
      `the hub bound a different binding (${actual ?? "none"}) than requested (${expected})`,
    );
  }
}

export function registerAdminReleaseApprovalCommand(
  admin: Command,
  {
    withContext,
    readText = (path) => readFile(path, "utf8"),
  }: ReleaseApprovalsCommandDeps,
): Command {
  const cmd = admin
    .command("release-approval")
    .description(
      "approve exactly one release plan, to be consumed once by a release runner",
    );

  cmd
    .command("binding-sha256")
    .description(
      "validate a binding file and print its canonical SHA-256 (local only)",
    )
    .requiredOption(
      "--binding-file <path>",
      "JSON: site, action, plan_sha256, commits, digests",
    )
    .action(async (opts: { bindingFile: string }, command: Command) => {
      await withContext(
        command,
        "admin release-approval binding-sha256",
        async () => await readBinding(opts.bindingFile, readText),
      );
    });

  cmd
    .command("create")
    .description(
      "approve one exact binding (admin; fresh auth with a second factor)",
    )
    .requiredOption(
      "--binding-file <path>",
      "JSON: site, action, plan_sha256, commits, digests",
    )
    .requiredOption("--reason <text>", "audit reason")
    .option(
      "--expires <duration>",
      "time to expiry, e.g. 3600, 90m or 4h",
      "4h",
    )
    .option(
      "--consumer-account-id <uuid>",
      "only this account may consume the approval",
    )
    .option("--yes", "confirm creating this approval")
    .action(
      async (
        opts: {
          bindingFile: string;
          reason: string;
          expires: string;
          consumerAccountId?: string;
          yes?: boolean;
        },
        command: Command,
      ) => {
        await withContext(
          command,
          "admin release-approval create",
          async ({ hub }) => {
            const { binding, binding_sha256 } = await readBinding(
              opts.bindingFile,
              readText,
            );
            if (!opts.yes) {
              throw new Error(
                `pass --yes to approve binding ${binding_sha256} (check it with binding-sha256 first)`,
              );
            }
            const consumer =
              opts.consumerAccountId == null
                ? undefined
                : approvalId(opts.consumerAccountId);
            const approval = await hub.releaseApprovals.create({
              binding,
              reason: requiredText(opts.reason, "--reason"),
              expires_in_seconds: parseExpires(opts.expires),
              ...(consumer ? { consumer_account_id: consumer } : {}),
            });
            requireSameBinding(binding_sha256, approval?.binding_sha256);
            return approval;
          },
        );
      },
    );

  cmd
    .command("consume <approval_id>")
    .description(
      "use an approval once, for exactly this binding (admin); fails if it was already used",
    )
    .requiredOption(
      "--binding-file <path>",
      "JSON: site, action, plan_sha256, commits, digests",
    )
    .action(
      async (id: string, opts: { bindingFile: string }, command: Command) => {
        await withContext(
          command,
          "admin release-approval consume",
          async ({ hub }) => {
            const { binding, binding_sha256 } = await readBinding(
              opts.bindingFile,
              readText,
            );
            const approval = await hub.releaseApprovals.consume({
              approval_id: approvalId(id),
              binding,
            });
            requireSameBinding(binding_sha256, approval?.binding_sha256);
            if (approval?.state !== "consumed") {
              throw new Error("the hub did not report the approval consumed");
            }
            return approval;
          },
        );
      },
    );

  cmd
    .command("revoke <approval_id>")
    .description(
      "revoke an unused approval (admin; fresh auth with a second factor)",
    )
    .requiredOption("--reason <text>", "audit reason")
    .option("--yes", "confirm revoking this approval")
    .action(
      async (
        id: string,
        opts: { reason: string; yes?: boolean },
        command: Command,
      ) => {
        await withContext(
          command,
          "admin release-approval revoke",
          async ({ hub }) => {
            if (!opts.yes) throw new Error("pass --yes to revoke the approval");
            return await hub.releaseApprovals.revoke({
              approval_id: approvalId(id),
              reason: requiredText(opts.reason, "--reason"),
            });
          },
        );
      },
    );

  cmd
    .command("show <approval_id>")
    .description("show an approval and its audit events (admin)")
    .action(async (id: string, _opts, command: Command) => {
      await withContext(
        command,
        "admin release-approval show",
        async ({ hub }) =>
          hub.releaseApprovals.get({ approval_id: approvalId(id) }),
      );
    });

  cmd
    .command("list")
    .description("list approvals, newest first (admin)")
    .option("--state <state>", `one of ${STATES.join(", ")}`)
    .option("--limit <n>", "at most this many (1-500)", "50")
    .action(
      async (opts: { state?: string; limit: string }, command: Command) => {
        await withContext(
          command,
          "admin release-approval list",
          async ({ hub }) => {
            if (opts.state != null && !STATES.includes(opts.state)) {
              throw new Error(`--state must be one of ${STATES.join(", ")}`);
            }
            return await hub.releaseApprovals.list({
              ...(opts.state
                ? { state: opts.state as ReleaseApprovalState }
                : {}),
              limit: Number(opts.limit),
            });
          },
        );
      },
    );

  return cmd;
}
