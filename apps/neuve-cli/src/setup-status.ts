import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { Effect } from "effect";
import type { FileSystem } from "effect/FileSystem";
import type { SqlClient } from "effect/sql/SqlClient";
import { resolveStoreLocation, type StoreLocation } from "@neuve/records-core";
import { CliFailure } from "@neuve/runtime/failure";
import { repositorySetup } from "./installation.ts";
import { hostSetup, isolated } from "./isolate-lane.ts";
import { execute, withStore } from "./records-cli.ts";
import {
  gitAvailability,
  gitRefusal,
  gitUnavailable,
} from "./git-available.ts";

export { repositorySetup };

export const requireReviewGit = () => {
  const available = gitAvailability();
  if (!available.usable) throw gitUnavailable(gitRefusal(available).trimEnd());
};

export const setupRequired = (root: string) => {
  if (isolated) return new CliFailure("refused", "setup_required", hostSetup);
  return new CliFailure(
    "refused",
    "setup_required",
    `Neuve isn't set up in ${root}.`,
    [
      {
        argv: ["neuve", "setup", "--repo", root],
        when: "To set up the repository",
      },
    ],
  );
};

/** Returns the repository's top level or refuses before creating a store or job. */
export const requireRepositorySetup = async (repository: string) => {
  requireReviewGit();
  const child = Bun.spawn(
    ["git", "-C", repository, "rev-parse", "--show-toplevel"],
    { stdin: "ignore", stdout: "pipe", stderr: "ignore" },
  );
  const [stdout, code] = await Promise.all([
    new Response(child.stdout).text(),
    child.exited,
  ]);
  if (code !== 0) {
    // Throws the same "not inside a git repository" refusal review gives.
    await execute(resolveStoreLocation(repository));
    throw new CliFailure(
      "refused",
      "not_a_repository",
      "--repo must name a folder inside a Git working tree.",
    );
  }
  const root = await realpath(stdout.trim());
  if ((await repositorySetup(root)) !== undefined) return root;
  throw setupRequired(root);
};

/** Opens an existing store in the caller's mode. Only creation requires repository setup. */
export const withProjectStore = <A, E>(
  repository: string,
  mode: "read" | "write",
  program: (
    location: StoreLocation,
    repository: string,
  ) => Effect.Effect<A, E, SqlClient | FileSystem>,
) =>
  Effect.gen(function* () {
    const location = yield* resolveStoreLocation(repository);
    if (existsSync(location.database))
      return yield* withStore(
        repository,
        mode,
        program(location, repository),
        location,
      );
    const root = yield* Effect.tryPromise({
      try: () => requireRepositorySetup(repository),
      catch: (error) => error,
    });
    return yield* withStore(root, "create", program(location, root), location);
  });
