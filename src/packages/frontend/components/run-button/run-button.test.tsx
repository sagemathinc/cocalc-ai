/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const mockApiExecute = jest.fn(async (_opts: any) => [
  { data: { "text/plain": "2" } },
]);
jest.mock("@cocalc/frontend/client/client", () => ({
  webapp_client: {
    conat_client: {
      projectApi: () => ({
        jupyter: {
          apiExecute: mockApiExecute,
          kernels: async () => [
            { name: "python3", display_name: "Python 3", language: "python" },
            {
              name: "reflect-hs2",
              display_name: "Python on hs2",
              language: "python",
            },
          ],
        },
      }),
    },
  },
}));
jest.mock("@cocalc/frontend/webapp-client", () => ({ webapp_client: {} }));
jest.mock("@cocalc/frontend/lib/file-context", () => ({
  useFileContext: () => ({ project_id: "project-1", is_visible: true }),
}));
jest.mock("@cocalc/frontend/components/static-code-block", () => () => null);
jest.mock("./select-kernel", () => () => null);
jest.mock("./output", () => ({
  __esModule: true,
  default: ({ error, output }) => (
    <div>{error ?? (output ? "it ran" : null)}</div>
  ),
}));
jest.mock("@cocalc/frontend/jupyter/remote-kernel-service", () => ({
  ...jest.requireActual("@cocalc/frontend/jupyter/remote-kernel-service"),
  listKernelVms: jest.fn(),
  listKernelVmAliases: jest.fn(),
  listRemoteKernelTargets: jest.fn(),
  checkVmSsh: jest.fn(),
}));

import { useState, type ReactNode } from "react";
import {
  checkVmSsh,
  listKernelVmAliases,
  listKernelVms,
  listRemoteKernelTargets,
} from "@cocalc/frontend/jupyter/remote-kernel-service";
import RunButton from ".";

const lookups = [
  listKernelVms,
  listKernelVmAliases,
  listRemoteKernelTargets,
  checkVmSsh,
].map((f) => jest.mocked(f as any));

function Code({ info, input }: { info: string; input: string }) {
  const [output, setOutput] = useState<ReactNode>(null);
  return (
    <div>
      <RunButton
        info={info}
        input={input}
        output={output}
        setOutput={setOutput}
        size="small"
      />
      <div data-testid="output">{output}</div>
    </div>
  );
}

/** Press Run on some code (other code each time, as outputs are cached). */
let count = 0;
async function press(kernel: string) {
  const input = `1 + ${++count}`;
  const view = render(
    <Code info={`python {kernel="${kernel}"}`} input={input} />,
  );
  const button = screen.getByRole("button", { name: /Run/ });
  await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
  await act(async () => {
    await userEvent.click(button);
  });
  await waitFor(() =>
    expect(screen.getByTestId("output").textContent).not.toBe(""),
  );
  const said = screen.getByTestId("output").textContent;
  view.unmount();
  return { input, said };
}

function vmIs(state: string) {
  jest.mocked(listKernelVms).mockResolvedValue([
    {
      id: "vm-1",
      name: "hs2",
      ssh_alias: "hs2",
      instance_generation: 1,
      ready_at: "2026-01-01T00:00:00Z",
      state,
      desired_state: state === "ready" ? "running" : "stopped",
    },
  ] as any);
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(listKernelVmAliases).mockResolvedValue(new Map([["hs2", "vm1"]]));
  jest
    .mocked(listRemoteKernelTargets)
    .mockResolvedValue([{ name: "hs2", host: "hs2" }] as any);
  jest.mocked(checkVmSsh).mockResolvedValue("ok");
});

it("runs code on the VM of a remote kernel only if that is up, and says so", async () => {
  vmIs("stopped");
  expect((await press("reflect-hs2")).said).toContain("not running (stopped)");
  expect(mockApiExecute).not.toHaveBeenCalled();
  vmIs("ready");
  jest.mocked(checkVmSsh).mockResolvedValue("unreachable");
  expect((await press("reflect-hs2")).said).toContain("did not answer SSH");
  expect(mockApiExecute).not.toHaveBeenCalled();
  jest.mocked(checkVmSsh).mockResolvedValue("ok");
  const { input, said } = await press("reflect-hs2");
  expect(said).toBe("it ran");
  expect(mockApiExecute).toHaveBeenCalledTimes(1);
  expect(mockApiExecute.mock.calls[0][0]).toMatchObject({
    input,
    kernel: "reflect-hs2",
  });
});

it("runs code on another kernel as ever, without a lookup", async () => {
  vmIs("stopped");
  expect((await press("python3")).said).toBe("it ran");
  expect(mockApiExecute).toHaveBeenCalledTimes(1);
  for (const lookup of lookups) expect(lookup).not.toHaveBeenCalled();
});
