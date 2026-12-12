import { realpath } from "node:fs/promises";
import { resolveStoreLocation } from "@neuve/records-core";
import { CliFailure } from "@neuve/runtime/failure";
import { readInstallation } from "./installation.ts";
import { hostSetup, isolated } from "./isolate-lane.ts";
import { execute } from "./records-cli.ts";
import {
  gitAvailability,
  gitRefusal,
  gitUnavailable,
} from "./git-available.ts";

/**
 * Whether `neuve setup` ran in this repository, as doctor and the review commands decide it. State
 * that can't be read safely (a link, a relocated repository) counts as not set up: setup itself
 * then says what is wrong.
 */
export const repositorySetup = async (repository: string) =>
  readInstallation(repository).catch(() => undefined);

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
