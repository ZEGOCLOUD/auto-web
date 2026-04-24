"use strict";

const { existsSync } = require("node:fs");
const { join } = require("node:path");
const dotenv = require("dotenv");
const { runToolsCLI, reportCLIError } = require("@midscene/shared/cli");
const { createReportCliCommands } = require("@midscene/core");
const { ZegoWebTools } = require("./tools");

const version = require("../package.json").version;

// Load .env from CWD
const envFile = join(process.cwd(), ".env");
if (existsSync(envFile)) {
  dotenv.config({ path: envFile });
}

const tools = new ZegoWebTools();

runToolsCLI(tools, "auto-web", {
  stripPrefix: "web_",
  argv: process.argv.slice(2),
  version,
  extraCommands: createReportCliCommands(),
})
  .then(() => process.exit(0))
  .catch((e) => {
    process.exit(reportCLIError(e));
  });
