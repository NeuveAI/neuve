import { writeFileSync } from "node:fs";
import { join } from "node:path";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { Effect, Layer } from "effect";
import {
  Blobs,
  Computations,
  Cycles,
  Identity,
  JobQueue,
  Store,
  storeLocationIn,
} from "@neuve/records-core";
import {
  keepLocalScope,
  readLocalScope,
  statedScope,
} from "../../src/scope.ts";
import { repositoryGit } from "./review-repository.ts";

/** A branch with a reviewable range and its own Records store. The caller owns the directory. */
export const reviewCycle = (repository: string) => {
  const git = repositoryGit(repository);
  git("init", "-q", "-b", "feature");
  git("config", "user.email", "git@example.test");
  git("config", "user.name", "Git User");
  const commit = (text: string) => {
    writeFileSync(join(repository, "file.txt"), text);
    git("add", "file.txt");
    git("commit", "-qm", text);
    return git("rev-parse", "HEAD");
  };
  const base = commit("base");
  const head = commit("review head");
  const location = storeLocationIn(join(repository, ".git"));
  const layer = Layer.mergeAll(
    JobQueue.layer,
    Computations.layer.pipe(Layer.provideMerge(Blobs.layer(location))),
  ).pipe(
    Layer.provideMerge(Store.layer(location, { create: true })),
    Layer.provideMerge(BunFileSystem.layer),
  );
  const run = <A, E>(
    effect: Effect.Effect<A, E, Layer.Success<typeof layer>>,
  ) =>
    Effect.runPromise(
      Store.prepareForWrite.pipe(Effect.andThen(effect), Effect.provide(layer)),
    );
  const readFiles = (
    paths: readonly string[],
    {
      baseOid = base,
      branch = "feature",
      branchTipOid = git("rev-parse", "refs/heads/" + branch),
    } = {},
  ) =>
    Effect.gen(function* () {
      const plan = yield* readLocalScope(repository, baseOid, paths);
      return yield* Cycles.openOrJoinCycle(
        { baseOid, baseRef: baseOid, branch, branchTipOid },
        Identity.UNRESOLVED_ACTOR,
        (cycleId) => keepLocalScope({ location, cycleId }, plan, () => {}),
        statedScope(plan),
      );
    });
  return { repository, location, git, commit, base, head, run, readFiles };
};
