import {
  claudeTurnCredential,
  rememberClaudeTurnCredential,
} from "../claude-turn-credential";

const turn = { accountId: "a", projectId: "p", messageId: "m" };

test("knows only the exact request of this account", () => {
  rememberClaudeTurnCredential({ ...turn, credentialId: "one" });
  expect(claudeTurnCredential(turn)).toBe("one");
  for (const other of [
    { accountId: "b" },
    { projectId: "q" },
    { messageId: "n" },
    { accountId: undefined },
    { messageId: undefined },
  ])
    expect(claudeTurnCredential({ ...turn, ...other })).toBeUndefined();
});

test("the last send of a request counts, also without a subscription", () => {
  rememberClaudeTurnCredential({ ...turn, credentialId: "one" });
  rememberClaudeTurnCredential({ ...turn, credentialId: "two" });
  expect(claudeTurnCredential(turn)).toBe("two");
  rememberClaudeTurnCredential(turn);
  expect(claudeTurnCredential(turn)).toBeUndefined();
});

test("forgets the oldest requests", () => {
  for (let i = 0; i < 201; i++)
    rememberClaudeTurnCredential({
      ...turn,
      messageId: `m${i}`,
      credentialId: `c${i}`,
    });
  expect(claudeTurnCredential({ ...turn, messageId: "m0" })).toBeUndefined();
  expect(claudeTurnCredential({ ...turn, messageId: "m1" })).toBe("c1");
  expect(claudeTurnCredential({ ...turn, messageId: "m200" })).toBe("c200");
});
