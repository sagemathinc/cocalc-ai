const assert = require("node:assert/strict");
const test = require("node:test");
const docs = require("../dist");
const { orderDocsEntries } = require("../dist/entries/order");

test("the registry requires all registered entry IDs", () => {
  assert.throws(
    () => orderDocsEntries(docs.DOCS_ENTRIES.slice(1)),
    /Unknown docs entry id/,
  );
  assert.deepEqual(
    orderDocsEntries([...docs.DOCS_ENTRIES].reverse()),
    docs.DOCS_ENTRIES,
  );
  assert.throws(
    () =>
      orderDocsEntries([
        ...docs.DOCS_ENTRIES,
        { ...docs.DOCS_ENTRIES[0], id: "not.in-order" },
      ]),
    /Unordered docs entry id: not.in-order/,
  );
  assert.throws(
    () => orderDocsEntries([...docs.DOCS_ENTRIES, docs.DOCS_ENTRIES[0]]),
    /Duplicate docs entry id/,
  );
});

test("the former light interface isn't mentioned any more", () => {
  for (const { body, id, searchKeywords, summary } of docs.DOCS_ENTRIES) {
    assert.doesNotMatch(
      `${body}\n${summary}\n${searchKeywords}`,
      /\/essential|\bEssential (?:CoCalc|projects)\b|from Essential/,
      id,
    );
  }
});
