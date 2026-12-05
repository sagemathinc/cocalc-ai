import {
  parseTodo,
  todoGroups,
  todoItemCategory,
  todoItemKey,
  todoLinkAllowed,
  todoProgress,
  TODO_LIMITS,
} from "./cocalc-todo";

const list = {
  format: "cocalc-todo",
  version: 1,
  id: "agents-polish",
  title: "Agents polish",
  updated: "2026-10-25T06:40:00Z",
  categories: { review: { label: "In review", color: "#1677ff" } },
  sections: [
    { id: "ready", title: "Ready to merge" },
    { id: "empty", title: "Nothing here" },
    { id: "next", title: "Next", description: "After the merges." },
  ],
  items: [
    { id: "b", title: "Retarget #1379", status: "todo", section: "next" },
    {
      id: "a",
      title: "Questions panel",
      status: "waiting",
      section: "ready",
      category: "review",
      priority: "high",
      waiting_for: "William's merge go",
      links: [{ label: "PR", url: "https://github.com/x/y/pull/1" }],
    },
    { id: "c", title: "Loose end", status: "done" },
    { id: "d", title: "Dropped", status: "cancelled", section: "gone" },
  ],
};

test("a valid list reads back as written", () => {
  const { ok, todo, problems } = parseTodo(JSON.stringify(list));
  expect(problems).toEqual([]);
  expect(ok).toBe(true);
  // Nothing is added to a valid list: no keys, the categories as written.
  expect(todo?.items).toEqual(list.items);
  expect(todo?.categories).toEqual(list.categories);
  expect(todo?.items.map(todoItemKey)).toEqual(["b", "a", "c", "d"]);
  expect(todoItemCategory(todo!, todo!.items[1])).toEqual({
    label: "In review",
    color: "#1677ff",
    known: true,
  });
  expect(todoItemCategory(todo!, todo!.items[0])).toBeUndefined();
  expect(todo?.title).toBe("Agents polish");
  expect(todo?.items.map((i) => i.id)).toEqual(["b", "a", "c", "d"]);
  expect(todo?.items[1]).toMatchObject({
    category: "review",
    priority: "high",
    waiting_for: "William's merge go",
  });
});

test("groups follow the sections, then items without a known section", () => {
  const { todo } = parseTodo(JSON.stringify(list));
  const groups = todoGroups(todo!);
  expect(groups.map((g) => g.section?.id)).toEqual([
    "ready",
    "next",
    undefined,
  ]);
  expect(groups[2].items.map((i) => i.id)).toEqual(["c", "d"]);
});

test("progress leaves cancelled items out", () => {
  const { todo } = parseTodo(JSON.stringify(list));
  expect(todoProgress(todo!.items)).toEqual({ done: 1, total: 3 });
});

test("bad items are named and skipped; slips are named and kept", () => {
  const { ok, todo, problems } = parseTodo(
    JSON.stringify({
      ...list,
      items: [
        { id: "x", title: "Fine", status: "doing" },
        { id: "x", title: "Twice", status: "todo" },
        { id: "y", title: "", status: "todo" },
        { id: "z", title: "Odd status", status: "maybe" },
        {
          id: "w",
          title: "Bad bits",
          status: "todo",
          category: "nope",
          links: [{ label: "evil", url: "javascript:alert(1)" }],
        },
      ],
    }),
  );
  expect(ok).toBe(false);
  expect(todo?.items.map((i) => i.title)).toEqual([
    "Fine",
    "Twice",
    "Bad bits",
  ]);
  expect(todo?.items[2].category).toBe("nope");
  expect(todo?.items[2].links).toBeUndefined();
  expect(problems.map((p) => [p.path, !!p.kept])).toEqual([
    ["items[1].id", true],
    ["items[2].title", false],
    ["items[3].status", false],
    ["items[4].category", true],
    ["items[4].links[0]", false],
  ]);
});

test("an unknown category is kept, shown as a plain label, and named", () => {
  const { ok, todo, problems } = parseTodo(
    JSON.stringify({
      ...list,
      items: [
        { id: "a", title: "A", status: "todo", category: "needs-you" },
        { id: "b", title: "B", status: "todo", category: "review" },
        { id: "c", title: "C", status: "todo", category: 3 },
        { id: "d", title: "D", status: "todo", category: "" },
      ],
    }),
  );
  expect(ok).toBe(false);
  expect(todo?.items.map((i) => i.id)).toEqual(["a", "b", "c", "d"]);
  expect(todo?.items.map((i) => i.category)).toEqual([
    "needs-you",
    "review",
    undefined,
    undefined,
  ]);
  expect(todoItemCategory(todo!, todo!.items[0])).toEqual({
    label: "needs-you",
    known: false,
  });
  expect(todoItemCategory(todo!, todo!.items[1])?.known).toBe(true);
  expect(problems).toEqual([
    {
      path: "items[0].category",
      message:
        '"needs-you" is not one of the categories; shown as a plain label',
      kept: true,
    },
    { path: "items[2].category", message: "must be one of the categories" },
    { path: "items[3].category", message: "must be one of the categories" },
  ]);
});

test("items sharing an id are all shown, each with its own key", () => {
  const { todo, problems } = parseTodo(
    JSON.stringify({
      ...list,
      items: [
        { id: "x", title: "First", status: "todo" },
        { id: "y", title: "Other", status: "done" },
        { id: "x", title: "Second", status: "doing" },
        { id: "x", title: "Third", status: "done" },
      ],
    }),
  );
  expect(todo?.items.map((i) => i.title)).toEqual([
    "First",
    "Other",
    "Second",
    "Third",
  ]);
  // The ids are as written; only the repeats get a key, never a real id.
  expect(todo?.items.map((i) => i.id)).toEqual(["x", "y", "x", "x"]);
  expect(todo?.items[0].key).toBeUndefined();
  const keys = todo!.items.map(todoItemKey);
  expect(keys).toEqual(["x", "y", "x~2", "x~3"]);
  expect(new Set(keys).size).toBe(keys.length);
  expect(problems.map((p) => [p.path, p.kept])).toEqual([
    ["items[2].id", true],
    ["items[3].id", true],
  ]);
  expect(problems[0].message).toMatch(
    /"x" is used more than once; all are shown/,
  );
  expect(todoProgress(todo!.items)).toEqual({ done: 2, total: 4 });
});

test("not this format: problems and no list", () => {
  expect(parseTodo("{").todo).toBeUndefined();
  expect(parseTodo("[]").todo).toBeUndefined();
  const wrong = parseTodo(JSON.stringify({ ...list, format: "other" }));
  expect(wrong.todo).toBeUndefined();
  expect(wrong.problems[0].path).toBe("format");
  expect(
    parseTodo(JSON.stringify({ ...list, items: undefined })).todo,
  ).toBeUndefined();
});

test("too many items: the first ones are shown", () => {
  const items = Array.from({ length: TODO_LIMITS.maxItems + 5 }, (_, i) => ({
    id: `i${i}`,
    title: `Item ${i}`,
    status: "todo",
  }));
  const { todo, problems } = parseTodo(JSON.stringify({ ...list, items }));
  expect(todo?.items).toHaveLength(TODO_LIMITS.maxItems);
  expect(problems[0].path).toBe("items");
});

test("only web and mail links are allowed", () => {
  expect(todoLinkAllowed("https://cocalc.com")).toBe(true);
  expect(todoLinkAllowed("mailto:a@b.c")).toBe(true);
  expect(todoLinkAllowed("javascript:alert(1)")).toBe(false);
  expect(todoLinkAllowed("data:text/html,x")).toBe(false);
  expect(todoLinkAllowed(3)).toBe(false);
});

test("ids must be strings; a number never matches a string id", () => {
  const { todo, problems } = parseTodo(
    JSON.stringify({
      ...list,
      sections: [{ id: 1, title: "Numbered" }],
      items: [
        { id: 1, title: "Number", status: "todo" },
        { id: "1", title: "String", status: "todo", section: 1 },
      ],
    }),
  );
  expect(todo?.sections).toBeUndefined();
  expect(todo?.items.map((i) => i.id)).toEqual(["1"]);
  expect(todo?.items[0].section).toBeUndefined();
  expect(problems.map((p) => p.path)).toEqual([
    "sections[0].id",
    "items[0].id",
    "items[1].section",
  ]);
});

test("a category is one of the list's own, never an inherited name", () => {
  const { todo, problems } = parseTodo(
    JSON.stringify({
      ...list,
      items: [
        { id: "a", title: "A", status: "todo", category: "constructor" },
        { id: "b", title: "B", status: "todo", category: "toString" },
      ],
    }),
  );
  // Kept as plain labels, never resolved through the prototype.
  expect(todo?.items.map((i) => i.category)).toEqual([
    "constructor",
    "toString",
  ]);
  expect(todo!.items.map((i) => todoItemCategory(todo!, i))).toEqual([
    { label: "constructor", known: false },
    { label: "toString", known: false },
  ]);
  expect(
    todoItemCategory({ ...todo!, categories: undefined }, todo!.items[0]),
  ).toEqual({ label: "constructor", known: false });
  expect(problems.map((p) => p.path)).toEqual([
    "items[0].category",
    "items[1].category",
  ]);
});
