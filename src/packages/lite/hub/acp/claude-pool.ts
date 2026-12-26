/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// Auto (the Claude subscription pool) on the host: each turn of an Auto
// agent runs on the subscription the account's home bay picks for it, and a
// turn that reaches a limit continues on another one.

import type { AcpRequest, AcpStreamEvent } from "@cocalc/conat/ai/acp/types";
import type { TurnFailure } from "@cocalc/conat/ai/acp/turn-outcome";
import type {
  ClaudePoolPickRequest,
  ClaudePoolPickResult,
} from "@cocalc/conat/inter-bay/agent-payment-selections";
import { isValidUUID } from "@cocalc/util/misc";
import type { AcpHarnessCredential } from "@cocalc/util/ai/runtime";
import getLogger from "@cocalc/backend/logger";
import { hubApi } from "../api";
import {
  previousThreadSubscriptionCredentialId,
  setAcpJobHarnessCredential,
} from "../sqlite/acp-jobs";
import {
  resetClaudePoolUsage,
  restoreTurnCosts,
  takeTurnCosts,
} from "./claude-pool-usage";

export {
  beginClaudePoolTurnUsage,
  endClaudePoolTurnUsage,
} from "./claude-pool-usage";

export type ClaudePoolPicker = (
  opts: { account_id: string } & ClaudePoolPickRequest,
) => Promise<ClaudePoolPickResult>;

const defaultPicker: ClaudePoolPicker = async (opts) =>
  await hubApi.agent.pickClaudePoolSubscription(opts);

let picker = defaultPicker;

export function setClaudePoolPicker(next?: ClaudePoolPicker): void {
  picker = next ?? defaultPicker;
  resetClaudePoolUsage();
}

/** The Auto marker an admitted request carries (host-set, never sent). */
export type ClaudePoolMarker = NonNullable<AcpRequest["harness_pool"]>;

export class ClaudePoolEmptyError extends Error {
  /** With the ids of the subscriptions Claude refuses, if there are any. */
  constructor(reconnect: string[] = []) {
    super(
      reconnect.length
        ? claudePoolReconnectMessage(reconnect)
        : "Auto has no Claude subscription to use. Connect a Claude subscription, or add one to Auto, in this agent's payment settings.",
    );
  }
}

/**
 * How a chat's text names a subscription. All collaborators read the chat, and
 * an agent that sent a message gets its error, so never the owner's name for
 * it (often an email address): the owner's own browser shows that instead
 * (frontend/chat/claude-subscription-ref.ts).
 */
export function claudeSubscriptionRef(credential_id: string): string {
  return `Claude subscription ${credential_id.slice(0, 8)}`;
}

export function claudePoolReconnectMessage(reconnect: string[]): string {
  return `Auto has no Claude subscription it can use: Claude refused the sign-in of ${reconnect.map(claudeSubscriptionRef).join(", ")}. Reconnect ${reconnect.length === 1 ? "it" : "one of them"} in this agent's payment settings.`;
}

function target(request: AcpRequest) {
  return {
    project_id: request.chat?.project_id ?? request.project_id,
    thread_id: request.chat!.thread_id!,
  };
}

export function poolCredential(
  credential_id: string,
  pool: ClaudePoolMarker,
): AcpHarnessCredential {
  return {
    version: 1,
    provider: "anthropic",
    mode: "account-subscription",
    credentialId: credential_id,
    ...(pool.claude_ai_connectors === false
      ? { claudeAiConnectors: false }
      : {}),
  };
}

const logger = getLogger("lite:hub:acp:claude-pool");

function requestSubscription(request: AcpRequest): string | undefined {
  return request.harness_credential?.mode === "account-subscription"
    ? request.harness_credential.credentialId
    : undefined;
}

/**
 * The subscription the conversation's previous turn ran on. Claude's prompt
 * cache belongs to one account: a turn on another subscription reads the
 * whole conversation again at the full price, so Auto keeps a conversation
 * where it is unless another subscription is clearly better.
 */
function previousSubscription(request: AcpRequest): string | undefined {
  const chat = request.chat;
  if (!chat?.path || !chat.thread_id) return;
  try {
    return previousThreadSubscriptionCredentialId({
      project_id: chat.project_id ?? request.project_id,
      account_id: request.account_id,
      path: chat.path,
      thread_id: chat.thread_id,
      exclude_op_id: chat.message_id,
    });
  } catch (err) {
    logger.warn("could not read the conversation's previous subscription", {
      err: `${err}`,
    });
    return;
  }
}

async function pick(
  request: AcpRequest,
  extra: Pick<ClaudePoolPickRequest, "limited" | "refused"> = {},
  current: string | undefined = requestSubscription(request),
): Promise<ClaudePoolPickResult> {
  const turn_costs = takeTurnCosts(request.account_id);
  try {
    return await picker({
      account_id: request.account_id,
      target: target(request),
      ...(current ? { current_credential_id: current } : {}),
      ...(turn_costs?.length ? { turn_costs } : {}),
      ...extra,
    });
  } catch (err) {
    // Keep the observations for the next pick.
    if (turn_costs?.length) restoreTurnCosts(request.account_id, turn_costs);
    throw err;
  }
}

/**
 * Admission of an Auto turn: a subscription to admit it with. Dispatch picks
 * again, since the turn may wait in the queue. Throws when the pool is empty.
 */
export async function admitClaudePoolTurn<T extends AcpRequest>(
  request: T,
  pool: ClaudePoolMarker,
): Promise<T> {
  const result = await pick(
    { ...request, harness_pool: pool },
    {},
    previousSubscription(request) ?? requestSubscription(request),
  );
  if (result.empty) throw new ClaudePoolEmptyError(result.reconnect);
  // Nothing has room now: admit on the current subscription, else the one
  // with room first; dispatch then holds the turn until one has.
  const credential_id =
    result.credential_id ??
    (request.harness_credential?.mode === "account-subscription"
      ? request.harness_credential.credentialId
      : undefined) ??
    result.next_credential_id;
  if (!credential_id) throw new ClaudePoolEmptyError();
  return {
    ...request,
    harness_pool: pool,
    harness_credential: poolCredential(credential_id, pool),
  };
}

export interface ClaudePoolDispatch<T> {
  request: T;
  /** Shown in the turn's activity: the subscription it runs on. */
  event?: Extract<AcpStreamEvent, { type: "payment" }>;
  /** No subscription can take it now: fail the turn as this, with this
   * message, so it is held. */
  hold?: { failure: TurnFailure; message: string };
}

/**
 * Dispatch of an Auto turn: the subscription it runs on now. If the pick
 * fails, the turn runs on the one it was admitted with.
 */
export async function dispatchClaudePoolTurn<T extends AcpRequest>(
  request: T,
): Promise<ClaudePoolDispatch<T>> {
  const pool = request.harness_pool;
  if (!pool || !request.chat?.thread_id) return { request };
  // The conversation's previous turn, else the pick made when this one was
  // queued.
  const previous = previousSubscription(request);
  let result: ClaudePoolPickResult;
  try {
    result = await pick(request, {}, previous ?? requestSubscription(request));
  } catch (err) {
    // It runs on the subscription picked when it was queued (from this
    // pool, checked for room then): never another way of paying.
    logger.warn("Auto could not pick a subscription as the turn started", {
      err: `${err}`,
      credential_id: requestSubscription(request),
    });
    return { request };
  }
  // Held until one is reconnected, like a turn whose sign-in was refused.
  if (result.empty && result.reconnect?.length)
    return {
      request,
      hold: {
        failure: { kind: "sign-in" },
        message: claudePoolReconnectMessage(result.reconnect),
      },
    };
  if (result.empty) throw new ClaudePoolEmptyError();
  if (!result.credential_id) {
    const resets_at = result.hold_until
      ? Date.parse(result.hold_until)
      : undefined;
    return {
      request,
      hold: {
        failure: {
          kind: "limit",
          scope: "credential",
          ...(resets_at && Number.isFinite(resets_at) ? { resets_at } : {}),
        },
        message: "Every Claude subscription in Auto is at its usage limit.",
      },
    };
  }
  const moved = previous != null && previous !== result.credential_id;
  const harness_credential = poolCredential(result.credential_id, pool);
  // So the next turn knows where this one ran.
  if (request.chat?.message_id) {
    try {
      setAcpJobHarnessCredential(request.chat.message_id, harness_credential);
    } catch (err) {
      logger.warn("could not record the subscription a turn runs on", {
        err: `${err}`,
      });
    }
  }
  return {
    request: {
      ...request,
      harness_credential,
    },
    event: {
      type: "payment",
      mode: "auto",
      ...(result.label ? { label: result.label } : {}),
      ...(moved
        ? {
            moved: true,
            ...(result.current_label
              ? { previous_label: result.current_label }
              : {}),
          }
        : {}),
    },
  };
}

/**
 * A turn of an Auto agent reached a subscription's limit: mark it, and pick
 * another to continue on now (or learn when one has room). Undefined when
 * this is not an Auto turn or the home bay cannot answer: then the turn is
 * held until that subscription resets, as for a pinned one.
 */
export async function claudePoolAfterLimit(
  request: AcpRequest,
  failure: TurnFailure,
): Promise<ClaudePoolPickResult | undefined> {
  if (!request.harness_pool || failure.kind !== "limit") return;
  if (!request.chat?.thread_id) return;
  const limited =
    failure.credential_id && isValidUUID(failure.credential_id)
      ? {
          credential_id: failure.credential_id,
          ...(failure.resets_at
            ? { resets_at: Math.round(failure.resets_at / 1000) }
            : {}),
        }
      : undefined;
  try {
    const result = await pick(request, limited ? { limited } : {});
    return result.empty ? undefined : result;
  } catch {
    return;
  }
}

/**
 * Claude refused the sign-in of the subscription an Auto turn ran on: mark
 * it, so Auto leaves it out until it is reconnected, and pick another to
 * continue on (or learn when one has room, or that none is left). Undefined
 * when this is not an Auto turn, or the home bay cannot answer or did not
 * understand: then the turn is held until that subscription is reconnected,
 * as for a pinned one.
 */
export async function claudePoolAfterRefusedSignIn(
  request: AcpRequest,
  failure: TurnFailure,
  started_ms_ago?: number,
): Promise<ClaudePoolPickResult | undefined> {
  if (!request.harness_pool || failure.kind !== "sign-in") return;
  if (!request.chat?.thread_id) return;
  const refused =
    failure.credential_id && isValidUUID(failure.credential_id)
      ? {
          credential_id: failure.credential_id,
          ...(started_ms_ago != null ? { started_ms_ago } : {}),
        }
      : undefined;
  try {
    const result = await pick(request, refused ? { refused } : {});
    // Back to the one Claude just refused only if it was reconnected since. A
    // home bay from before `refused` may pick it again without knowing.
    if (
      refused &&
      result.credential_id === refused.credential_id &&
      !result.renewed
    )
      return;
    return result.empty && !result.reconnect?.length ? undefined : result;
  } catch {
    return;
  }
}

/**
 * Claude refused the sign-in of the one subscription a conversation is set to:
 * flag it, so its owner sees that in the payment settings and Auto leaves it
 * out, without picking another one. Best effort. (A home bay from before
 * `report_only` answers with a pick, which is not used.)
 */
export async function reportRefusedSignIn(
  request: AcpRequest,
  failure: TurnFailure,
  started_ms_ago: number,
): Promise<void> {
  const credential = request.harness_credential;
  if (
    request.harness_pool ||
    !request.chat?.thread_id ||
    failure.kind !== "sign-in" ||
    credential?.mode !== "account-subscription" ||
    failure.credential_id !== credential.credentialId
  )
    return;
  try {
    await picker({
      account_id: request.account_id,
      target: target(request),
      refused: { credential_id: credential.credentialId, started_ms_ago },
      report_only: true,
    });
  } catch (err) {
    logger.debug("could not report a refused sign-in", { err: `${err}` });
  }
}
