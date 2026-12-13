#!/usr/bin/env bun

import { homedir } from "node:os";
import { isolateLane } from "./isolate-lane.ts";
import { GraphEngineUnavailable } from "@neuve/graph-client";
import { publicCloseReason } from "../../../packages/harness/src/pi/capture/close-diagnostic.ts";
import { resolveCommit } from "../../../packages/harness/src/git.ts";
import { resolveStoreLocation } from "@neuve/records-core";
import { runAuthCli } from "./auth-cli.ts";
import {
  parseQueryInvocation,
  QUERY_DEFAULTS,
  assumedRepositoryLine,
} from "./boundary.ts";
import {
  collectPublicQueryResult,
  runQueryGraph,
  scopeReadUnavailable,
} from "./graph-query.ts";
import type { PublicQueryEvent } from "./domain.ts";
import { execute, runRecordsCli } from "./records-cli.ts";
import {
  asCliFailure,
  CliFailure,
  parserFailure,
  reportFailure,
  unknownCommandRefusal,
  usageFailure,
} from "@neuve/runtime/failure";
import { runRelationsCli } from "./relations-cli.ts";
import { runReviewCli, PublicReviewError } from "./review-cli.ts";
import { runMcp } from "./mcp.ts";
import { runProofCli } from "./proof-cli.ts";
import { runLoopCli } from "./loop-cli.ts";
import { runSemanticCli } from "./semantic-cli.ts";
import { runHybridCli } from "./hybrid-cli.ts";
import { runVentCli, runVentsCli } from "./vent-cli.ts";
import { runJobsCli, runWorkerCli } from "./worker-cli.ts";
import { runAgentsCli } from "./capture/agents-cli.ts";
import { runHook } from "./capture/hook-cli.ts";
import { runSetupHooks } from "./capture/setup-hooks.ts";

import { REVIEW_DESK_COMMAND } from "./review-desk-config.ts";
import { runSetup, runSetupUpgrade } from "./setup.ts";
import { type JsonValue, readSetting, writeSetting } from "./settings-file.ts";
import { runSkillsCli } from "./skills-cli.ts";
import { CLI_VERSION, RELEASE_BUILD } from "./cli-version.ts";

/**
 * The CLI's version (cli-version.ts: a release build's NEUVE_BUILD_VERSION, else the package's),
 * which the review desk built beside it and the Neuve skill record too.
 */
const VERSION = `neuve ${CLI_VERSION}`;

// Release help presents the review commands. The installer describes the optional workspace.
const WORKSPACE_HELP = RELEASE_BUILD
  ? ""
  : `
  workspace [--profile <pi-transition|local|profile.json>] [--repo <path>] [--port <n>] [--web-port <n>] [--loopback]
              Start Neuve with its configured team connections and a loopback coding web app.`;

const HELP = `Usage:
  neuve query --revision <commit> --question <text> \\
    [--repo <absolute-path, default repository of the current folder>] \\
    [--max-results <count, default ${QUERY_DEFAULTS["--max-results"]}>] [--max-context-bytes <bytes, default ${QUERY_DEFAULTS["--max-context-bytes"]}>] \\
    [--relationship-plan <json-array, default ${JSON.stringify(QUERY_DEFAULTS["--relationship-plan"])}>] \\
    [--scope <path>]... [--branch <name>] [--stream] [--refresh-cache | --prepared-only] [--profile full|syntax-only]

Commands:
  upgrade [--version vX.Y.Z]
              Upgrade to the latest release, or the --version tag, through its checksum-checked install script.
  setup [--repo <path>] [--route openai|anthropic|claude] [--agents claude-code,codex|none]
    [--ask-install-again] [--graph-binary <path>] [--cli-binary <path>] [--no-skills] [--json]
              Set Neuve up in a repository: record this neuve and its Graph engine, check that
              the engine can work there, and choose how reviews sign in (ChatGPT, an Anthropic
              API key, or a Claude subscription through Claude Code). Run it once before neuve
              review. It then looks for the agent programs here, says what it found, and offers
              the npm package of one it doesn't find (default no). At a terminal it then offers
              the Neuve skill once per repository; --no-skills skips the offer.
  setup upgrade
              Run the setup steps a newly installed version adds, and undo those it drops, on
              this machine and in each repository set up here. The install script runs it.
  setup hooks [--repo <path>] [--agents claude-code,codex|none] [--dry-run]
              Capture commits and agent sessions in this repository. Run
              neuve setup hooks --help for the files it changes.
  settings <key> [<value>]
              Read or set one key in your Neuve settings.
  skills list|install|uninstall [--agents claude-code,codex] [--scope user|repo] [--dry-run]
              Install the Neuve skill, which teaches Claude Code and Codex to use Neuve. Run
              neuve skills --help for the folders it writes.
  agents [current] [--json] [--repo <path>]
              List agent and human actors with aliases, models, turns and commits.
  records history|get|rebuild|fsck|stats|migrate|ingest|prune|feedback [--repo <path>]
              Read and maintain the Records store in <git common directory>/neuve/.
              Run neuve records --help for each command's options.
  worker run|start|status|stop|sweep|install-agent|uninstall-agent [--repo <path>]
              Run or inspect the repository's single background worker.
  jobs [list|inspect|drop|enqueue] [--json] [--repo <path>]
              List, inspect, drop or enqueue background jobs.
  run --pool <lane|agent> [--json] -- <command> [args...]
              Run a command after the runtime engine grants it a place in the pool.
  auth list|status|add|login|logout|remove|lease [<account>]
              Sign in and manage the accounts reviews run on: ChatGPT (openai), your Claude
              subscription (claude) and accounts added with auth add. Run neuve auth --help for
              the options.
  doctor [--repo <path>] [--json]
              Check this machine and repository for what a review needs, and say how to fix
              what is missing. It only reads.${WORKSPACE_HELP}
  review <base>..<head> [--route <name>] [--detach] [--repo <path>]
              Request a review of a commit range and follow its run in the background worker.
              Run neuve setup in the repository first.
  review ${REVIEW_DESK_COMMAND} [--repo <path>] [--port <n>]
              Open the batch overview and the review desk for the repository.
  review show [<base>..<head> | --run <id>] [--json] [--repo <path>]
              Print a run's receipt. Run neuve review --help for the options.
  review export-dump --run <id> --root <dir> [--redaction restricted|portable] [--repo <path>]
              File a run's latest session-dump snapshot for a dataset and print it as JSON.
  relations prepare <base>..<head> [--json] [--timeout <seconds>] [--repo <path>]
              Store the Graph relations of a range's head and merge base before its review.
              Run neuve relations --help for the output and exit codes.
  vent <text> [--reconciliation-id <id>] [--session <harness>:<session id>] [--repo <path>]
              Optional: say what is making this agent session difficult. One per session, or
              per review cycle with --reconciliation-id.
  vents [--since 7d] [--agent <alias>] [--run <id>] [--json] [--repo <path>]
              List agents' vents.
  proof record|list|reader|stats <base>..<head> [--repo <path>]
              Record observed proof for a range (test runs, type checks, logs, telemetry,
              screenshots, video) and list it with each record's currency. Run neuve proof
              --help for the options.
  loop justify|reply|settle|decide|show|export <base>..<head> [--repo <path>]
              Record a disagreement between an implementer and the inner-loop reviewer, its
              turns and how it ended, and read them. Run neuve loop --help for the options.
  mcp [--repo <path>]
              Serve the vent, record_proof, loop and query tools over MCP on stdio, for the agent session
              that starts it.
  semantic --input <json> --python <absolute-path> --snapshot <absolute-path>
    --worker <absolute-path> --variant BASE|TUNED [--artifact-reference <ref>]
              Encode supplied text and optionally score a supplied pool locally.
              Input is version 1 with inputs [{id,role,text,title?}] and optional
              pool {queryId,candidateIds,limit}. Source qualification is not established.
              TUNED refuses until its artifact is qualified; it never falls back to BASE.
  hybrid prepare --range <base>..<head> | --rev <revision> [--repo <path>]
              Prepare what neuve review --hybrid-search reads for a range, or encode a tree's
              chunks. Heavy, on this machine. Run neuve hybrid --help for more.
  query       Return revision-bound retrieval and requested relationships.

Options:
  Relationship plan entries may opt into summary "frontier".
  --branch <name>  Use this local branch for the review cycle, defaulting to the checked-out branch.
  --scope <path>   Name a local scope file. Repeat for more files. Relative paths start at --repo.
  --max-context-bytes <bytes>  Set the code context allowance. Scope text gets a separate allowance of the same size.
  --stream    Write ordered query events as NDJSON.
  --refresh-cache  Rebuild the committed snapshot before retrieval.
  --prepared-only Query the exact prepared revision without indexing or structural rebuilding.
                  Requires exact-commit prepared-read support; no source worktree or fallback.
  --profile   Full by default. Syntax-only requires prepared-only and declares only syntax relations.
  --version   Print the binary version.
  --help      Print this help text.`;

const runQuery = async (args: readonly string[]): Promise<number> => {
  const invocation = parseQueryInvocation(args);
  const assumedRepository = invocation.assumedOptions?.["--repo"];
  const events: PublicQueryEvent[] = [];
  const controller = new AbortController();
  let interrupted: string | undefined;
  const interrupt = (name: string): void => {
    interrupted ??= name;
    controller.abort();
  };
  const onInterrupt = (): void => interrupt("SIGINT");
  const onTerminate = (): void => interrupt("SIGTERM");
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  try {
    const assumptions =
      invocation.assumedOptions === undefined
        ? {}
        : { assumed_options: invocation.assumedOptions };
    if (assumedRepository === undefined)
      await execute(resolveStoreLocation(invocation.request.repository));
    await execute(
      resolveCommit(invocation.request.repository, invocation.request.revision),
    );
    await runQueryGraph(invocation.request, {
      ...(isolateLane && {
        checkedScope: true,
        scopeNames: isolateLane.scope,
        trustWorkingTree: false,
      }),
      signal: controller.signal,
      emit: async (event) => {
        if (invocation.output === "ndjson") {
          const answer =
            event.kind === "retrieval" ? { ...event, ...assumptions } : event;
          await Bun.write(Bun.stdout, `${JSON.stringify(answer)}\n`);
        } else {
          events.push(event);
        }
      },
    });
    if (invocation.output === "json") {
      await Bun.write(
        Bun.stdout,
        `${JSON.stringify({ ...collectPublicQueryResult(events), ...assumptions }, null, 2)}\n`,
      );
    }
    return 0;
  } catch (error) {
    if (
      error instanceof DOMException &&
      error.name === "AbortError" &&
      interrupted !== undefined
    ) {
      throw new CliFailure(
        "interrupted",
        "interrupted",
        `interrupted by ${interrupted}`,
      );
    }
    const queryError =
      error instanceof GraphEngineUnavailable
        ? new CliFailure(
            "failed",
            "graph_engine_unavailable",
            scopeReadUnavailable(error),
          )
        : error;
    if (assumedRepository === undefined) throw queryError;
    const failure = asCliFailure(queryError);
    throw new CliFailure(
      failure.kind,
      failure.reason,
      `${failure.message}\n${assumedRepositoryLine(assumedRepository)}`,
      failure.next,
    );
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
  }
};

const runSettings = async (args: readonly string[]): Promise<number> => {
  const [key, raw] = args;
  const usage = "Usage: neuve settings <key> [<value>]";
  if (key === "--help" && args.length === 1) {
    await Bun.write(
      Bun.stdout,
      `${usage}\n  Use a dotted key such as review.effort. Values take JSON or plain text.\n`,
    );
    return 0;
  }
  if (key === undefined || key.startsWith("-") || args.length > 2)
    throw usageFailure(usage);
  const home = homedir();
  if (raw !== undefined) {
    let value: JsonValue = raw;
    try {
      value = JSON.parse(raw);
    } catch {}
    await writeSetting(key, value, home);
    return 0;
  }
  const value = await readSetting(key, home);
  if (value === undefined) return 1;
  await Bun.write(
    Bun.stdout,
    `${typeof value === "string" ? value : JSON.stringify(value)}\n`,
  );
  return 0;
};

const main = async (args: readonly string[]): Promise<number> => {
  const command = args[0];
  if (command === "engine")
    return (await import("./engine-cli.ts")).runEngineCli();
  if (command === "run")
    return (await import("./run-cli.ts")).runPoolCli(args.slice(1));
  if (
    !RELEASE_BUILD &&
    command !== "workspace" &&
    process.env.NEUVE_WORKSPACE_PROJECT
  )
    (await import("./workspace-runtime.ts")).useWorkspaceProject();
  if (
    command === "--help" ||
    command === "help" ||
    command === undefined ||
    (args.length === 2 &&
      args[1] === "--help" &&
      (command === "query" || command === "semantic" || command === "version"))
  ) {
    await Bun.write(Bun.stdout, `${HELP}\n`);
    return 0;
  }
  if (command === "--version" || command === "version") {
    await Bun.write(Bun.stdout, `${VERSION}\n`);
    return 0;
  }
  if (command === "hook" && args[1] === "--help") {
    await Bun.write(
      Bun.stdout,
      "Usage: neuve hook <harness> <event> [git arguments]\n  Receives events from the hooks installed by neuve setup hooks.\n",
    );
    return 0;
  }
  if (command === "hook") return runHook(args.slice(1));
  if (command === "upgrade")
    return (await import("./upgrade-cli.ts")).runUpgradeCli(args.slice(1));
  if (command === "setup" && args[1] === "hooks")
    return runSetupHooks(args.slice(2));
  if (command === "setup" && args[1] === "upgrade")
    return runSetupUpgrade(args.slice(2));
  if (command === "skills") return runSkillsCli(args.slice(1));
  if (command === "agents") return runAgentsCli(args.slice(1));
  if (command === "setup") return runSetup(args.slice(1));
  if (command === "settings") return runSettings(args.slice(1));
  if (command === "records") return runRecordsCli(args.slice(1));
  if (command === "worker") return runWorkerCli(args.slice(1));
  if (command === "jobs") return runJobsCli(args.slice(1));
  if (command === "auth") return runAuthCli(args.slice(1));
  if (command === "doctor") {
    const { runDoctor } = await import("./doctor.ts");
    return runDoctor(args.slice(1), CLI_VERSION);
  }
  if (command === "workspace") {
    if (args[1] === "worker")
      return (await import("./workspace-worker.ts")).runWorkspaceWorker();
    if (args[1] === "review-web")
      return (await import("./review-desk-server.ts")).runWorkspaceReviewWeb();
    if (args[1] === "door")
      return (await import("./workspace-door.ts")).runWorkspaceDoor(
        args.slice(2),
      );
    const { runWorkspaceCli } = await import("./workspace-cli.ts");
    return runWorkspaceCli(args.slice(1));
  }
  if (command === "ace" && RELEASE_BUILD) {
    await (await import("./installed-ace.ts")).requireInstalledAce();
    process.argv.splice(2, 1);
    await import("./ace-cli.ts");
    return Number(process.exitCode ?? 0);
  }
  if (command === "review" && args[1] === REVIEW_DESK_COMMAND) {
    const { runReviewDesk } = await import("./review-desk.ts");
    return runReviewDesk(args.slice(2), CLI_VERSION);
  }
  if (command === "review") return runReviewCli(args.slice(1));
  if (command === "relations") return runRelationsCli(args.slice(1));
  if (command === "vent") return runVentCli(args.slice(1));
  if (command === "vents") return runVentsCli(args.slice(1));
  if (command === "proof") return runProofCli(args.slice(1));
  if (command === "loop") return runLoopCli(args.slice(1));
  if (command === "mcp") return runMcp(args.slice(1));
  if (command === "semantic") return runSemanticCli(args.slice(1));
  if (command === "hybrid") return runHybridCli(args.slice(1));
  if (command !== "query") {
    const commands = Array.from(
      HELP.matchAll(/^  ([a-z]+)(?: |$)/gm),
      (match) => match[1]!,
    );
    throw unknownCommandRefusal(
      command,
      "neuve",
      [...commands, "help", "hook", "version"],
      ["--help", "--version"],
    );
  }
  return runQuery(args.slice(1));
};

try {
  process.exitCode = await main(Bun.argv.slice(2));
} catch (error) {
  const [, , ...args] = Bun.argv;
  const [command, subcommand] = args;
  const capture =
    command === "review" &&
    [
      "audit",
      "capture-status",
      "capture-ceiling",
      "dead-letter",
      "export-dump",
    ].includes(subcommand ?? "");
  const help =
    (command === "setup" && subcommand === "hooks") ||
    (command === "review" && subcommand === REVIEW_DESK_COMMAND)
      ? `neuve ${command} ${subcommand}`
      : command === undefined
        ? "neuve"
        : `neuve ${command}`;
  const failure =
    parserFailure(error, help) ??
    (capture && !(error instanceof CliFailure)
      ? asCliFailure(
          error instanceof PublicReviewError ? error : publicCloseReason(error),
        )
      : asCliFailure(error));
  process.exitCode = reportFailure(
    failure,
    command === "settings" ? [] : args,
    "neuve: ",
  );
}
