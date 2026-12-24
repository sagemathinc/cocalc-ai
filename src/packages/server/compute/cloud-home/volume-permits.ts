/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// Permission for one step that could lose or hide saved data if it ran without the
// check before it: creating a repository, pushing, recording a restore. The module
// that makes the check keeps its Permits to itself, so nothing else can issue one,
// whatever data it has.
//
// A permit holds nothing but its name. What it is for is kept here, where it can't
// be changed, copied or made up, and it is given out once. It ends with this
// process: after a restart of the hub, the check is made again.

/** Only a type: just the objects that Permits.issue returned are accepted. */
export interface Permit<Name extends string> {
  readonly permits: Name;
}

export class Permits<Name extends string, About extends object> {
  readonly #issued = new WeakMap<
    object,
    { about: Readonly<About>; used: boolean }
  >();
  readonly #name: Name;
  readonly #missing: string;

  /** `missing`: the error for anything that isn't a permit issued here */
  constructor(name: Name, missing: string) {
    this.#name = name;
    this.#missing = missing;
  }

  /** `about` is copied: only plain values, no objects in it */
  issue(about: About): Permit<Name> {
    const permit = Object.freeze({ permits: this.#name });
    this.#issued.set(permit, {
      about: Object.freeze({ ...about }),
      used: false,
    });
    return permit;
  }

  /** What it is for. Throws the second time. */
  use(permit: Permit<Name>): Readonly<About> {
    const found = this.#issued.get(permit);
    if (!found) throw new Error(`cloud volume: ${this.#missing}`);
    if (found.used) {
      throw new Error(`cloud volume: this ${this.#name} was used already`);
    }
    found.used = true;
    return found.about;
  }

  /** What one that was used is for; undefined for anything else. */
  afterUse(permit: Permit<Name>): Readonly<About> | undefined {
    const found = this.#issued.get(permit);
    return found?.used ? found.about : undefined;
  }
}
