/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Why a VM failed, for somebody who knows nothing about cloud providers: what happened and
// what to do. The error itself is there too, but for support.

import { Typography } from "antd";
import type { ComputeVm } from "@cocalc/conat/hub/api/compute";

const { Paragraph } = Typography;

export interface VmErrorExplanation {
  title: string;
  advice?: string;
  /** the error is CoCalc's own text, and says what to do: it is shown as it is */
  plain?: true;
  /** it isn't about a start that failed */
  notOfStart?: true;
}

type FailedVm = Pick<
  ComputeVm,
  "error" | "delete_failed" | "delete_waits_for_stop" | "stop_unconfirmed"
> &
  Partial<Pick<ComputeVm, "state">>;

const TRY_LATER = "Try again in a few minutes.";
const SUPPORT = "If it happens again, make a support request.";

/** (one that was given up is stopped already) */
const restart = (vm: FailedVm) =>
  vm.state === "stopped"
    ? "Start this VM again."
    : "Stop this VM, then start it again.";

/** The first that applies. An error can have several of these words in it, so the order
 * matters: what is said about one VM comes before what can be about anything. */
const EXPLANATIONS: [
  RegExp,
  VmErrorExplanation | ((vm: FailedVm) => VmErrorExplanation),
][] = [
  [
    /stopped this Spot VM because its spot price/,
    {
      title: "Stopped because of its Spot price",
      plain: true,
      notOfStart: true,
    },
  ],
  [
    /^(\w*Error: )*no capacity for .* right now/i,
    { title: "No capacity for this machine", plain: true },
  ],
  [
    /ComputeFundingError/,
    { title: "A problem with the funding of this VM", plain: true },
  ],
  // (what ssh itself says, not what a command on the VM does)
  [
    /TCP 22 timeout|\bconnect E[A-Z]+ \S+:22\b|has no (public IPv4|SSH) address|public IP is missing|could not reach the VM over SSH|\bssh: |Connection (closed|reset) by \S+ port \d+|banner exchange|kex_exchange_identification|Permission denied \(publickey|Host key verification failed|no usable SSH host key/,
    (vm) => ({
      title: "CoCalc can't reach this VM",
      advice: `The cloud provider has made the VM, but CoCalc couldn't connect to it. ${restart(vm)} ${SUPPORT}`,
    }),
  ],
  // (it answers, or nothing says that it doesn't)
  [
    /SSH readiness timed out|could not mount \/home|Command failed: ssh /,
    (vm) => ({
      title: "This VM didn't become ready",
      advice: `The cloud provider has made the VM, but its setup didn't finish. ${restart(vm)} ${SUPPORT}`,
    }),
  ],
  [
    /RESOURCE_POOL_EXHAUSTED|not (have )?enough resources/i,
    (vm) => ({
      title: "Capacity unavailable in this zone",
      advice: `The cloud provider has no such machine free there now. ${
        vm.state === "stopped"
          ? "Choose another machine type, then start this VM again."
          : "Stop this VM, choose another machine type, then start it again."
      } If the zone remains out of capacity, create a VM in another zone.`,
    }),
  ],
  [
    /no capacity|insufficient capacity|not enough capacity|stockout|out of stock/i,
    {
      title: "No capacity for this machine",
      advice:
        "The cloud provider has no such machine free there now. Try again later, or choose another machine type or region.",
    },
  ],
  // (providers call this a quota too, but it is over in a minute)
  [
    /rate.?limit|too many requests|status code 429|\b(requests|queries|operations) per |\bper (second|minute)\b/i,
    {
      title: "Too many requests to the cloud provider",
      advice: `The cloud provider takes only so many requests from CoCalc in a short time. It isn't a limit of your account, and it passes by itself. ${TRY_LATER} ${SUPPORT}`,
    },
  ],
  [
    /quota|RESOURCE_EXHAUSTED/i,
    {
      title: "Provider quota exhausted",
      advice:
        "CoCalc's own limit at the cloud provider for such machines is reached. It isn't a limit of your account. Choose another machine type or region, or make a support request, so that we can have it raised.",
    },
  ],
  [
    /is not offered in|compatible flavor|compatibility_blocked/i,
    {
      title: "This machine isn't available there",
      advice:
        "The cloud provider doesn't offer this machine type in this region, or not with this system. Choose another machine type or region.",
    },
  ],
  [
    /ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|ENETUNREACH|EHOSTUNREACH|socket hang up|network timeout|fetch failed|failed, reason:|status code 5\d\d|\bUNAVAILABLE\b|DEADLINE_EXCEEDED/i,
    {
      title: "The cloud provider isn't answering",
      advice: `CoCalc couldn't reach the cloud provider, or got no answer. That usually passes by itself. ${TRY_LATER} ${SUPPORT}`,
    },
  ],
  [
    /\bis in ERROR\b|\bOperation \S+ failed/,
    {
      title: "The cloud provider couldn't do this",
      advice: `Something went wrong at the cloud provider. ${TRY_LATER} Another machine type or region can help too. ${SUPPORT}`,
    },
  ],
  [
    /PERMISSION_DENIED|UNAUTHENTICATED|unauthorized|forbidden|status code 40[13]/i,
    {
      title: "The cloud provider refused this",
      advice:
        "This has to be repaired by CoCalc, and it isn't about your account. Please make a support request.",
    },
  ],
];

export function explainVmError(vm: FailedVm): VmErrorExplanation {
  // (the hub has made the text for these, and says what is charged)
  if (vm.delete_failed || vm.delete_waits_for_stop) {
    return { title: "Not deleted yet", plain: true, notOfStart: true };
  }
  if (vm.stop_unconfirmed) {
    return { title: "Stop not confirmed", plain: true, notOfStart: true };
  }
  // (what was tried several times, see worker.ts)
  const cause = (vm.error ?? "").replace(
    /^could not start after \d+ attempts: /,
    "",
  );
  const found = EXPLANATIONS.find(([pattern]) => pattern.test(cause))?.[1] ?? {
    title: "Provider operation failed",
    advice: `${TRY_LATER} ${SUPPORT}`,
  };
  return typeof found === "function" ? found(vm) : found;
}

export default function VmError({ vm }: { vm: FailedVm }) {
  const { error } = vm;
  if (!error) return null;
  const { advice, plain } = explainVmError(vm);
  const text = (
    <Paragraph
      type={plain ? undefined : "secondary"}
      copyable={{ text: error }}
      style={{ marginBottom: 0, overflowWrap: "anywhere" }}
    >
      {error}
    </Paragraph>
  );
  return (
    <div style={{ maxWidth: 430 }}>
      {advice && <Paragraph>{advice}</Paragraph>}
      {plain ? (
        text
      ) : (
        <details>
          <summary style={{ cursor: "pointer" }}>Technical details</summary>
          <div style={{ maxHeight: 200, overflowY: "auto" }}>{text}</div>
        </details>
      )}
    </div>
  );
}
