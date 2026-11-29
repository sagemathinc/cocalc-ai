#!/usr/bin/env node
/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// Patches applied by sea/install-claude-code.sh to the pinned claude-agent-acp
// 0.113.0. Upstream: report as adapter bugs. Each patch names the file under
// the package's dist/ that it edits.
//
// steer-next: The adapter delivers guidance (steers) with priority "now",
// which aborts Claude's current generation: a partly written answer or tool
// call is thrown away and Claude starts over. Claude Code itself queues
// messages typed while it works with priority "next", which waits for the
// current step to finish. Use "next" so CoCalc guidance behaves the same way.
// Verified live with Claude Code 2.1.286: "now" cut a streamed answer off and
// Claude rewrote it from scratch; "next" let it finish, then followed the
// guidance. 0.113.0 decides the priority in one place for its v1 and v2 paths.
//
// protocol-v1: 0.113.0 serves ACP v2 (Preview) next to v1 and, with
// CLAUDE_AGENT_ACP_PROTOCOL unset or "auto", picks the version the client asks
// for. CoCalc speaks v1 only and has reviewed only the v1 path, so serve v1
// alone, whatever the environment says: any other value fails at startup.
//
// rate-limit: The adapter forwards Claude's rate_limit_event (subscription
// 5-hour and weekly utilization) at once only after the turn's first
// assistant message; before that, 0.113.0 holds it as pending and attaches it
// to the next usage update, if one comes. Forward it at once, with the last
// known context usage, so CoCalc learns the limits without depending on
// later updates.

const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const PATCHES = [
  {
    name: "rate_limit_event forwarding",
    file: "v1/acp-agent.js",
    original: `                        if (lastAssistantTotalUsage === null) {
                            pendingRateLimit = message.rate_limit_info;
                        }
                        else {
                            await sendUpdate({
                                sessionId: params.sessionId,
                                update: attachUsageModel({
                                    sessionUpdate: "usage_update",
                                    used: lastAssistantTotalUsage,
                                    size: session.contextWindowSize,
                                    _meta: { "_claude/rateLimit": message.rate_limit_info },
                                }),
                            });
                        }`,
    patched: `                        // CoCalc patch: forward at once, even before the first assistant message.
                        await sendUpdate({
                            sessionId: params.sessionId,
                            update: attachUsageModel({
                                sessionUpdate: "usage_update",
                                used: lastAssistantTotalUsage ?? session.contextUsedTokens ?? 0,
                                size: session.contextWindowSize,
                                _meta: { "_claude/rateLimit": message.rate_limit_info },
                            }),
                        });`,
  },
  {
    name: "steer delivery priority",
    file: "steering-priority.js",
    original: `    return hasOpenRequests ? "later" : "now";`,
    patched: `    // CoCalc patch: deliver guidance at the next step boundary, as Claude Code
    // does for messages typed while it works, instead of aborting the current
    // generation. A pending permission prompt still defers it further.
    return hasOpenRequests ? "later" : "next";`,
  },
  {
    name: "ACP protocol default",
    file: "serve.js",
    original: `    if (value === undefined || value === "")
        return "auto";
    if (value === "auto" || value === "v1" || value === "v2")
        return value;`,
    patched: `    // CoCalc patch: serve the reviewed ACP v1 path only. Unset or empty means
    // v1; any other value, including "auto" and "v2", fails at startup.
    if (value === undefined || value === "" || value === "v1")
        return "v1";`,
  },
];

function count(text, part) {
  return text.split(part).length - 1;
}

/** Apply one patch; throw unless its exact pinned text is found once. */
function applyPatch(source, { name, original, patched }) {
  if (count(source, patched) === 1 && count(source, original) === 0)
    return source;
  if (count(source, original) !== 1)
    throw Error(
      `claude-agent-acp ${name} not found exactly once; update the CoCalc patch for this version`,
    );
  return source.replace(original, patched);
}

/** Patch one dist file's source with the patches that target it. */
function patchSource(file, source) {
  const patches = PATCHES.filter((patch) => patch.file === file);
  if (!patches.length) throw Error(`no CoCalc patch targets ${file}`);
  return patches.reduce(applyPatch, source);
}

/** The dist files the patches edit, each once. */
function patchedFiles() {
  return [...new Set(PATCHES.map(({ file }) => file))];
}

/** Patch every target file under the adapter's dist directory. */
function patchDist(dist) {
  const files = patchedFiles().map((file) => join(dist, file));
  for (const [i, file] of patchedFiles().entries()) {
    writeFileSync(files[i], patchSource(file, readFileSync(files[i], "utf8")));
  }
  return files;
}

module.exports = { PATCHES, patchSource, patchedFiles, patchDist };

if (require.main === module) {
  const dist = process.argv[2];
  if (!dist) throw Error("usage: patch-claude-agent-acp.cjs <adapter dist dir>");
  // One patched path per line, for the installer's syntax check.
  process.stdout.write(patchDist(dist).join("\n") + "\n");
}
