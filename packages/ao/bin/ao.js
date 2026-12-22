#!/usr/bin/env node
"use strict";
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const binary = process.env.AO_LOCAL_BINARY;
if (!binary || !path.isAbsolute(binary)) {
  console.error("Set AO_LOCAL_BINARY to the absolute path of the locally built ao executable.");
  process.exit(2);
}
const run = spawnSync(binary, process.argv.slice(2), { stdio: "inherit", shell: false });
if (run.error) console.error("Could not start the local executable.");
process.exitCode = run.status ?? 1;
