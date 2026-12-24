/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { render, screen } from "@testing-library/react";
import VmError, { explainVmError } from "./compute-vm-error";

const SSH =
  "Command failed: ssh -i /tmp/key -o ConnectTimeout=10 -- user@192.0.2.1 true";

const title = (error: string) => explainVmError({ error }).title;

test.each([
  [
    "Error: ZONE_RESOURCE_POOL_EXHAUSTED_WITH_DETAILS: The zone 'z' does not have enough resources available to fulfill the request.",
    "Capacity unavailable in this zone",
  ],
  ["Error: not enough resources", "Capacity unavailable in this zone"],
  [
    "no capacity for gpu-1x in region-1 right now. Start it again later.",
    "No capacity for this machine",
  ],
  ["Error: insufficient capacity", "No capacity for this machine"],
  [
    "RESOURCE_EXHAUSTED: Quota limit exceeded, violations: vcpu 2 of 0",
    "Provider quota exhausted",
  ],
  ["Error: Quota 'GPUS' exceeded. Limit: 0.0", "Provider quota exhausted"],
  [
    "Error: machine 'gpu-1x' is not offered in region-1",
    "This machine isn't available there",
  ],
  [
    'Error: {"message":"Please select a compatible flavor.","status":false}',
    "This machine isn't available there",
  ],
  // (as providers say it when they are asked too often: also a "quota")
  [
    "Error: 8 RESOURCE_EXHAUSTED: Quota exceeded for quota metric 'Queries' and limit 'Queries per minute' of service 'compute.example.com'",
    "Too many requests to the cloud provider",
  ],
  [
    "Error: rateLimitExceeded: quota",
    "Too many requests to the cloud provider",
  ],
  [
    "Error: Request failed with status code 429",
    "Too many requests to the cloud provider",
  ],
  // (what ssh says also has the words of a network that doesn't answer)
  [
    "Error: SSH readiness timed out: Error: connect ECONNREFUSED 192.0.2.1:22",
    "CoCalc can't reach this VM",
  ],
  [
    "Error: provider VM has no public IPv4 address",
    "CoCalc can't reach this VM",
  ],
  [
    `SSH readiness timed out: Error: ${SSH}\nConnection closed by 192.0.2.1 port 22`,
    "CoCalc can't reach this VM",
  ],
  [
    `Error: ${SSH}\nssh: connect to host 192.0.2.1 port 22: Connection timed out`,
    "CoCalc can't reach this VM",
  ],
  [
    `Error: ${SSH}\nuser@192.0.2.1: Permission denied (publickey).`,
    "CoCalc can't reach this VM",
  ],
  // the VM was reached, and a command there failed, whatever it says
  [
    `Error: SSH readiness timed out: Error: ${SSH}\n`,
    "This VM didn't become ready",
  ],
  [
    `Error: ${SSH}\ntee: authorized_keys: Disk quota exceeded`,
    "This VM didn't become ready",
  ],
  [
    "Error: could not mount /home over SSH: mount: /home: wrong fs type",
    "This VM didn't become ready",
  ],
  // nothing was connected to
  ["Error: Command failed: ssh-keygen -q", "Provider operation failed"],
  ["Error: Project deploy SSH key is missing", "Provider operation failed"],
  ["Error: Quota 'public IP addresses' exceeded", "Provider quota exhausted"],
  [
    "Error: request to https://provider.example.com/x failed, reason: write ETIMEDOUT",
    "The cloud provider isn't answering",
  ],
  [
    "Error: request to https://provider.example.com/x failed, reason: ",
    "The cloud provider isn't answering",
  ],
  [
    "Error: Request failed with status code 503",
    "The cloud provider isn't answering",
  ],
  ["Error: VM 12 is in ERROR", "The cloud provider couldn't do this"],
  [
    "OperationError: Operation op-1 failed: ",
    "The cloud provider couldn't do this",
  ],
  [
    "Error: Request failed with status code 403",
    "The cloud provider refused this",
  ],
  ["Error: something new", "Provider operation failed"],
])("%s", (error, expected) => {
  expect(title(error)).toBe(expected);
  // the same after the VM was given up
  expect(title(`could not start after 5 attempts: ${error}`)).toBe(expected);
});

test("an error of the provider is only a detail, after what to do", () => {
  const error = "RESOURCE_EXHAUSTED: violations: vcpu 2 of 0";
  render(<VmError vm={{ error }} />);
  expect(screen.getByText(/isn't a limit of your account/)).toBeVisible();
  const details = screen.getByText("Technical details").closest("details")!;
  expect(details).not.toHaveAttribute("open");
  expect(details).toHaveTextContent(error);
});

test.each([
  ["Error: TCP 22 timeout", "stop this vm, then start it again"],
  ["Error: SSH readiness timed out", "stop this vm, then start it again"],
  ["ZONE_RESOURCE_POOL_EXHAUSTED", "stop this vm, choose another"],
])("only a VM that isn't stopped has to be stopped: %s", (error, stop) => {
  const advice = (state: string) =>
    explainVmError({ error, state }).advice!.toLowerCase();
  expect(advice("failed")).toContain(stop);
  expect(advice("stopped")).toContain("start this vm again");
  expect(advice("stopped")).not.toMatch(/\bstop\b/);
});

test("each explanation of an error says what to do", () => {
  for (const error of [
    "RESOURCE_POOL_EXHAUSTED",
    "stockout",
    "quota",
    "too many requests",
    "SSH readiness timed out",
    "is not offered in",
    "TCP 22 timeout",
    "ETIMEDOUT",
    "is in ERROR",
    "forbidden",
    "?",
  ]) {
    expect(explainVmError({ error }).advice).toMatch(
      /again|choose|support request/i,
    );
  }
});

test.each([
  [
    { error: "no capacity for gpu-1x in region-1 right now. Start it later." },
    "No capacity for this machine",
  ],
  [
    {
      error:
        "The provider stopped this Spot VM because its spot price rose above this VM's cap.",
    },
    "Stopped because of its Spot price",
  ],
  [
    { error: "ComputeFundingError: The course's quota for VMs is used up." },
    "A problem with the funding of this VM",
  ],
  // (these have the provider's error in them)
  [
    { error: "Not deleted. The provider's error: quota", delete_failed: true },
    "Not deleted yet",
  ],
  [
    { error: "It waits for the stop: ETIMEDOUT", delete_waits_for_stop: true },
    "Not deleted yet",
  ],
  [
    { error: "not confirmed. Last error: quota", stop_unconfirmed: true },
    "Stop not confirmed",
  ],
])("what CoCalc says itself is shown as it is: %j", (vm, expected) => {
  expect(explainVmError(vm)).toMatchObject({ title: expected, plain: true });
  render(<VmError vm={vm} />);
  expect(screen.getByText(vm.error)).toBeVisible();
  expect(screen.queryByText("Technical details")).toBeNull();
});

test("nothing without an error", () => {
  const { container } = render(<VmError vm={{ error: null }} />);
  expect(container).toBeEmptyDOMElement();
});
