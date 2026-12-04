import { supersededGeneratingDates, turnRunningUntil } from "../turn-span";

const at = (ms: number) => new Date(ms);
// An agent turn (ACP metadata) of a thread, started at `ms`.
const turn = (id: string, thread: string, ms: number, extra: object = {}) =>
  ({
    message_id: id,
    sender_id: "codex",
    acp_thread_id: "s",
    thread_id: thread,
    date: at(ms),
    ...extra,
  }) as any;

describe("a turn left generating", () => {
  it("ran at most until the next started turn of its thread", () => {
    const started = { generating: true };
    const turns = [
      turn("a0", "t", 1000, started),
      // a placeholder for a queued prompt has not started
      turn("queued", "t", 1500),
      turn("a2", "t", 3000, started),
      turn("a1", "t", 2000, { acp_started_at_ms: 2001 }),
    ];
    expect(turnRunningUntil(turns[0], turns)).toBe(2000);
    expect(turnRunningUntil(turns[3], turns)).toBe(3000);
    expect(turnRunningUntil(turns[2], turns)).toBe(Infinity);
  });

  it("the log lists exactly the generating turns a newer turn of the same thread follows", () => {
    const rows = [
      turn("stuck", "t", 1000, { generating: true }),
      turn("done", "t", 2000, { acp_started_at_ms: 2001 }),
      // a queued placeholder after the live turn supersedes nothing
      turn("queued", "t", 4000, { generating: false }),
      turn("live", "t", 3000, { generating: true }),
      // another thread: its only turn is its newest, so it may still run
      turn("other", "u", 1500, { generating: true }),
      // a person's message is not a turn, even after a generating one
      { message_id: "p", sender_id: "acct", thread_id: "u", date: at(9000) },
    ];
    const messages = new Map(rows.map((row) => [`${row.date.valueOf()}`, row]));
    expect([...supersededGeneratingDates(messages)]).toEqual(["1000"]);
  });
});
