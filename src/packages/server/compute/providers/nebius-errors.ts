/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Nebius errors in plain words. A failed Nebius operation (the SDK's
// OperationError) carries the operation's final google.rpc.Status: a code,
// a message that can be empty, and details, decoded by the SDK as Nebius
// ServiceErrors (err.serviceErrors). Its own message is only
// "Operation <id> failed: <status.message>", which said nothing at all in a
// pilot (an L40S start that had no capacity). GRPC request errors
// (NebiusGrpcError) have the same code and serviceErrors.

// google.rpc.Code
const GRPC_CODE_NAMES = [
  "OK",
  "CANCELLED",
  "UNKNOWN",
  "INVALID_ARGUMENT",
  "DEADLINE_EXCEEDED",
  "NOT_FOUND",
  "ALREADY_EXISTS",
  "PERMISSION_DENIED",
  "RESOURCE_EXHAUSTED",
  "FAILED_PRECONDITION",
  "ABORTED",
  "OUT_OF_RANGE",
  "UNIMPLEMENTED",
  "INTERNAL",
  "UNAVAILABLE",
  "DATA_LOSS",
  "UNAUTHENTICATED",
] as const;

const RESOURCE_EXHAUSTED = 8;

function codeNumber(err: any): number | undefined {
  const code = err?.status?.code ?? err?.code;
  if (typeof code === "number" && Number.isInteger(code)) return code;
  if (typeof code === "string") {
    const index = GRPC_CODE_NAMES.indexOf(code as any);
    return index >= 0 ? index : undefined;
  }
  return undefined;
}

export function nebiusCodeName(code: number | undefined): string | undefined {
  return code == null ? undefined : (GRPC_CODE_NAMES[code] ?? `code ${code}`);
}

function serviceErrors(err: any): any[] {
  return Array.isArray(err?.serviceErrors) ? err.serviceErrors : [];
}

function clean(text: unknown): string {
  return `${text ?? ""}`.replace(/\s+/g, " ").trim();
}

/** One Nebius ServiceError in a few words, e.g. "not enough resources:
 * gpu requested 1: no free L40S hosts". */
export function describeNebiusServiceError(serviceError: any): string {
  const details = serviceError?.details;
  const kind = details?.$case;
  const value = kind ? details[kind] : undefined;
  const items = (list: any[] | undefined, fn: (v: any) => string) =>
    (Array.isArray(list) ? list : []).map(fn).filter(Boolean).join("; ");
  let text = "";
  switch (kind) {
    case "notEnoughResources":
      text = `not enough resources: ${items(value?.violations, (v) =>
        clean(
          `${v?.resourceType ?? ""}${v?.requested ? ` requested ${v.requested}` : ""}${v?.message ? `: ${v.message}` : ""}`,
        ),
      )}`;
      break;
    case "quotaFailure":
      // "quota <name> exceeded", as nebiusQuotaExceededName reads it
      text = items(value?.violations, (v) =>
        clean(
          `quota ${v?.quota ?? "?"} exceeded${v?.requested ? ` (requested ${v.requested}${v?.limit ? ` of ${v.limit}` : ""})` : ""}${v?.message ? `: ${v.message}` : ""}`,
        ),
      );
      break;
    case "badRequest":
      text = `bad request: ${items(value?.violations, (v) =>
        clean(`${v?.field ?? ""} ${v?.message ?? ""}`),
      )}`;
      break;
    case "badResourceState":
    case "resourceConflict":
      text = clean(
        `${kind}: ${value?.resourceId ?? ""} ${value?.message ?? ""}`,
      );
      break;
    case "internalError":
      text = clean(
        `internal error (request ${value?.requestId ?? "?"}, trace ${value?.traceId ?? "?"})`,
      );
      break;
    case undefined:
      break;
    default:
      text = clean(`${kind}: ${JSON.stringify(value ?? {})}`).slice(0, 300);
  }
  const head = clean(
    [serviceError?.service, serviceError?.code].filter(Boolean).join(" "),
  );
  return clean([head, text].filter(Boolean).join(": "));
}

/** A failed Nebius operation or request: anything carrying a gRPC status. */
export function isNebiusStatusError(err: unknown): boolean {
  const e = err as any;
  return (
    !!e &&
    (e.name === "OperationError" ||
      e.name === "NebiusGrpcError" ||
      (typeof e.status === "object" && e.status != null && "code" in e.status))
  );
}

/** The plain reason of a Nebius error: its code name, status message and
 * service error details. Undefined for anything else. */
export function nebiusErrorReason(err: unknown): string | undefined {
  if (!isNebiusStatusError(err)) return undefined;
  const e = err as any;
  const code = nebiusCodeName(codeNumber(e));
  const message = clean(
    e.status?.message ??
      `${e.message ?? ""}`.replace(/^Operation \S+ failed:\s*/, ""),
  );
  const details = serviceErrors(e)
    .map(describeNebiusServiceError)
    .filter(Boolean);
  const parts = [code, message, ...details].filter(Boolean);
  // an operation whose final status has nothing at all
  return parts.length ? parts.join(": ") : "no reason given";
}

/** The operation id of a failed Nebius operation, if any. */
function operationId(err: any): string | undefined {
  try {
    const id = err?.operation?.id?.();
    if (id) return `${id}`;
  } catch {
    // ignore
  }
  return /^Operation (\S+) failed/.exec(`${err?.message ?? ""}`)?.[1];
}

/** A failed Nebius operation with its reason in the message (the original
 * is the cause); anything else as is (a NebiusGrpcError's own message
 * already has its details). */
export function describedNebiusError(err: unknown): unknown {
  if ((err as any)?.name !== "OperationError") return err;
  const reason = nebiusErrorReason(err);
  if (!reason) return err;
  const id = operationId(err);
  const described = new Error(
    `Nebius ${id ? `operation ${id} ` : "request "}failed: ${reason}`,
    { cause: err },
  );
  (described as any).code = (err as any)?.code;
  (described as any).status = (err as any)?.status;
  (described as any).serviceErrors = (err as any)?.serviceErrors;
  return described;
}

/** Nebius has no capacity (not a quota of ours) for the request:
 * RESOURCE_EXHAUSTED or a NotEnoughResources detail, without a quota
 * violation, or the same said in words. */
export function isNebiusNoCapacityError(err: unknown): boolean {
  const e = err as any;
  const errors = serviceErrors(e);
  if (errors.some((s) => s?.details?.$case === "quotaFailure")) return false;
  if (errors.some((s) => s?.details?.$case === "notEnoughResources")) {
    return true;
  }
  const text = `${e?.status?.message ?? ""} ${e?.message ?? ""}`;
  if (/quota/i.test(text)) return false;
  if (isNebiusStatusError(err) && codeNumber(e) === RESOURCE_EXHAUSTED) {
    return true;
  }
  return /not enough (resources|capacity)|no (available )?capacity|insufficient capacity|out of capacity/i.test(
    text,
  );
}
