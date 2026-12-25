import { act, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { fromJS } from "immutable";
import { SearchResults } from "./search-results";
import { closeSearch, getSearchState, openSearch } from "./search-store";

const openProject = jest.fn();
const fileSearch = jest.fn();
const contentSearch = jest.fn();
const snapshotSearch = jest.fn();

jest.mock("@cocalc/frontend/app-framework", () => {
  const { fromJS } = require("immutable");
  const projects = fromJS({
    p1: { title: "Thesis", last_edited: "2026-09-20" },
    p2: { title: "Plot lab", last_edited: "2026-09-21" },
  });
  return {
    redux: {
      getActions: () => ({
        open_project: (...a) => openProject(...a),
        setState: jest.fn(),
        set_active_tab: jest.fn(),
      }),
      getStore: () => ({ get: () => "me" }),
      getProjectActions: () => undefined,
    },
    useTypedRedux: (store: string, field: string) =>
      store === "projects"
        ? projects
        : field === "account_id"
          ? "me"
          : undefined,
  };
});
jest.mock("@cocalc/frontend/app-framework/project-runtime", () => ({
  ensureProjectReduxRuntime: async () => {},
}));
jest.mock("@cocalc/frontend/components", () => ({
  Icon: () => null,
  TimeAgo: () => null,
}));
jest.mock("@cocalc/frontend/chat/search-hit-time", () => ({
  SearchHitTime: () => null,
}));
let mockClient: any = undefined;
jest.mock("@cocalc/frontend/webapp-client", () => ({
  webapp_client: {
    get conat_client() {
      return mockClient;
    },
  },
}));
const mockAcquire = jest.fn(() => () => {});
jest.mock("@cocalc/frontend/agents/artifact-catalog-store", () => ({
  sharedArtifactCatalog: () => ({
    get: () => ({ entries: [], loading: false }),
    subscribe: () => () => {},
    acquire: (...a) => mockAcquire(...a),
  }),
  catalogResults: () => [],
}));
jest.mock("@cocalc/frontend/agents/artifact-names", () => ({
  useArtifactNames: () => ({ names: [] }),
}));
jest.mock("@cocalc/frontend/agents/message-search", () => ({}));
jest.mock("@cocalc/frontend/agents/search-runner", () => ({
  runAgentSearch: async () => ({
    hits: [],
    searched: 0,
    unavailable: 0,
    remaining: 0,
    limited: false,
    errors: [],
  }),
}));
jest.mock("@cocalc/frontend/people/collaborators", () => ({
  usePeople: () => [],
}));
const mockConversation = {
  conversation_id: "c1",
  project_id: "p1",
  title: "Weekly",
  last_activity: 1,
};
jest.mock("@cocalc/frontend/people/use-conversations", () => ({
  useConversations: () => ({
    conversations: [mockConversation],
    loading: false,
  }),
}));
const conversationSearch = jest.fn();
jest.mock("@cocalc/frontend/people/conversation-search", () => ({
  SEARCH_MAX_CONVERSATIONS: 50,
  searchConversations: (...a) => conversationSearch(...a),
}));
jest.mock("@cocalc/frontend/projects/project-aliases", () => ({
  useProjectAliases: () => new Map([["p1", "thesis"]]),
}));
jest.mock("@cocalc/frontend/projects/file-search-runner", () => ({
  ...jest.requireActual("@cocalc/frontend/projects/file-search-runner"),
  searchProjectFiles: (...a) => fileSearch(...a),
}));
jest.mock("./content-search", () => ({
  searchProjectContents: (...a) => contentSearch(...a),
  searchProjectSnapshots: (...a) => snapshotSearch(...a),
}));

const props = {
  accountId: "me",
  agents: [],
  activity: {},
  available: () => true,
  matchAgent: () => false,
  agentTitle: () => "",
  onOpenAgent: jest.fn(),
  onOpenMessage: jest.fn(),
  onOpenArtifact: jest.fn(),
};

afterEach(() => act(() => closeSearch()));

test("the starting page's kind comes first and expanded; host searches report coverage", async () => {
  fileSearch.mockResolvedValue({ paths: ["plots/a.png"], truncated: false });
  contentSearch.mockImplementation(async (project_id) => {
    if (project_id === "p1") throw Error("host down");
    return {
      items: [{ project_id, path: "x.py", line: 4, text: "plot(x)" }],
      truncated: false,
    };
  });
  act(() => openSearch("plot", "projects"));
  render(<SearchResults {...props} />);
  const headers = screen.getAllByRole("button", { expanded: true });
  expect(headers[0]).toHaveTextContent("Projects");
  // Instant: titles match.
  expect(
    screen.getByRole("button", { name: "Open project Plot lab" }),
  ).toBeInTheDocument();
  // Searched on the hosts: file names and contents, with coverage.
  expect(
    await screen.findByRole("button", { name: /Open plots\/a.png in Thesis/ }),
  ).toBeInTheDocument();
  expect(
    await screen.findByRole("button", { name: "Open x.py line 4 in Plot lab" }),
  ).toBeInTheDocument();
  expect(await screen.findByText(/1 unavailable/)).toBeInTheDocument();
  // Other kinds are collapsed below.
  expect(
    screen.getByRole("button", { name: /Agents/, expanded: false }),
  ).toBeInTheDocument();
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Open project Plot lab" }));
  expect(openProject).toHaveBeenCalledWith({
    project_id: "p2",
    switch_to: true,
  });
  expect(getSearchState().open).toBe(false);
});

test("project aliases match", () => {
  act(() => openSearch("@thesis", "projects"));
  fileSearch.mockResolvedValue({ paths: [], truncated: false });
  contentSearch.mockResolvedValue({ items: [], truncated: false });
  render(<SearchResults {...props} />);
  const region = screen.getByRole("region", { name: "Search results" });
  expect(
    within(region).getByRole("button", { name: "Open project Thesis" }),
  ).toBeInTheDocument();
});

test("when file names and contents find nothing, the snapshots are searched", async () => {
  fileSearch.mockResolvedValue({ paths: [], truncated: false });
  contentSearch.mockResolvedValue({ items: [], truncated: false });
  snapshotSearch.mockImplementation(async (project_id) => ({
    items:
      project_id === "p1"
        ? [{ project_id, snapshot: "2026-09-01T10:00:00Z", path: "gone.tex" }]
        : [],
    truncated: false,
  }));
  act(() => openSearch("gone", "projects"));
  render(<SearchResults {...props} />);
  expect(
    await screen.findByRole("button", {
      name: "Open gone.tex from snapshot 2026-09-01T10:00:00Z in Thesis",
    }),
  ).toBeInTheDocument();
});

test("people searches message text in conversations", async () => {
  conversationSearch.mockImplementation(async ({ conversations, onProgress }) =>
    onProgress(
      [
        {
          conversation: conversations[0],
          hit: { row_id: 1, segment_id: "head", snippet: "the budget is due" },
        },
      ],
      1,
      0,
    ),
  );
  act(() => openSearch("budget", "people"));
  render(<SearchResults {...props} />);
  const hit = await screen.findByRole("button", {
    name: "Open message in Weekly",
  });
  expect(hit).toHaveTextContent("the budget is due");
  await userEvent.setup().click(hit);
  expect(getSearchState().open).toBe(false);
});

test("an older hub: global artifact search starts the per-project catalog itself", async () => {
  // A hub without the account-wide reads (no capabilities method).
  mockClient = { hub: { artifactCatalog: { listProject: jest.fn() } } };
  try {
    act(() => openSearch("report", "artifacts"));
    render(
      <SearchResults
        {...props}
        agents={[
          {
            name: "a",
            endpoint: { project_id: "p1", agent_id: "a" },
            path: "/a.chat",
            thread_id: "t",
          } as any,
        ]}
      />,
    );
    await act(async () => {});
    expect(mockAcquire).toHaveBeenCalledWith(["p1"]);
  } finally {
    mockClient = undefined;
  }
});

const STOPPED = "The search was stopped early, so there may be more results.";

test("a message search that was cut off is not reported as no match", async () => {
  conversationSearch.mockImplementation(async ({ onProgress }) =>
    onProgress([], 1, 0, 1),
  );
  act(() => openSearch("budget", "people"));
  render(<SearchResults {...props} />);
  expect(await screen.findByText(STOPPED)).toBeInTheDocument();
  expect(
    screen.queryByText("No messages match in the conversations searched."),
  ).toBeNull();
});

test("a message search that was not cut off reports no match", async () => {
  conversationSearch.mockImplementation(async ({ onProgress }) =>
    onProgress([], 1, 0, 0),
  );
  act(() => openSearch("budget", "people"));
  render(<SearchResults {...props} />);
  expect(
    await screen.findByText("No messages match in the conversations searched."),
  ).toBeInTheDocument();
  expect(screen.queryByText(STOPPED)).toBeNull();
});

test("file searches that were cut off are not reported as no match", async () => {
  fileSearch.mockResolvedValue({ paths: [], truncated: true });
  contentSearch.mockResolvedValue({ items: [], truncated: true });
  snapshotSearch.mockResolvedValue({ items: [], truncated: true });
  act(() => openSearch("plot", "projects"));
  render(<SearchResults {...props} />);
  // File names, file contents, and the snapshots searched after both.
  await waitFor(() => expect(screen.getAllByText(STOPPED)).toHaveLength(3));
  expect(screen.queryByText(/in the projects searched\./)).toBeNull();
  expect(screen.queryByText(/in the snapshots searched\./)).toBeNull();
});
