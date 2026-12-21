import { fireEvent, render, screen, waitFor } from "@testing-library/react";

import { releasePlanSha256 } from "@cocalc/util/release-plan";
import { ReleasesAdmin } from "./releases";

const list = jest.fn();
const get = jest.fn();
const approve = jest.fn();
const appendEvent = jest.fn();
let freshAuthCompleted = true;
const mockRunFreshAuthAction = jest.fn(async (action: () => Promise<void>) => {
  if (!freshAuthCompleted) return false;
  await action();
  return true;
});

jest.mock("@cocalc/frontend/auth/fresh-auth", () => ({
  FreshAuthModal: () => <div data-testid="fresh-auth-modal" />,
  useFreshAuthAction: () => ({
    runFreshAuthAction: mockRunFreshAuthAction,
    freshAuthModalProps: {},
  }),
}));

let isAdmin = true;
jest.mock("@cocalc/frontend/app-framework", () => ({
  useTypedRedux: (store: string, key: string) =>
    store === "account" && key === "is_admin" ? isAdmin : undefined,
}));

jest.mock("@cocalc/frontend/components", () => ({
  TimeAgo: ({ date }: { date: string }) => <span>{date}</span>,
}));

jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    conat_client: {
      hub: {
        releases: {
          list: (...args) => list(...args),
          get: (...args) => get(...args),
          approve: (...args) => approve(...args),
          appendEvent: (...args) => appendEvent(...args),
        },
      },
    },
  },
}));

const PLAN = { hosts: ["synthetic-host-1"], steps: ["upgrade"] };
const PLAN_SHA = releasePlanSha256(PLAN);
const RUNNER = "55555555-5555-4555-8555-555555555555";

function release(over: Record<string, unknown> = {}) {
  return {
    number: 3,
    title: "synthetic release",
    site: "release.example",
    action: "release.run",
    plan_sha256: PLAN_SHA,
    commits: { tooling: "1".repeat(40) },
    digests: { runner: "b".repeat(64) },
    binding_sha256: "c".repeat(64),
    status: "draft",
    supersedes: null,
    approval_id: null,
    created_by: "11111111-1111-4111-8111-111111111111",
    created: "2026-01-01T00:00:00.000Z",
    ...over,
  };
}

function loaded(over: Record<string, unknown> = {}, events: any[] = []) {
  return {
    release: release(over),
    plan: PLAN,
    events: [
      {
        seq: 1,
        kind: "created",
        actor_account_id: "11111111-1111-4111-8111-111111111111",
        detail: { plan_sha256: PLAN_SHA },
        created: "2026-01-01T00:00:00.000Z",
      },
      ...events,
    ],
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  freshAuthCompleted = true;
  isAdmin = true;
});

test("the list shows each release with a text status and opens it", async () => {
  list.mockResolvedValue([
    release({ number: 4, title: "newer", status: "completed" }),
    release(),
  ]);
  const onOpenRelease = jest.fn();
  render(<ReleasesAdmin onOpenRelease={onOpenRelease} />);
  const open = await screen.findByRole("button", {
    name: "Release 4: newer",
  });
  expect(screen.getByText("Completed")).toBeInTheDocument();
  expect(screen.getByText("Draft")).toBeInTheDocument();
  fireEvent.click(open);
  expect(onOpenRelease).toHaveBeenCalledWith(4);
  expect(list).toHaveBeenCalledWith({ limit: 200 });
});

test("the list shows an empty state and load errors", async () => {
  list.mockResolvedValueOnce([]);
  const { unmount } = render(<ReleasesAdmin onOpenRelease={jest.fn()} />);
  expect(await screen.findByText("No releases yet")).toBeInTheDocument();
  unmount();
  list.mockRejectedValueOnce(new Error("hub unavailable"));
  render(<ReleasesAdmin onOpenRelease={jest.fn()} />);
  expect(await screen.findByText("hub unavailable")).toBeInTheDocument();
});

test("the detail page shows the stored plan, its hash and the timeline", async () => {
  get.mockResolvedValue(
    loaded({}, [
      {
        seq: 2,
        kind: "review_verdict",
        actor_account_id: "22222222-2222-4222-8222-222222222222",
        detail: {
          verdict: "HOLD",
          reviewer: "synthetic-reviewer",
          note: "wait",
        },
        created: "2026-01-01T01:00:00.000Z",
      },
    ]),
  );
  render(<ReleasesAdmin releaseNumber={3} onOpenRelease={jest.fn()} />);
  expect(
    await screen.findByRole("heading", {
      name: "Release 3: synthetic release",
    }),
  ).toBeInTheDocument();
  expect(get).toHaveBeenCalledWith({ number: 3 });
  const plan = screen.getByLabelText("Plan of release 3");
  expect(plan.textContent).toContain("synthetic-host-1");
  // the plan region is keyboard reachable for scrolling
  expect(plan).toHaveAttribute("tabindex", "0");
  expect(screen.getAllByText(PLAN_SHA).length).toBeGreaterThan(0);
  expect(screen.getByText("Verdict: HOLD")).toBeInTheDocument();
  expect(screen.getByText("1. Plan created")).toBeInTheDocument();
});

test("approve sends the shown plan hash through fresh auth and reloads", async () => {
  get
    .mockResolvedValueOnce(loaded())
    .mockResolvedValueOnce(loaded({ status: "approved", approval_id: "x" }));
  approve.mockResolvedValue({});
  render(<ReleasesAdmin releaseNumber={3} onOpenRelease={jest.fn()} />);
  const button = await screen.findByRole("button", {
    name: "Approve release 3",
  });
  // needs a valid runner account and a reason
  expect(button).toBeDisabled();
  fireEvent.change(screen.getByLabelText("Runner account ID"), {
    target: { value: "not-a-uuid" },
  });
  expect(screen.getByLabelText("Runner account ID")).toHaveAttribute(
    "aria-invalid",
    "true",
  );
  fireEvent.change(screen.getByLabelText("Runner account ID"), {
    target: { value: RUNNER.toUpperCase() },
  });
  fireEvent.change(screen.getByLabelText("Reason"), {
    target: { value: " reviewed the plan " },
  });
  expect(button).toBeEnabled();
  fireEvent.click(button);
  await waitFor(() =>
    expect(approve).toHaveBeenCalledWith({
      number: 3,
      plan_sha256: PLAN_SHA,
      consumer_account_id: RUNNER,
      reason: "reviewed the plan",
      expires_in_seconds: 4 * 3600,
    }),
  );
  expect(mockRunFreshAuthAction).toHaveBeenCalledTimes(1);
  expect(await screen.findByText("Release 3 approved")).toBeInTheDocument();
  await waitFor(() => expect(get).toHaveBeenCalledTimes(2));
  // an approved release offers no approve button
  await waitFor(() =>
    expect(
      screen.queryByRole("button", { name: "Approve release 3" }),
    ).not.toBeInTheDocument(),
  );
});

test("approve explains a missing second factor and does nothing when fresh auth is cancelled", async () => {
  get.mockResolvedValue(loaded());
  approve.mockRejectedValueOnce(
    Object.assign(new Error("two-factor authentication is required"), {
      code: "two_factor_required",
    }),
  );
  render(<ReleasesAdmin releaseNumber={3} onOpenRelease={jest.fn()} />);
  const button = await screen.findByRole("button", {
    name: "Approve release 3",
  });
  fireEvent.change(screen.getByLabelText("Runner account ID"), {
    target: { value: RUNNER },
  });
  fireEvent.change(screen.getByLabelText("Reason"), {
    target: { value: "r" },
  });
  fireEvent.click(button);
  expect(
    await screen.findByText(/needs two-factor authentication/),
  ).toBeInTheDocument();
  freshAuthCompleted = false;
  fireEvent.click(button);
  await waitFor(() => expect(mockRunFreshAuthAction).toHaveBeenCalledTimes(2));
  expect(approve).toHaveBeenCalledTimes(1);
  expect(screen.queryByText("Release 3 approved")).not.toBeInTheDocument();
});

test("a review verdict is appended to the timeline", async () => {
  get.mockResolvedValue(loaded({ status: "approved", approval_id: "x" }));
  appendEvent.mockResolvedValue({});
  render(<ReleasesAdmin releaseNumber={3} onOpenRelease={jest.fn()} />);
  const record = await screen.findByRole("button", { name: "Record verdict" });
  expect(record).toBeDisabled();
  fireEvent.mouseDown(screen.getByLabelText("Verdict"));
  fireEvent.click(await screen.findByTitle("CLEAR"));
  fireEvent.change(screen.getByLabelText("Reviewer"), {
    target: { value: "synthetic-reviewer" },
  });
  fireEvent.change(screen.getByLabelText("Note"), {
    target: { value: "looks right" },
  });
  fireEvent.click(record);
  await waitFor(() =>
    expect(appendEvent).toHaveBeenCalledWith({
      number: 3,
      kind: "review_verdict",
      detail: {
        verdict: "CLEAR",
        reviewer: "synthetic-reviewer",
        note: "looks right",
      },
    }),
  );
  expect(await screen.findByText("Verdict recorded")).toBeInTheDocument();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

test("navigation: a late response for the previous release never replaces the current one or its targets", async () => {
  const first = deferred<any>();
  get.mockImplementation(({ number }) =>
    number === 1
      ? first.promise
      : Promise.resolve(loaded({ number: 2, title: "second" })),
  );
  approve.mockResolvedValue({});
  appendEvent.mockResolvedValue({});
  const { rerender } = render(
    <ReleasesAdmin releaseNumber={1} onOpenRelease={jest.fn()} />,
  );
  rerender(<ReleasesAdmin releaseNumber={2} onOpenRelease={jest.fn()} />);
  expect(
    await screen.findByRole("heading", { name: "Release 2: second" }),
  ).toBeInTheDocument();
  // the old request for release 1 resolves last
  first.resolve(loaded({ number: 1, title: "first" }));
  await new Promise((r) => setTimeout(r, 0));
  expect(
    screen.queryByRole("heading", { name: "Release 1: first" }),
  ).not.toBeInTheDocument();
  expect(
    screen.getByRole("heading", { name: "Release 2: second" }),
  ).toBeInTheDocument();
  // the verdict goes to the release on screen
  fireEvent.mouseDown(screen.getByLabelText("Verdict"));
  fireEvent.click(await screen.findByTitle("HOLD"));
  fireEvent.click(screen.getByRole("button", { name: "Record verdict" }));
  await waitFor(() =>
    expect(appendEvent).toHaveBeenCalledWith(
      expect.objectContaining({ number: 2, kind: "review_verdict" }),
    ),
  );
  // and so does the approval
  fireEvent.change(screen.getByLabelText("Runner account ID"), {
    target: { value: RUNNER },
  });
  fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "r" } });
  fireEvent.click(screen.getByRole("button", { name: "Approve release 2" }));
  await waitFor(() =>
    expect(approve).toHaveBeenCalledWith(
      expect.objectContaining({ number: 2, plan_sha256: PLAN_SHA }),
    ),
  );
  expect(approve).toHaveBeenCalledTimes(1);
});

test("a response for a different release than requested is refused and nothing is actionable", async () => {
  get.mockResolvedValue(loaded({ number: 9, title: "other" }));
  render(<ReleasesAdmin releaseNumber={3} onOpenRelease={jest.fn()} />);
  expect(
    await screen.findByText(/returned a different release than 3/),
  ).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: /Approve release/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Record verdict" })).toBeNull();
});

test("approve refuses when the displayed plan does not match the hash being signed", async () => {
  get.mockResolvedValue({
    ...loaded(),
    plan: { hosts: ["a-different-host"] },
  });
  render(<ReleasesAdmin releaseNumber={3} onOpenRelease={jest.fn()} />);
  const button = await screen.findByRole("button", {
    name: "Approve release 3",
  });
  fireEvent.change(screen.getByLabelText("Runner account ID"), {
    target: { value: RUNNER },
  });
  fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "r" } });
  fireEvent.click(button);
  expect(
    await screen.findByText(/does not match its hash/),
  ).toBeInTheDocument();
  expect(approve).not.toHaveBeenCalled();
});

test("non-admins see a plain refusal and no data is requested", async () => {
  isAdmin = false;
  render(<ReleasesAdmin onOpenRelease={jest.fn()} />);
  expect(
    screen.getByText("Releases are only available to site administrators."),
  ).toBeInTheDocument();
  render(<ReleasesAdmin releaseNumber={3} onOpenRelease={jest.fn()} />);
  expect(list).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
});

test("a failed reload after approve shows the error and keeps actions hidden", async () => {
  get
    .mockResolvedValueOnce(loaded())
    .mockRejectedValueOnce(new Error("hub went away"));
  approve.mockResolvedValue({});
  render(<ReleasesAdmin releaseNumber={3} onOpenRelease={jest.fn()} />);
  const button = await screen.findByRole("button", {
    name: "Approve release 3",
  });
  fireEvent.change(screen.getByLabelText("Runner account ID"), {
    target: { value: RUNNER },
  });
  fireEvent.change(screen.getByLabelText("Reason"), { target: { value: "r" } });
  fireEvent.click(button);
  expect(await screen.findByText("hub went away")).toBeInTheDocument();
  expect(screen.getByText("Failed to reload release 3")).toBeInTheDocument();
  expect(screen.getByText("Release 3 approved")).toBeInTheDocument();
  // the done approval must not look repeatable on the stale draft
  expect(
    screen.queryByRole("button", { name: "Approve release 3" }),
  ).toBeNull();
  expect(screen.queryByRole("button", { name: "Record verdict" })).toBeNull();
  // a successful reload brings the page back
  get.mockResolvedValueOnce(loaded({ status: "approved", approval_id: "x" }));
  fireEvent.click(screen.getByRole("button", { name: "Reload" }));
  expect(
    await screen.findByRole("button", { name: "Record verdict" }),
  ).toBeInTheDocument();
  expect(screen.queryByText("Failed to reload release 3")).toBeNull();
});

test("focus moves to the release heading on open and to the list heading on return", async () => {
  get.mockResolvedValue(loaded());
  const { unmount } = render(
    <ReleasesAdmin releaseNumber={3} onOpenRelease={jest.fn()} />,
  );
  const heading = await screen.findByRole("heading", {
    name: "Release 3: synthetic release",
  });
  await waitFor(() => expect(heading).toHaveFocus());
  unmount();
  list.mockResolvedValue([release()]);
  render(<ReleasesAdmin onOpenRelease={jest.fn()} />);
  const listHeading = await screen.findByRole("heading", {
    name: "All releases",
  });
  await waitFor(() => expect(listHeading).toHaveFocus());
});
