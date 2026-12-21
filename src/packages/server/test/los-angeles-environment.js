/*
 *  This file is part of CoCalc: Copyright © 2026 Sagemath, Inc.
 *  License: MS-RSL – see LICENSE.md for details
 */

// A Jest environment that runs one test file with the process time zone set
// to America/Los_Angeles (restored afterwards). Use it with the docblock
//   /** @jest-environment ./test/los-angeles-environment.js */
// for code that must not depend on the hub's time zone: a test in a UTC
// process can't tell UTC handling from local-time handling. (Setting
// process.env.TZ inside a test file has no effect: the file sees a copy of
// the environment.)

const NodeEnvironment = require("jest-environment-node").TestEnvironment;

class LosAngelesEnvironment extends NodeEnvironment {
  constructor(config, context) {
    super(config, context);
    this.previousTz = process.env.TZ;
    process.env.TZ = "America/Los_Angeles";
  }

  async teardown() {
    if (this.previousTz == null) delete process.env.TZ;
    else process.env.TZ = this.previousTz;
    await super.teardown();
  }
}

module.exports = LosAngelesEnvironment;
