/*
 *  This file is part of CoCalc: Copyright (c) 2026 Sagemath, Inc.
 *  License: MS-RSL - see LICENSE.md for details
 */

// The seqs a stream knows it skipped, as sorted disjoint inclusive ranges.
// A jump in the changefeed from seq a to seq b adds ONE range (a+1..b-1)
// however large it is, and the smallest missing seq is the first range's start,
// so "received through" is O(1).  (A set of single seqs cost one entry per
// missing seq and a full scan per question; a large jump hung the browser.)

export type SeqRange = readonly [lo: number, hi: number];

export class MissingSeqs {
  private ranges: [number, number][] = [];
  private total = 0;

  // how many seqs are missing
  get size(): number {
    return this.total;
  }

  get rangeCount(): number {
    return this.ranges.length;
  }

  isEmpty(): boolean {
    return this.ranges.length === 0;
  }

  // smallest missing seq, if any
  min(): number | undefined {
    return this.ranges[0]?.[0];
  }

  // a copy of the ranges, in ascending order
  list(): SeqRange[] {
    return this.ranges.map(([lo, hi]) => [lo, hi] as const);
  }

  clear(): void {
    this.ranges = [];
    this.total = 0;
  }

  // index of the first range whose hi >= seq
  private firstEndingAtOrAfter(seq: number): number {
    let lo = 0;
    let hi = this.ranges.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.ranges[mid][1] < seq) {
        lo = mid + 1;
      } else {
        hi = mid;
      }
    }
    return lo;
  }

  has(seq: number): boolean {
    const i = this.firstEndingAtOrAfter(seq);
    return i < this.ranges.length && this.ranges[i][0] <= seq;
  }

  // mark lo..hi (inclusive) missing, merging with overlapping or adjacent ranges
  add(lo: number, hi: number): void {
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo) {
      return;
    }
    // first range that overlaps or touches [lo, hi]
    let i = this.firstEndingAtOrAfter(lo - 1);
    let newLo = lo;
    let newHi = hi;
    let j = i;
    while (j < this.ranges.length && this.ranges[j][0] <= hi + 1) {
      newLo = Math.min(newLo, this.ranges[j][0]);
      newHi = Math.max(newHi, this.ranges[j][1]);
      this.total -= this.ranges[j][1] - this.ranges[j][0] + 1;
      j += 1;
    }
    this.ranges.splice(i, j - i, [newLo, newHi]);
    this.total += newHi - newLo + 1;
  }

  // mark lo..hi (inclusive) no longer missing
  delete(lo: number, hi: number = lo): void {
    if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi < lo) {
      return;
    }
    const i = this.firstEndingAtOrAfter(lo);
    const replacement: [number, number][] = [];
    let j = i;
    while (j < this.ranges.length && this.ranges[j][0] <= hi) {
      const [rlo, rhi] = this.ranges[j];
      this.total -= rhi - rlo + 1;
      if (rlo < lo) {
        replacement.push([rlo, lo - 1]);
        this.total += lo - rlo;
      }
      if (rhi > hi) {
        replacement.push([hi + 1, rhi]);
        this.total += rhi - hi;
      }
      j += 1;
    }
    this.ranges.splice(i, j - i, ...replacement);
  }
}
