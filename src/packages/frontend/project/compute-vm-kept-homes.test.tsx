/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import "@testing-library/jest-dom";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ConfigProvider } from "antd";
import type { ReactElement } from "react";
import KeptCloudHomes, {
  KEPT_HOME_DELETE_TEXT,
  listAllKeptCloudHomes,
  keptHomeExpiryDate,
} from "./compute-vm-kept-homes";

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
  expires_at: new Date(Date.now() + 100 * 24 * 3600_000).toISOString(),
  renew_days: 180,
} as const;
const RENEWED = new Date(Date.now() + 180 * 24 * 3600_000).toISOString();

function setup(
  list: any[] = [kept],
  wrap: (ui: ReactElement) => ReactElement = (ui) => ui,
) {
  const api = {
    listCloudVolumes: jest.fn(async () => list),
    deleteCloudVolume: jest.fn(async ({ id }: any) =>
      list.map((v) =>
        v.id === id ? { ...v, state: "deleting", cleanup_waiting: true } : v,
      ),
    ),
    renewCloudVolume: jest.fn(async ({ id }: any) =>
      list.map((v) => (v.id === id ? { ...v, expires_at: RENEWED } : v)),
    ),
  };
  const runFreshAuthAction = jest.fn(async (action: () => Promise<void>) => {
    await action();
    return true;
  });
  render(
    wrap(
      <KeptCloudHomes
        api={api as any}
        browserId="browser-1"
        runFreshAuthAction={runFreshAuthAction}
        newIdempotencyKey={() => "key-1"}
      />,
    ),
  );
  return { api, runFreshAuthAction };
}

describe("Kept /home data", () => {
  it("lists every page", async () => {
    const many = Array.from({ length: 501 }, (_, i) => ({
      ...kept,
      id: `00000000-0000-4000-8000-${`${i}`.padStart(12, "0")}`,
      vm_name: `vm-${i}`,
      expires_at: null,
      renew_days: null,
      cursor: `2026-12-17T10:00:00.000000|${i}`,
    }));
    // by id: the volume as the server has it now (vm-501 is gone)
    const byId = new Map<string, any>([
      [many[500].id, { ...many[500], state: "deleting" }],
    ]);
    const api = {
      listCloudVolumes: jest.fn(async (opts: any) =>
        opts.id
          ? byId.has(opts.id)
            ? [byId.get(opts.id)]
            : []
          : opts.after
            ? many.slice(500)
            : many.slice(0, 500),
      ),
      deleteCloudVolume: jest.fn(async ({ id }: any) =>
        many
          .slice(0, 500)
          .map((v) => (v.id === id ? { ...v, state: "deleting" } : v)),
      ),
      renewCloudVolume: jest.fn(),
    };
    render(
      <KeptCloudHomes
        api={api as any}
        runFreshAuthAction={async (action) => {
          await action();
          return true;
        }}
        newIdempotencyKey={() => "k"}
      />,
    );
    expect(await screen.findByText(/vm-500/)).toBeInTheDocument();
    expect(api.listCloudVolumes).toHaveBeenCalledWith({
      after: many[499].cursor,
    });
    // deleting the one beyond the first page: its own state is looked up
    const user = userEvent.setup();
    const row = () => screen.getByText("/home of vm-500").closest("tr")!;
    await user.click(
      within(row()).getByRole("button", {
        name: "Delete the kept /home of vm-500",
      }),
    );
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete /home data",
      }),
    );
    expect(
      await within(row()).findByText(/Deleted: key removed/),
    ).toBeInTheDocument();
    expect(within(row()).queryByText("Kept")).toBeNull();
    expect(within(row()).queryByRole("button", { name: /Delete/ })).toBeNull();
    expect(api.listCloudVolumes).toHaveBeenCalledWith({ id: many[500].id });
  }, 30_000);

  it("drops a volume that is gone after a delete, and stops a list that doesn't advance", async () => {
    const gone = { ...kept, expires_at: null, renew_days: null };
    const api = {
      listCloudVolumes: jest.fn(async (opts: any) => (opts.id ? [] : [gone])),
      deleteCloudVolume: jest.fn(async () => []),
      renewCloudVolume: jest.fn(),
    };
    const user = userEvent.setup();
    render(
      <KeptCloudHomes
        api={api as any}
        runFreshAuthAction={async (action) => {
          await action();
          return true;
        }}
        newIdempotencyKey={() => "k"}
      />,
    );
    await user.click(
      await screen.findByRole("button", {
        name: "Delete the kept /home of gpu-box",
      }),
    );
    await user.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Delete /home data",
      }),
    );
    await waitFor(() =>
      expect(screen.queryByText("/home of gpu-box")).toBeNull(),
    );
    // the same full page again
    const page = Array.from({ length: 500 }, (_, i) => ({
      ...kept,
      id: `00000000-0000-4000-8000-${`${i}`.padStart(12, "0")}`,
      cursor: `2026-12-17T10:00:00.000000|${i}`,
    }));
    await expect(
      listAllKeptCloudHomes({ listCloudVolumes: async () => page } as any),
    ).rejects.toThrow(/didn't advance/);
  });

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
        /Deleted: key removed; stored data removed within 7 days/,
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

  it("Escape closes the confirmation without deleting", async () => {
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
    await screen.findByRole("dialog");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(api.deleteCloudVolume).not.toHaveBeenCalled();
  });

  it("the confirmation follows the app's theme (ConfigProvider)", async () => {
    // the static Modal.confirm ignores ConfigProvider, so dark mode would
    // not apply to it; the hook-based one is rendered inside the provider
    const user = userEvent.setup();
    setup([kept], (ui) => (
      <ConfigProvider prefixCls="themed">{ui}</ConfigProvider>
    ));
    const section = await screen.findByRole("region", {
      name: "Kept /home data",
    });
    await user.click(
      within(section).getByRole("button", {
        name: "Delete the kept /home of gpu-box",
      }),
    );
    const dialog = await screen.findByRole("dialog");
    expect(dialog.closest(".themed-modal-confirm")).not.toBeNull();
    expect(
      within(dialog).getByRole("button", { name: "Delete /home data" }),
    ).toBeInTheDocument();
  });

  it("shows when a kept /home is deleted, and renews it with fresh auth", async () => {
    const user = userEvent.setup();
    const { api, runFreshAuthAction } = setup();
    const section = await screen.findByRole("region", {
      name: "Kept /home data",
    });
    expect(
      within(section).getByText(keptHomeExpiryDate(kept.expires_at)),
    ).toBeInTheDocument();
    const button = within(section).getByRole("button", {
      name: "Renew the kept /home of gpu-box for 180 days",
    });
    // keyboard operable
    button.focus();
    expect(button).toHaveFocus();
    await user.keyboard("{Enter}");
    await waitFor(() =>
      expect(api.renewCloudVolume).toHaveBeenCalledWith({
        id: ID,
        idempotency_key: "key-1",
        browser_id: "browser-1",
      }),
    );
    expect(runFreshAuthAction).toHaveBeenCalled();
    expect(
      await within(section).findByText(
        `/home of gpu-box is kept until ${keptHomeExpiryDate(RENEWED)}.`,
      ),
    ).toBeInTheDocument();
    expect(
      within(section).getByText(keptHomeExpiryDate(RENEWED)),
    ).toBeInTheDocument();
    expect(api.deleteCloudVolume).not.toHaveBeenCalled();
  });

  it("warns when a kept /home is deleted within a week", async () => {
    const soon = new Date(Date.now() + 2 * 24 * 3600_000).toISOString();
    setup([{ ...kept, expires_at: soon }]);
    const section = await screen.findByRole("region", {
      name: "Kept /home data",
    });
    expect(
      within(section).getByText(
        `${keptHomeExpiryDate(soon)} (soon: renew to keep it)`,
      ),
    ).toBeInTheDocument();
  });

  it("a volume being deleted has no expiry and no renew", async () => {
    setup([{ ...kept, state: "deleting", expires_at: null, renew_days: null }]);
    const section = await screen.findByRole("region", {
      name: "Kept /home data",
    });
    expect(within(section).queryByRole("button", { name: /Renew/ })).toBeNull();
  });
});
