#!/usr/bin/env bun
import { configureRuntime } from "@ace/host/runtime-hooks";
import { parseHostArgs } from "@ace/host/cli-args";
import { asCliFailure, reportFailure } from "@neuve/runtime/failure";
import { runAceReviewCommand } from "./ace-review-command.ts";
import {
  configureWorkspaceCli,
  useWorkspaceProject,
} from "./workspace-runtime.ts";

const args = process.argv.slice(2);
try {
  if (args[0] !== "review") {
    const { positionals, values } = parseHostArgs(args, "ace", ["review"]);
    const [command] = positionals;
    if (command && command !== "help" && !values.help && !values.version)
      await configureWorkspaceCli(args, command);
  }
  useWorkspaceProject();
  configureRuntime({ command: runAceReviewCommand });
  if (args.some((arg) => arg === "--help" || arg === "-h"))
    console.log(
      "  ace review <base>..<head> [--repo <path>]   request a Neuve review in Records",
    );
  await import("@ace/host/cli");
} catch (error) {
  process.exitCode = reportFailure(asCliFailure(error), args);
}
