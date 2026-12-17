/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import "@testing-library/jest-dom";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import KeptCloudHomes, { KEPT_HOME_DELETE_TEXT } from "./compute-vm-kept-homes";

const ID = "44444444-4444-4444-8444-444444444444";
const kept = {
  id: ID,
  role: "home",
  state: "kept",
  owning_bay_id: "bay-0",
  vm_id: "11111111-1111-4111-8111-111111111111",
  vm_name: "gpu-box",
  detached_at: new Date().toISOString(),
  last_save_at: new Date(Date.now() - 3_600_000).toISOString(),
  created_at: new Date().toISOString(),
  delete_requested_at: null,
  cleanup_waiting: false,
} as const;

function setup(list: any[] = [kept]) {
  const api = {
    listCloudVolumes: jest.fn(async () => list),
    deleteCloudVolume: jest.fn(async ({ id }: any) =>
      list.map((v) =>
        v.id === id ? { ...v, state: "deleting", cleanup_waiting: true } : v,
      ),
    ),
  };
  const runFreshAuthAction = jest.fn(async (action: () => Promise<void>) => {
    await action();
    return true;
  });
  render(
    <KeptCloudHomes
      api={api as any}
      browserId="browser-1"
      runFreshAuthAction={runFreshAuthAction}
      newIdempotencyKey={() => "key-1"}
    />,
  );
  return { api, runFreshAuthAction };
}

describe("Kept /home data", () => {
  it("shows nothing when nothing is kept", async () => {
    const { api } = setup([]);
    await waitFor(() => expect(api.listCloudVolumes).toHaveBeenCalled());
    expect(
      screen.queryByRole("region", { name: "Kept /home data" }),
    ).toBeNull();
  });

  it("lists a kept /home and deletes it after confirmation, with fresh auth", async () => {
    const user = userEvent.setup();
    const { api, runFreshAuthAction } = setup();
    const section = await screen.findByRole("region", {
      name: "Kept /home data",
    });
    expect(within(section).getByText("/home of gpu-box")).toBeInTheDocument();
    expect(within(section).getByText("Kept")).toBeInTheDocument();
    await user.click(
      within(section).getByRole("button", {
        name: "Delete the kept /home of gpu-box",
      }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(dialog).toHaveTextContent(KEPT_HOME_DELETE_TEXT);
    // nothing happens before the confirmation
    expect(api.deleteCloudVolume).not.toHaveBeenCalled();
    await user.click(
      within(dialog).getByRole("button", { name: "Delete /home data" }),
    );
    await waitFor(() =>
      expect(api.deleteCloudVolume).toHaveBeenCalledWith({
        id: ID,
        idempotency_key: "key-1",
        browser_id: "browser-1",
      }),
    );
    expect(runFreshAuthAction).toHaveBeenCalled();
    expect(
      await within(section).findByText(
        /Deleted: unreadable; stored bytes removed within 7 days/,
      ),
    ).toBeInTheDocument();
    expect(
      within(section).queryByRole("button", { name: /Delete the kept/ }),
    ).toBeNull();
  });

  it("cancelling the confirmation deletes nothing", async () => {
    const user = userEvent.setup();
    const { api } = setup();
    const section = await screen.findByRole("region", {
      name: "Kept /home data",
    });
    await user.click(
      within(section).getByRole("button", {
        name: "Delete the kept /home of gpu-box",
      }),
    );
    const dialog = await screen.findByRole("dialog");
    await user.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(api.deleteCloudVolume).not.toHaveBeenCalled();
  });
});
