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
  focusKeptCloudHomes,
  KeptCloudHomesBanner,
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
  it("shows each kept /home's stored size and monthly cost, and tells the page", async () => {
    const onVolumes = jest.fn();
    const list = [
      {
        ...kept,
        expires_at: null,
        renew_days: null,
        stored_bytes: 2_500_000_000,
      },
      {
        ...kept,
        id: "55555555-5555-4555-8555-555555555555",
        vm_name: "other",
        expires_at: null,
        renew_days: null,
        stored_bytes: null,
      },
    ];
    render(
      <KeptCloudHomes
        api={{ listCloudVolumes: async () => list } as any}
        runFreshAuthAction={async () => true}
        newIdempotencyKey={() => "k"}
        onVolumes={onVolumes}
      />,
    );
    expect(await screen.findByText("2.5 GB")).toBeInTheDocument();
    expect(screen.getByText("· $0.13/month")).toBeInTheDocument();
    expect(screen.getByText("not measured yet")).toBeInTheDocument();
    // no renew without an expiry
    expect(screen.queryByRole("button", { name: /Renew/ })).toBeNull();
    expect(onVolumes).toHaveBeenCalledWith(list);
  });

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
        /Deleted: key removed; stored data being removed/,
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

describe("KeptCloudHomesBanner", () => {
  const base = {
    id: "v1",
    role: "home" as const,
    state: "kept" as const,
    owning_bay_id: "bay-0",
    vm_id: "vm1",
    vm_name: "gpu-box",
    detached_at: null,
    last_save_at: null,
    created_at: null,
    delete_requested_at: null,
    cleanup_waiting: false,
  };
  const store = () => {
    const m = new Map<string, string>();
    return {
      getItem: (k: string) => m.get(k) ?? null,
      setItem: (k: string, v: string) => void m.set(k, v),
    };
  };

  it("says kept /home is still stored and billed, with its size and cost, and snoozes for two weeks", async () => {
    const storage = store();
    let t = Date.parse("2026-12-18T08:00:00Z");
    const onReview = jest.fn();
    const volumes = [
      { ...base, stored_bytes: 30_000_000_000 },
      // the same VM's ~/ckpt: one VM, two volumes
      {
        ...base,
        id: "v4",
        role: "ckpt" as const,
        stored_bytes: 1_000_000_000,
      },
      {
        ...base,
        id: "v2",
        vm_id: "another-vm",
        stored_bytes: 4_000_000_000,
      },
      { ...base, id: "v3", state: "deleting" as const, stored_bytes: 1 },
    ];
    const { unmount } = render(
      <KeptCloudHomesBanner
        volumes={volumes}
        onReview={onReview}
        now={() => t}
        storage={storage}
      />,
    );
    expect(
      screen.getByText(
        "You are keeping the /home data of 2 deleted VMs (35 GB, $1.75/month).",
      ),
    ).toBeInTheDocument();
    expect(screen.getByText(/never deleted automatically/)).toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: "Review kept /home data" }),
    );
    expect(onReview).toHaveBeenCalled();
    await userEvent.click(screen.getByRole("button", { name: /close/i }));
    expect(screen.queryByText(/You are keeping/)).toBeNull();
    unmount();
    // still dismissed a week later; back after two weeks
    t += 7 * 24 * 3600_000;
    const again = render(
      <KeptCloudHomesBanner
        volumes={volumes}
        now={() => t}
        storage={storage}
      />,
    );
    expect(screen.queryByText(/You are keeping/)).toBeNull();
    again.unmount();
    t += 8 * 24 * 3600_000;
    render(
      <KeptCloudHomesBanner
        volumes={volumes}
        now={() => t}
        storage={storage}
      />,
    );
    expect(screen.getByText(/You are keeping/)).toBeInTheDocument();
  });

  it("by keyboard: the review action moves the focus to the kept /home heading, and the banner closes", async () => {
    const scrolled = jest.fn();
    Element.prototype.scrollIntoView = scrolled;
    render(
      <>
        <KeptCloudHomesBanner
          volumes={[{ ...base, stored_bytes: null }]}
          onReview={focusKeptCloudHomes}
          storage={store()}
        />
        <KeptCloudHomes
          api={
            {
              listCloudVolumes: async () => [
                { ...kept, expires_at: null, renew_days: null },
              ],
            } as any
          }
          runFreshAuthAction={async () => true}
          newIdempotencyKey={() => "k"}
        />
      </>,
    );
    const heading = await screen.findByRole("heading", {
      name: "Kept /home data",
    });
    const review = screen.getByRole("button", {
      name: "Review kept /home data",
    });
    await userEvent.tab();
    // (the banner's controls come first)
    while (document.activeElement !== review) await userEvent.tab();
    await userEvent.keyboard("{Enter}");
    expect(heading).toHaveFocus();
    expect(scrolled).toHaveBeenCalledWith({ block: "start" });
    // the close control, by keyboard too
    review.focus();
    const close = screen.getByRole("button", { name: /close/i });
    while (document.activeElement !== close) await userEvent.tab();
    await userEvent.keyboard("{Enter}");
    expect(screen.queryByText(/You are keeping/)).toBeNull();
  });

  it("shows nothing without kept /home, and no size when none is measured", () => {
    const { container, unmount } = render(
      <KeptCloudHomesBanner volumes={[]} storage={store()} />,
    );
    expect(container).toBeEmptyDOMElement();
    unmount();
    render(
      <KeptCloudHomesBanner
        volumes={[{ ...base, stored_bytes: null }]}
        storage={store()}
      />,
    );
    expect(
      screen.getByText("You are keeping the /home data of 1 deleted VM."),
    ).toBeInTheDocument();
  });
});
