/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

import type { AcpStreamMessage } from "@cocalc/conat/ai/acp/types";
import { compactLivePreviewBatch } from "../live-preview-batch";

let seq = 0;
const event = (event: object) =>
  ({ type: "event", event, seq: seq++ }) as AcpStreamMessage;
const snapshot = (text: string) =>
  event({ type: "message", text, delta: false });
const thinking = (text: string) => event({ type: "thinking", text });
const peer = (text: string) => event({ type: "peerMessage", text });
const texts = (batch: AcpStreamMessage[]) =>
  batch.map((x) => `${(x as any).event.type}:${(x as any).event.text}`);

describe("compactLivePreviewBatch", () => {
  it("keeps the last of adjacent snapshots and joins adjacent reasoning", () => {
    expect(
      texts(
        compactLivePreviewBatch([
          snapshot("a"),
          snapshot("ab"),
          thinking("x"),
          thinking("y"),
          snapshot("abc"),
        ]),
      ),
    ).toEqual(["message:ab", "thinking:xy", "message:abc"]);
  });

  it("drops all but the newest snapshot if the batch is too large", () => {
    const long = "a".repeat(1000);
    const batch = [
      snapshot(long),
      peer("1"),
      snapshot(long + "b"),
      thinking("2"),
      snapshot(long + "bc"),
      peer("3"),
    ];
    expect(compactLivePreviewBatch(batch, 10_000)).toEqual(batch);
    expect(texts(compactLivePreviewBatch(batch, 2500))).toEqual([
      "peerMessage:1",
      "thinking:2",
      `message:${long}bc`,
      "peerMessage:3",
    ]);
  });

  it("keeps reasoning apart that a dropped snapshot separated", () => {
    const long = "a".repeat(1000);
    const once = compactLivePreviewBatch(
      [snapshot(long), thinking("1"), snapshot(long + "b"), thinking("2")],
      1700,
    );
    expect(texts(once)).toEqual([
      "thinking:1",
      `message:${long}b`,
      "thinking:2",
    ]);
    // more of block 2, then text and a block 3
    const twice = compactLivePreviewBatch(
      [...once, thinking(" more"), snapshot(long + "bc"), thinking("3")],
      1900,
    );
    expect(texts(twice)).toEqual([
      "thinking:1\n\n2 more",
      `message:${long}bc`,
      "thinking:3",
    ]);
  });

  it("then drops the oldest other events, never the newest snapshot or event", () => {
    const batch = [
      snapshot("text"),
      ...Array.from({ length: 100 }, (_, i) => peer(`${i}`)),
    ];
    const kept = texts(compactLivePreviewBatch(batch, 2000));
    expect(kept.length).toBeLessThan(10);
    expect(kept[0]).toBe("message:text");
    expect(kept.at(-1)).toBe("peerMessage:99");
    expect(texts(compactLivePreviewBatch(batch, 1))).toEqual([
      "message:text",
      "peerMessage:99",
    ]);
  });

  it("limits reasoning that is joined again and again", () => {
    const chunk = "x".repeat(1000);
    let waiting: AcpStreamMessage[] = [];
    for (let i = 0; i < 1000; i++) {
      waiting = compactLivePreviewBatch([...waiting, thinking(chunk)], 200_000);
    }
    const size = JSON.stringify(waiting).length;
    expect(size).toBeGreaterThan(100_000);
    expect(size).toBeLessThan(200_000);
  });
});
