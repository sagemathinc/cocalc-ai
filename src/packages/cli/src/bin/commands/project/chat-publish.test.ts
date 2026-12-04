import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Command } from "commander";
import { registerProjectChatCommands } from "./chat";

test("publish source uses turn context and explicit arguments override stale environment", async () => {
  const keys = [
    "COCALC_WORKBENCH",
    "COCALC_CODEX_CHAT_PATH",
    "COCALC_CODEX_THREAD_ID",
    "COCALC_CODEX_MESSAGE_DATE",
  ];
  const previous = keys.map((key) => process.env[key]);
  try {
    Object.assign(process.env, {
      COCALC_WORKBENCH: "1",
      COCALC_CODEX_CHAT_PATH: "/old.chat",
      COCALC_CODEX_THREAD_ID: "old-thread",
      COCALC_CODEX_MESSAGE_DATE: "old-date",
    });
    let result: any;
    let contextOptions: any;
    const root = new Command();
    registerProjectChatCommands(root.command("project"), {
      withContext: async (_command: any, _name: any, fn: any, options: any) => {
        contextOptions = options;
        return fn({});
      },
      projectChatArtifactData: async (args: any) => {
        result = args;
      },
    } as any);
    await root.parseAsync(
      [
        "project",
        "chat",
        "artifact",
        "publish",
        "--source",
        "/plan.md",
        "--path",
        "/current.chat",
        "--thread-id",
        "current",
        "--message-date",
        "current-date",
      ],
      { from: "user" },
    );
    assert.equal(result.path, "/current.chat");
    assert.equal(result.threadId, "current");
    assert.equal(result.messageDate, "current-date");
    assert.deepEqual(result.payload, {
      title: "plan.md",
      file: { path: "/plan.md" },
    });
    assert.equal(result.action, "publish");
    assert.deepEqual(contextOptions, {
      projectOnly: { projectIdentifier: undefined },
    });
    process.env.COCALC_WORKBENCH = "0";
    await assert.rejects(
      root.parseAsync(
        ["project", "chat", "artifact", "publish", "--source", "/plan.md"],
        { from: "user" },
      ),
      /workbench-enabled/,
    );
  } finally {
    keys.forEach((key, i) => {
      if (previous[i] === undefined) delete process.env[key];
      else process.env[key] = previous[i];
    });
  }
});

test("artifact context can use the current project without first connecting to the hub", async () => {
  const root = new Command();
  const projectId = "11111111-1111-4111-8111-111111111111";
  registerProjectChatCommands(root.command("project"), {
    withContext: async (_command: any, _name: any, fn: any, options: any) => {
      assert.deepEqual(options, {
        projectOnly: { projectIdentifier: projectId },
      });
      return fn({});
    },
    projectChatArtifactData: async (args: any) => {
      assert.equal(args.action, "context");
      assert.equal(args.projectIdentifier, projectId);
    },
  } as any);
  await root.parseAsync(
    [
      "project",
      "chat",
      "artifact",
      "context",
      "--project",
      projectId,
      "--path",
      "/home/user/.local/share/cocalc/agents/agent.chat",
      "--thread-id",
      "thread",
      "--message-date",
      "2026-09-26T05:18:10.980Z",
    ],
    { from: "user" },
  );
});

async function todoFile(name: string, value: unknown): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "cocalc-todo-"));
  const path = join(dir, name);
  await writeFile(
    path,
    typeof value === "string" ? value : JSON.stringify(value),
  );
  return path;
}

const slippedTodo = {
  format: "cocalc-todo",
  version: 1,
  title: "Polish",
  categories: { review: { label: "In review" } },
  items: [
    { id: "a", title: "A", status: "todo", category: "needs-you" },
    { id: "a", title: "B", status: "done", category: "review" },
  ],
};

test("artifact validate prints every warning; exit 1 only when the card cannot show it", async () => {
  const emitted: any[] = [];
  const root = new Command();
  registerProjectChatCommands(root.command("project"), {
    globalsFrom: () => ({}),
    emitSuccess: (_ctx: any, name: string, data: any) =>
      emitted.push({ name, data }),
  } as any);
  const previousExitCode = process.exitCode;
  try {
    const slipped = await todoFile("a.todo.json", slippedTodo);
    await root.parseAsync(
      ["project", "chat", "artifact", "validate", slipped],
      {
        from: "user",
      },
    );
    assert.equal(process.exitCode ?? 0, previousExitCode ?? 0);
    assert.equal(emitted[0].name, "project chat artifact validate");
    assert.deepEqual(emitted[0].data, {
      path: slipped,
      readable: true,
      items: 2,
      warnings: [
        'items[0].category: "needs-you" is not one of the categories; shown as a plain label',
        'items[1].id: "a" is used more than once; all are shown, but each item needs its own id',
      ],
    });

    const valid = await todoFile("b.todo.json", {
      ...slippedTodo,
      items: [{ id: "a", title: "A", status: "todo", category: "review" }],
    });
    await root.parseAsync(["project", "chat", "artifact", "validate", valid], {
      from: "user",
    });
    assert.deepEqual(emitted[1].data.warnings, []);
    assert.equal(process.exitCode ?? 0, previousExitCode ?? 0);

    const broken = await todoFile("c.todo.json", "{not json");
    await root.parseAsync(["project", "chat", "artifact", "validate", broken], {
      from: "user",
    });
    assert.equal(emitted[2].data.readable, false);
    assert.match(emitted[2].data.warnings[0], /^not JSON/);
    assert.equal(process.exitCode, 1);

    process.exitCode = previousExitCode;
    const shape = await todoFile("d.todo.json", []);
    await root.parseAsync(["project", "chat", "artifact", "validate", shape], {
      from: "user",
    });
    assert.deepEqual(emitted[3].data.warnings, ["not a JSON object"]);
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = previousExitCode;
  }
});

test("publishing a todo list reports its warnings to the writer", async () => {
  const previous = process.env.COCALC_WORKBENCH;
  process.env.COCALC_WORKBENCH = "1";
  try {
    let returned: any;
    const root = new Command();
    registerProjectChatCommands(root.command("project"), {
      withContext: async (_command: any, _name: any, fn: any) => {
        returned = await fn({});
      },
      projectChatArtifactData: async () => ({ artifact_id: "x" }),
    } as any);
    const publish = (source: string) =>
      root.parseAsync(
        [
          "project",
          "chat",
          "artifact",
          "publish",
          "--source",
          source,
          "--path",
          "/a.chat",
          "--thread-id",
          "t",
        ],
        { from: "user" },
      );
    await publish(await todoFile("a.todo.json", slippedTodo));
    assert.equal(returned.artifact_id, "x");
    assert.equal(returned.todo_warnings.length, 2);
    assert.match(returned.todo_warnings[0], /needs-you/);
    // A clean list, or one this CLI cannot read, publishes as before.
    await publish(await todoFile("b.todo.json", { ...slippedTodo, items: [] }));
    assert.deepEqual(returned, { artifact_id: "x" });
    await publish("/nonexistent/x.todo.json");
    assert.deepEqual(returned, { artifact_id: "x" });
  } finally {
    if (previous === undefined) delete process.env.COCALC_WORKBENCH;
    else process.env.COCALC_WORKBENCH = previous;
  }
});
