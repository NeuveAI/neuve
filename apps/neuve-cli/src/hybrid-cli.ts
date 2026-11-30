import { parseCliArgs, usageFailure } from "@neuve/runtime/failure";
import { getPriority, setPriority } from "node:os";
import { resolve } from "node:path";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Effect, Layer } from "effect";
import { Blobs, Computations } from "@neuve/records-core";
import {
  CommitHybrid as HarnessCommitHybrid,
  Git as HarnessGit,
  HybridModels as HarnessHybridModels,
  Request as HarnessRequest,
} from "@neuve/harness";
import { execute, withStore, write } from "./records-cli.ts";
import { requireRepositorySetup } from "./setup-status.ts";

const HELP = `Usage:
  neuve hybrid prepare --range <base>..<head> [--repo <path>]
              Prepare what neuve review <base>..<head> --hybrid-search reads: encode the chunks of
              the merge base's tree that have no stored vector, then search for every hunk of the
              range and store the results. Hunks already searched are reused, so a stopped run
              resumes. Needed for a range whose commits were not prepared after each commit.
  neuve hybrid prepare --rev <revision> [--repo <path>]
              The first pass only: encode, on this machine, every chunk of the revision's tree that
              has no stored vector, so commit-time hybrid search can start from it.

Both run at nice 10, keep what they finish in the repository's Records store, and are heavy (minutes
to hours). They need search.hybrid in your Neuve settings. Their spans and metrics go to
<store>/hybrid-logs/.`;

/** `neuve hybrid prepare`: a tree's chunk vectors, and with `--range` its hunks' searches. */
export const runHybridCli = async (
  args: ReadonlyArray<string>,
): Promise<number> => {
  const [command, ...rest] = args;
  if (command !== "prepare") {
    await write(HELP);
    return command === undefined || command === "--help" ? 0 : 2;
  }
  const { values } = parseCliArgs("neuve hybrid", {
    args: [...rest],
    strict: true,
    options: {
      rev: { type: "string" },
      range: { type: "string" },
      repo: { type: "string" },
    },
  });
  if ((values.rev === undefined) === (values.range === undefined))
    throw usageFailure(
      "neuve hybrid prepare needs --range <base>..<head> or --rev <revision>",
    );
  const repository = resolve(values.repo ?? process.cwd());
  // A range is prepared for a review of it, which needs setup and may be the store's first use.
  if (
    values.range !== undefined &&
    (await requireRepositorySetup(repository)) === undefined
  )
    return 1;
  try {
    setPriority(10);
  } catch {
    // A sandbox may refuse; the model processes lower their own priority.
  }
  const report = await execute(
    withStore(
      repository,
      values.range === undefined ? "write" : "create",
      (location) =>
        Effect.gen(function* () {
          const setup = yield* HarnessCommitHybrid.hybridSetup(
            location.directory,
          );
          if (setup.kind !== "ready")
            return yield* Effect.fail(
              new Error(`hybrid search is not set up here: ${setup.reason}`),
            );
          let range: { baseOid: string; headOid: string } | undefined;
          if (values.range !== undefined) {
            const { base, head } = HarnessRequest.parseRange(values.range);
            range = {
              baseOid: yield* HarnessGit.resolveCommit(repository, base),
              headOid: yield* HarnessGit.resolveCommit(repository, head),
            };
          }
          const revision =
            range === undefined
              ? values.rev!
              : yield* HarnessGit.git(repository, [
                  "merge-base",
                  range.baseOid,
                  range.headOid,
                ]).pipe(Effect.map((oid) => oid.trim()));
          const log = HarnessCommitHybrid.openHybridLog(
            location.directory,
            `prepare-${new Date().toISOString().replaceAll(":", "-")}`,
          );
          const workers = yield* HarnessHybridModels.hybridWorkers({
            runtime: setup.runtime,
            e0: setup.e0,
          });
          const started = Date.now();
          const result = yield* HarnessCommitHybrid.withHybridLog(
            log,
            HarnessCommitHybrid.prepareTreeVectors(
              repository,
              revision,
              workers.encoder,
              (done, total) =>
                Effect.promise(() =>
                  write(
                    `encoded ${done} of ${total} missing chunk(s) (${Math.round((Date.now() - started) / 1000)} s)`,
                  ),
                ),
            ),
          );
          log.write({ type: "hybrid.first-pass", ...result });
          let searched;
          if (range !== undefined && result.after.missing === 0) {
            searched = yield* HarnessCommitHybrid.withHybridLog(
              log,
              HarnessCommitHybrid.prepareRange(
                {
                  repository,
                  config: setup.config,
                  e0: setup.e0,
                  graph: setup.graph,
                  workers,
                  models: setup.runtime.models,
                  limits: setup.runtime.limits,
                  storeDirectory: location.directory,
                },
                range,
              ),
            );
            log.write({ type: "hybrid.report", ...searched });
          }
          return { result, searched, log: log.path, nice: getPriority() };
        }).pipe(
          Effect.ensuring(HarnessHybridModels.closeHybridWorkers),
          Effect.provide(
            Computations.layer.pipe(Layer.provideMerge(Blobs.layer(location))),
          ),
        ),
    ).pipe(Effect.provide(BunFileSystem.layer)),
  );
  const { result, searched } = report;
  await write(
    `Tree ${result.tree.slice(0, 12)}: ${result.chunks} chunks; ${result.encoded} encoded now, ${result.refused} refused (over the model's 8,192 tokens), ${result.unreadable} unreadable; ${result.after.withVectors} with vectors, ${result.after.missing} still missing. Log: ${report.log} (nice ${report.nice}).`,
  );
  if (searched === undefined) {
    if (values.range !== undefined)
      await write(
        `Range ${values.range}: no hunk was searched, because ${result.after.missing} chunk(s) of the merge base's tree still have no vector. Run the command again.`,
      );
    return result.after.missing === 0 ? 0 : 1;
  }
  const { leads } = searched;
  await write(
    `Range ${values.range}: ${leads.computed} hunk(s) searched now, ${leads.reused} already prepared, ${leads.failed} failed, ${leads.deferred} not searched${searched.reason === undefined ? "" : ` (${searched.status}: ${searched.reason})`}.`,
  );
  return searched.status === "prepared" && leads.failed + leads.deferred === 0
    ? 0
    : 1;
};
