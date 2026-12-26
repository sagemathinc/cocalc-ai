import { nameClaudeSubscriptions } from "../claude-subscription-ref";

const credentials = [
  { id: "aaaaaaaa-0000-4000-8000-000000000001", metadata: { label: "max_a" } },
  { id: "bbbbbbbb-0000-4000-8000-000000000001", metadata: {} },
  { id: "cccccccc-0000-4000-8000-000000000001", metadata: { label: "x" } },
  { id: "cccccccc-0000-4000-8000-000000000002", metadata: { label: "y" } },
] as any;
const text = (start: string) =>
  `Claude refused the sign-in of Claude subscription ${start}: continuing.`;

test("the owner sees the name of a subscription, as plain text", () => {
  expect(nameClaudeSubscriptions(text("aaaaaaaa"), credentials)).toBe(
    "Claude refused the sign-in of max\\_a: continuing.",
  );
});

test.each(["bbbbbbbb", "cccccccc", "dddddddd"])(
  "one without a name, an ambiguous one and another person's stay: %s",
  (start) => {
    expect(nameClaudeSubscriptions(text(start), credentials)).toBe(text(start));
  },
);

test("a collaborator, who has none of them, sees only the reference", () => {
  expect(nameClaudeSubscriptions(text("aaaaaaaa"), [])).toBe(text("aaaaaaaa"));
});
