import { sha256Hex } from "@neuve/records-core/canonical";
/** Preserve path-string identity without sending an unbounded path over the budget socket. */
export const repositoryOwner = (repository: string): string =>
  `repository:${sha256Hex(repository)}`;
