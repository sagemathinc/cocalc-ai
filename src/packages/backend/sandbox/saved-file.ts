/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

/*
What CoCalc knows about the bytes of a synced text file on disk, and how that
relates to the document's history.

A save may only replace bytes that are already in the history. So for each
path the host keeps a SavedFile: the hash of the bytes that were last written
by a save (or taken into the history from the outside), and which version of
the history they are. It holds no text: the text of a version is computed from
the history when it is needed, and it is used only if its hash fits.
*/

import { createHash } from "node:crypto";
import {
  decodePatchId,
  legacyPatchId,
  PatchGraph,
  StringCodec,
  type Patch,
  type PatchId,
} from "patchflow";
import { stringMerge3 } from "@cocalc/sync/editor/generic/string-merge3";

export interface SavedFile {
  // of the bytes on disk
  sha256: string;
  // history epoch that seq and entry belong to
  epoch: number;
  // The writer had seen every history message with seq at most this. There
  // always is one, so that two records of one path can be ordered.
  seq: number;
  // Which value of the history the bytes are: that of all messages up to seq,
  // or that of one entry (an outside change taken into the history).
  // Undefined: the bytes are from a save, but from which version isn't known.
  version?: "seq" | "entry";
  // The heads of that version, if known: for "entry" always just the entry.
  heads?: PatchId[];
  // when this was recorded, in ms
  time: number;
  // the highest seq of any record of this path in this epoch
  maxSeq?: number;
}

/** Bytes that the host wrote for a page, not known yet to be a save. */
export interface WrittenFile {
  sha256: string;
  time: number; // in ms
}

// In place of a hash: the file was deleted, and the history knows.
export const DELETED = "deleted";

export function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

/**
 * What this host recorded, or what the history says about the last save: the
 * latter only if it is about a save that this host can't know. Two saves can
 * end in another order than their seqs, and their proofs in another one yet.
 */
export function newerSavedFile(
  record: SavedFile | undefined,
  proof: SavedFile | undefined,
): SavedFile | undefined {
  if (record == null || proof == null) return record ?? proof;
  if (record.epoch !== proof.epoch) {
    return record.epoch > proof.epoch ? record : proof;
  }
  if (record.sha256 === proof.sha256) {
    return record.version != null ? record : proof;
  }
  return proof.seq > (record.maxSeq ?? record.seq) ? proof : record;
}

export function isTextOf(text: string, saved: SavedFile): boolean {
  return saved.sha256 === DELETED ? text === "" : sha256(text) === saved.sha256;
}

// A file's time and the clocks of the authors don't agree exactly.
export const FILE_TIME_TOLERANCE_MS = 5_000;
// Bounds the work when very many entries are that close to the file's time.
const MAX_STATES_NEAR_FILE_TIME = 50;
// All projects of the host wait meanwhile.
const MAX_SEARCH_MS = 500;

function patchId(raw: unknown): PatchId | undefined {
  if (typeof raw === "number") return legacyPatchId(raw);
  if (typeof raw !== "string") return;
  if (!raw.includes("_")) {
    const legacy = new Date(raw).valueOf();
    if (!Number.isNaN(legacy)) return legacyPatchId(legacy);
  }
  return raw;
}

function timeMs(id: PatchId): number {
  return decodePatchId(id).timeMs;
}

function parsePatch(raw: unknown): unknown {
  return typeof raw === "string" ? JSON.parse(raw) : (raw ?? []);
}

export interface HistoryMessage {
  mesg: any;
  seq: number;
}

function toPatch(mesg: any): Patch | undefined {
  const time = patchId(mesg?.time);
  if (time == null) return;
  const mergeParent =
    mesg.merge_parent != null ? patchId(mesg.merge_parent) : undefined;
  return {
    time,
    wall: mesg.wall ?? timeMs(time),
    userId: mesg.user_id,
    parents: (mesg.parents ?? [])
      .map(patchId)
      .filter((x): x is PatchId => x != null),
    version: mesg.version,
    file: mesg.file,
    meta: mesg.meta,
    hash: typeof mesg.hash === "string" ? mesg.hash : undefined,
    ...(mesg.is_snapshot
      ? {
          isSnapshot: true,
          snapshot: mesg.snapshot,
          seqInfo: mesg.seq_info,
        }
      : { patch: parsePatch(mesg.patch) }),
    ...(mergeParent != null && typeof mesg.merge_patch === "string"
      ? { mergeParent, mergePatch: JSON.parse(mesg.merge_patch) }
      : {}),
    ...(mesg.inexact === true ? { inexact: true } : {}),
  };
}

/** The history of one text document, as read from its stream. */
export class TextHistory {
  private patches?: { patch: Patch; seq: number }[];

  constructor(private readonly messages: HistoryMessage[]) {}

  private allPatches(): { patch: Patch; seq: number }[] {
    this.patches ??= this.messages.flatMap(({ mesg, seq }) => {
      const patch = toPatch(mesg);
      return patch != null ? [{ patch, seq }] : [];
    });
    return this.patches;
  }

  // the history up to seq, or what the given heads consist of
  private graph(upTo: number | PatchId[] = Infinity): PatchGraph {
    // the same values as in the editor (see SyncDoc.buildPatchflowCodec)
    const graph = new PatchGraph({
      codec: {
        ...StringCodec,
        merge3: stringMerge3(StringCodec.fromString, StringCodec.toString),
      },
    });
    let use: (x: { patch: Patch; seq: number }) => boolean;
    if (typeof upTo === "number") {
      use = ({ seq }) => seq <= upTo;
    } else {
      const parents = new Map(
        this.allPatches()
          .filter(({ patch }) => !patch.isSnapshot)
          .map(({ patch }) => [patch.time, patch.parents ?? []]),
      );
      const known = new Set(this.allPatches().map(({ patch }) => patch.time));
      if (!upTo.every((id) => known.has(id))) {
        throw new Error("the history doesn't have these heads");
      }
      const ids = new Set<PatchId>();
      const todo = [...upTo];
      while (todo.length > 0) {
        const id = todo.pop()!;
        if (ids.has(id)) continue;
        ids.add(id);
        todo.push(...(parents.get(id) ?? []));
      }
      use = ({ patch }) => ids.has(patch.time);
    }
    graph.add(
      this.allPatches()
        .filter(use)
        .map(({ patch }) => patch),
    );
    return graph;
  }

  /**
   * The text of the saved file and the heads it consists of, or undefined if
   * the history no longer has it or gives other bytes.
   */
  textOf(saved: SavedFile): { text: string; heads: PatchId[] } | undefined {
    if (saved.version == null) return;
    // The heads say it exactly: the saver can have own entries after seq.
    const { heads, seq } = saved;
    for (const upTo of heads?.length ? [heads, seq] : [seq]) {
      if (saved.version === "entry" && upTo === seq) return;
      try {
        const graph = this.graph(upTo);
        const text = graph.value().toString();
        if (isTextOf(text, saved)) return { text, heads: graph.getHeads() };
      } catch {
        // e.g. an entry that this history doesn't have
      }
    }
  }

  /**
   * The entry by which these bytes were already taken in, as a change of this
   * base: after a restart, since adding an entry and recording it are two
   * steps, or by somebody else.
   */
  findTakenIn(
    hash: string,
    base: SavedFile | undefined,
  ): { entry: PatchId; seq: number } | undefined {
    for (let i = this.messages.length - 1; i >= 0; i--) {
      const { mesg, seq } = this.messages[i];
      if (base != null && seq <= base.seq) return;
      const id = patchId(mesg?.time);
      if (
        id != null &&
        !mesg.is_snapshot &&
        mesg.meta?.disk?.sha256 === hash &&
        // an entry made by a page doesn't name a base
        (mesg.meta.disk.base ?? base?.sha256) === base?.sha256
      ) {
        return { entry: id, seq };
      }
    }
  }

  /** What the document is now, as far as this history was read. */
  current(): { text: string; heads: PatchId[]; seq: number } | undefined {
    try {
      const graph = this.graph();
      const seq = this.messages.reduce((max, x) => Math.max(max, x.seq), 0);
      return { text: graph.value().toString(), heads: graph.getHeads(), seq };
    } catch {
      return;
    }
  }

  /** If there is an entry after seq that isn't a change of the file. */
  typedAfter(seq: number): boolean {
    return this.messages.some(
      (x) => x.seq > seq && !x.mesg.is_snapshot && x.mesg.meta?.disk == null,
    );
  }

  /**
   * If somebody typed after this save. The seq of a save without a proof can
   * be from before the entries with the saved text itself. So if the document
   * still has that text, nothing was typed.
   */
  typedSince(saved: SavedFile): boolean {
    if (!this.typedAfter(saved.seq)) return false;
    const now = this.current();
    return now != null && !isTextOf(now.text, saved);
  }

  /** The time of the newest entry up to seq, or undefined without one. */
  timeOfSeq(seq: number): number | undefined {
    let newest: number | undefined;
    for (const x of this.messages) {
      if (x.seq > seq) continue;
      const id = patchId(x.mesg?.time);
      if (id != null) newest = Math.max(newest ?? 0, timeMs(id));
    }
    return newest;
  }

  /**
   * The last save had all entries up to this seq. After it, an outside change
   * may have been taken in; a page that didn't have that yet can still save.
   */
  seqOfLastSave(saved: SavedFile): number {
    if (saved.version !== "entry") return saved.seq;
    const entry = this.messages.find(
      ({ mesg }) =>
        !mesg.is_snapshot && patchId(mesg?.time) === saved.heads?.[0],
    )?.mesg;
    if (entry?.meta?.disk == null) return saved.seq;
    const parents = new Set((entry.parents ?? []).map(patchId));
    let last = -1;
    for (const { mesg, seq } of this.messages) {
      if (!mesg.is_snapshot && parents.has(patchId(mesg?.time))) {
        last = Math.max(last, seq);
      }
    }
    return last;
  }

  /**
   * The version that had exactly these bytes at about this time.
   *
   * Only for the question if a file is from a save that left no proof. An
   * older text that was put back (e.g. by git) is in the history too, but not
   * at the time of the file. A state found for the bytes in the file
   * now is never the base of a difference.
   *
   * afterSeq: the last known save had all entries up to there, so a later save
   * has a later version. An earlier one was put back, however recent it is.
   */
  hadAt(
    hash: string,
    fileTimeMs: number,
    {
      afterSeq = -1,
      toleranceMs = FILE_TIME_TOLERANCE_MS,
    }: { afterSeq?: number; toleranceMs?: number } = {},
  ): Pick<SavedFile, "seq" | "version" | "heads"> | undefined {
    let graph: PatchGraph;
    try {
      graph = this.graph();
    } catch {
      return;
    }
    const giveUp = Date.now() + MAX_SEARCH_MS;
    const seqOf = new Map<PatchId, number>();
    // where the history had more than one head
    const severalHeads = new Set<number>();
    const heads = new Set<PatchId>();
    for (const { patch, seq } of this.allPatches()) {
      if (patch.isSnapshot || seqOf.has(patch.time)) continue;
      seqOf.set(patch.time, seq);
      for (const parent of patch.parents ?? []) heads.delete(parent);
      heads.add(patch.time);
      if (heads.size > 1) severalHeads.add(seq);
    }
    // newest first
    const times = graph.versions().reverse();
    let checked = 0;
    for (const [i, time] of times.entries()) {
      const next = i > 0 ? timeMs(times[i - 1]) : Infinity;
      if (next < fileTimeMs - toleranceMs) return;
      if (timeMs(time) > fileTimeMs + FILE_TIME_TOLERANCE_MS) continue;
      if (++checked > MAX_STATES_NEAR_FILE_TIME || Date.now() > giveUp) return;
      const seq = seqOf.get(time);
      if (seq == null || seq <= afterSeq) continue;
      try {
        if (sha256(graph.value({ time }).toString()) === hash) {
          return { seq, version: "entry", heads: [time] };
        }
        // Two people's edits at once: the text then was that of both.
        if (
          severalHeads.has(seq) &&
          sha256(this.graph(seq).value().toString()) === hash
        ) {
          return { seq, version: "seq" };
        }
      } catch {
        // a value that this history can't give
      }
    }
  }
}
