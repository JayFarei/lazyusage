#!/usr/bin/env bun
/**
 * CLI entry point for lazyusage.
 * Port of src/cli.py
 */
import { Command } from "commander";
import pkg from "../package.json";
import { createDaemonCommand } from "./commands/daemon.js";
import { pickCommand } from "./commands/pick.js";
import { planCommand } from "./commands/plan.js";
import { usageCommand } from "./commands/usage.js";
import { usageCheckCommand } from "./commands/usage-check.js";

const program = new Command();

program
  .name("lazyusage")
  .description("Usage monitoring for Claude, Codex, Grok and Google Ultra (agy) CLIs")
  .version(pkg.version);

program.addCommand(usageCheckCommand);
program.addCommand(usageCommand);
program.addCommand(planCommand);
program.addCommand(pickCommand);
program.addCommand(createDaemonCommand());

const rawArgs = process.argv.slice(2);
const passThroughCommands = new Set(["usage", "usage-check", "plan", "pick", "daemon", "help"]);
const passThroughFlags = new Set(["-h", "--help", "-V", "--version"]);
const shouldInjectUsage =
  rawArgs.length === 0 || (!passThroughCommands.has(rawArgs[0] ?? "") && !passThroughFlags.has(rawArgs[0] ?? ""));

program.parse(shouldInjectUsage ? [process.argv[0], process.argv[1], "usage", ...rawArgs] : process.argv);
