/*
 * This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 * License: MS-RSL - see LICENSE.md for details
 */

import { Command } from "commander";
import { reservePrivateFile } from "../../core/host-monitoring-key";

export type HostMonitoringKeyCommandDeps = {
  withContext: any;
};

const DAY_MS = 24 * 60 * 60 * 1000;

/** "90d", "30d", "12h": at most 90 days. */
export function parseMonitoringKeyExpiry(value: string, now = Date.now()) {
  const match = `${value ?? ""}`.trim().match(/^(\d+)\s*(d|h)$/i);
  if (!match) throw new Error("--expire must look like 90d or 12h");
  const ms =
    Number(match[1]) * (match[2].toLowerCase() === "d" ? DAY_MS : 3_600_000);
  if (ms <= 0 || ms > 90 * DAY_MS) {
    throw new Error("--expire must be more than 0 and at most 90d");
  }
  return new Date(now + ms);
}

export function registerAdminHostMonitoringKeyCommand(
  admin: Command,
  { withContext }: HostMonitoringKeyCommandDeps,
): Command {
  const apiKey = admin
    .command("api-key")
    .description("admin API keys: read-only, expiring host monitoring keys");

  apiKey
    .command("mint-host-monitoring")
    .description(
      "mint a read-only, expiring API key for host monitoring (admin, fresh auth). The secret is written to --out (created 0600, never printed) and the server's expiry with the key id to <out>.expires",
    )
    .requiredOption("--name <name>", "what the key is for")
    .requiredOption("--expire <duration>", "e.g. 90d (at most 90 days)")
    .requiredOption(
      "--out <path>",
      "the key file to create (must not exist yet)",
    )
    .action(
      async (
        opts: { name: string; expire: string; out: string },
        command: Command,
      ) => {
        await withContext(
          command,
          "admin api-key mint-host-monitoring",
          async (ctx) => {
            const expire = parseMonitoringKeyExpiry(opts.expire);
            // both files are created (empty, 0600) before the key exists, so
            // a collision fails before anything is minted
            const keyFile = reservePrivateFile(opts.out);
            let expiresFile: ReturnType<typeof reservePrivateFile>;
            try {
              expiresFile = reservePrivateFile(`${opts.out}.expires`);
            } catch (err) {
              keyFile.remove();
              throw err;
            }
            let key;
            try {
              key = await ctx.hub.system.mintHostMonitoringApiKey({
                name: opts.name,
                expire: expire.toISOString(),
              });
            } catch (err) {
              keyFile.remove();
              expiresFile.remove();
              throw err;
            }
            try {
              keyFile.write(`${key.secret}\n`);
              // (the server's expiry and the key id, never the secret)
              expiresFile.write(
                `${JSON.stringify({ key_id: key.key_id, expire: key.expire })}\n`,
              );
            } catch (err) {
              keyFile.remove();
              expiresFile.remove();
              throw new Error(
                `the key ${key.key_id} was minted but couldn't be saved (${(err as Error)?.message ?? err}); revoke it with: cocalc admin api-key revoke-host-monitoring ${key.key_id}`,
              );
            }
            return {
              key_id: key.key_id,
              expire: key.expire,
              key_file: opts.out,
              expires_file: `${opts.out}.expires`,
            };
          },
        );
      },
    );

  apiKey
    .command("list-host-monitoring")
    .description(
      "list the host monitoring keys (key id, owner, expiry, last used; never a secret)",
    )
    .action(async (_opts, command: Command) => {
      await withContext(
        command,
        "admin api-key list-host-monitoring",
        async (ctx) => await ctx.hub.system.listHostMonitoringApiKeys({}),
      );
    });

  apiKey
    .command("revoke-host-monitoring <key-id>")
    .description("revoke a host monitoring key (admin, fresh auth)")
    .action(async (keyId: string, _opts, command: Command) => {
      await withContext(
        command,
        "admin api-key revoke-host-monitoring",
        async (ctx) => {
          await ctx.hub.system.revokeHostMonitoringApiKey({ key_id: keyId });
          return { key_id: keyId, revoked: true };
        },
      );
    });

  return apiKey;
}
