import { captureOutlineSource } from "../../../packages/harness/src/graph-outline.ts";
import { resolve } from "node:path";
import {
  CliFailure,
  parseCliArgs,
  unknownCommandRefusal,
  usageFailure,
} from "@neuve/runtime/failure";
import { Cause, Effect, Exit, Layer, Option } from "effect";
import { Blobs, Computations, resolveStoreLocation } from "@neuve/records-core";
import {
  Relations as HarnessRelations,
  Request as HarnessRequest,
} from "@neuve/harness";
import { describeFailure, execute, withStore, write } from "./records-cli.ts";
import { hasRangeSyntax } from "./boundary.ts";

export const RELATIONS_HELP = `Usage:
  neuve relations prepare <base>..<head> [--json] [--timeout <seconds>] [--repo <path>]
              Store the Graph relations of the range's two sides before a review: the head, then
              the merge base of base and head (the base a review of the range reads). A side
              another command is already reading is joined; a side stored is only read back.
              One line per side: the commit, read | already-stored | joined | failed <tag>, the
              wall time and the stored index's bytes; --json prints the same as one object.
              Waits for both sides, at most --timeout seconds when given (default: no bound).
              Ctrl-C stops waiting; a read no other caller waits on stops with it.
              Exit 0 when both sides are stored, 1 on failure (including no repository,
              an unresolved revision, or unavailable Graph), and 2 for misuse such as a malformed range.`;

type Side = HarnessRelations.PreparedSide;

const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** One side as a line: never the failure's text, only its tag. */
const sideLine = (side: Side) =>
  [
    side.side,
    side.commit,
    side.outcome === "failed" ? `failed ${side.tag ?? "failed"}` : side.outcome,
    seconds(side.wallMs),
    side.bytes === null ? "-" : `${side.bytes} bytes`,
  ].join("  ");

const sideJson = (side: Side) => ({
  commit: side.commit,
  outcome: side.outcome,
  tag: side.tag,
  wallMs: side.wallMs,
  bytes: side.bytes,
});

/** `neuve relations prepare <base>..<head>`: both sides of a range stored before a review. */
export const runRelationsCli = async (
  args: ReadonlyArray<string>,
): Promise<number> => {
  const [command, ...rest] = args;
  if (command !== "prepare") {
    if (command !== undefined && command !== "--help")
      throw unknownCommandRefusal(command, "neuve relations", ["prepare"]);
    await write(RELATIONS_HELP);
    return 0;
  }
  const { values, positionals } = parseCliArgs("neuve relations", {
    args: [...rest],
    strict: true,
    allowPositionals: true,
    options: {
      json: { type: "boolean", default: false },
      timeout: { type: "string" },
      repo: { type: "string" },
      help: { type: "boolean", default: false },
    },
  });
  if (values.help) {
    await write(RELATIONS_HELP);
    return 0;
  }
  const [rangeText, ...extra] = positionals;
  if (!hasRangeSyntax(rangeText) || extra.length > 0)
    throw usageFailure(
      "neuve relations prepare needs one range <base>..<head>. Run neuve relations --help.",
    );
  const timeoutMs =
    values.timeout === undefined ? undefined : Number(values.timeout) * 1000;
  if (
    timeoutMs !== undefined &&
    (!Number.isFinite(timeoutMs) || timeoutMs <= 0)
  )
    throw usageFailure("--timeout takes a positive number of seconds.");
  const repository = resolve(values.repo ?? process.cwd());
  // A folder outside Git is refused with the store's own sentence, before anything else.
  await execute(resolveStoreLocation(repository));
  const { base, head } = HarnessRequest.parseRange(rangeText);
  const range = await execute(
    HarnessRelations.resolveRelationsRange({ repository, base, head }),
  );
  const graphUnavailable = (message: string) =>
    new CliFailure("refused", "graph_unavailable", message, [
      {
        argv: ["neuve", "setup", "--repo", repository],
        when: "To configure the Graph engine",
      },
    ]);
  const source = captureOutlineSource();
  if (!("sha256" in source.key))
    throw graphUnavailable(`No Graph engine at ${source.executable}.`);

  const controller = new AbortController();
  let interrupted: string | undefined;
  const interrupt = (name: string) => {
    interrupted ??= name;
    controller.abort();
  };
  const onInterrupt = () => interrupt("SIGINT");
  const onTerminate = () => interrupt("SIGTERM");
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  let exit: Exit.Exit<HarnessRelations.PreparedRange, unknown>;
  try {
    exit = await Effect.runPromiseExit(
      withStore(repository, "create", (location) =>
        HarnessRelations.prepareRangeRelations({
          repository,
          graphDirectory: HarnessRelations.relationsGraphDirectory(location),
          range,
          source,
          ...(timeoutMs === undefined ? {} : { timeoutMs }),
          // Each side's line as it ends, so a stopped command still shows what it stored.
          ...(values.json
            ? {}
            : {
                onSide: (side: Side) =>
                  Effect.promise(() => write(sideLine(side))),
              }),
        }).pipe(
          Effect.provide(
            Computations.layer.pipe(Layer.provideMerge(Blobs.layer(location))),
          ),
        ),
      ),
      { signal: controller.signal },
    );
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
  }
  if (Exit.isFailure(exit)) {
    if (interrupted !== undefined && Cause.hasInterruptsOnly(exit.cause)) {
      throw new CliFailure(
        "interrupted",
        "interrupted",
        `interrupted by ${interrupted}`,
      );
    }
    const failure = Cause.findErrorOption(exit.cause);
    if (
      Option.isSome(failure) &&
      failure.value instanceof HarnessRelations.RelationsPrepareRefused
    )
      throw failure.value.reason === "no-engine"
        ? graphUnavailable(failure.value.message)
        : new Error(failure.value.message);
    throw new Error(
      Option.isSome(failure)
        ? describeFailure(failure.value)
        : Cause.pretty(exit.cause),
    );
  }
  const { sides } = exit.value;
  const stored =
    HarnessRelations.preparedStored(sides.head) &&
    HarnessRelations.preparedStored(sides.base);
  if (values.json)
    await write(
      JSON.stringify({
        range: exit.value.range,
        head: sideJson(sides.head),
        base: sideJson(sides.base),
        stored,
      }),
    );
  if (stored) return 0;
  if ([sides.head, sides.base].some((side) => side.tag === "graph-unavailable"))
    throw graphUnavailable("Graph does not support preparing relations.");
  throw new CliFailure(
    "failed",
    "relations_prepare_failed",
    "Could not prepare relations for every side of the range.",
  );
};
