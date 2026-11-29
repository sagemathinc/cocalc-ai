import { launchClaudeInProject } from "./claude-subscription-in-project";
import { launchHarnessInProject } from "./harness-launcher";

const mockClaudeCodeToolsDir = jest.fn();
jest.mock("./claude-code-tools", () => ({
  claudeCodeToolsDir: (...args) => mockClaudeCodeToolsDir(...args),
}));
jest.mock("./claude-subscription-in-project", () => ({
  launchClaudeInProject: jest.fn(),
}));
const mockGetProject = jest.fn();
jest.mock("../sqlite/projects", () => ({
  getProject: (...args) => mockGetProject(...args),
}));
// harness-authority's own imports reach the hub; only its messages are used.
jest.mock("./anthropic-credential-relay", () => ({}));
jest.mock("./claude-subscription-registry", () => ({}));

const conversation = { path: "a.chat", threadId: "thread-a" };
const claude = {
  version: 2 as const,
  kind: "acp" as const,
  id: "claude-code",
  revision: "0.113.0",
  cwd: "/home/user",
  credentialMode: "project-managed" as const,
  executionPolicy: "full-access" as const,
};
const binding = {
  projectId: "1892b11a-6c63-4a92-988d-01dcddc0bc79",
  accountId: "8a52c640-079f-496d-85cb-0147bdf9fd6d",
  profile: claude,
  credential: {
    version: 1 as const,
    provider: "anthropic" as const,
    mode: "project-secret" as const,
  },
};
const launched = { stop: jest.fn() };

beforeEach(() => {
  jest.clearAllMocks();
  mockGetProject.mockReturnValue({ state: "running" });
  mockClaudeCodeToolsDir.mockResolvedValue("/tools/v1/claude-code");
  (launchClaudeInProject as jest.Mock).mockResolvedValue(launched);
});

test.each([
  ["project-secret", { mode: "project-secret" }],
  [
    "account-api-key",
    {
      mode: "account-api-key",
      credentialId: "13ba1a66-881b-4fe1-b732-15088f82434f",
    },
  ],
  [
    "account-subscription",
    {
      mode: "account-subscription",
      credentialId: "13ba1a66-881b-4fe1-b732-15088f82434f",
    },
  ],
])("Claude Code with %s runs in the project's own container", async (_, c) => {
  const credential = { version: 1, provider: "anthropic", ...c } as any;
  await expect(
    launchHarnessInProject(
      { ...binding, credential },
      {
        ...conversation,
        sessionId: "s-1",
      },
    ),
  ).resolves.toBe(launched);
  expect(launchClaudeInProject).toHaveBeenCalledWith(
    expect.objectContaining({ credential, profile: claude }),
    { ...conversation, sessionId: "s-1" },
  );
});

test("a new conversation is launched without a session id", async () => {
  await launchHarnessInProject(binding, conversation);
  expect((launchClaudeInProject as jest.Mock).mock.calls[0][1]).toEqual(
    conversation,
  );
});

test("a custom ACP agent from before fails with a clear message, launching nothing", async () => {
  await expect(
    launchHarnessInProject(
      {
        ...binding,
        profile: {
          version: 1,
          kind: "acp",
          id: "test",
          revision: "1",
          executable: "/home/user/bin/harness",
          args: [],
          cwd: "/home/user",
          credentialMode: "project-managed",
          executionPolicy: "full-access",
        },
        credential: {
          version: 1,
          provider: "project",
          mode: "project-managed",
        },
      } as any,
      conversation,
    ),
  ).rejects.toThrow("Custom ACP agents are no longer available");
  expect(launchClaudeInProject).not.toHaveBeenCalled();
});

test("CoCalc-funded Claude fails with a clear message, launching nothing", async () => {
  await expect(
    launchHarnessInProject(
      {
        ...binding,
        credential: { version: 1, provider: "anthropic", mode: "site-funded" },
      },
      conversation,
    ),
  ).rejects.toThrow(
    "CoCalc-funded Claude is not available; use your own Claude subscription or API key",
  );
  expect(launchClaudeInProject).not.toHaveBeenCalled();
});

test("a project that is not on this host, or an invalid id, is refused", async () => {
  await expect(
    launchHarnessInProject({ ...binding, projectId: ".." }, conversation),
  ).rejects.toThrow("not available on this host");
  mockGetProject.mockReturnValue(undefined);
  await expect(launchHarnessInProject(binding, conversation)).rejects.toThrow(
    "not available on this host",
  );
  expect(launchClaudeInProject).not.toHaveBeenCalled();
});

test("a host whose tools lack Claude Code rejects before starting anything", async () => {
  mockClaudeCodeToolsDir.mockRejectedValue(
    new Error("Claude Code is not installed on this project host yet."),
  );
  await expect(launchHarnessInProject(binding, conversation)).rejects.toThrow(
    "not installed on this project host",
  );
  expect(launchClaudeInProject).not.toHaveBeenCalled();
});
