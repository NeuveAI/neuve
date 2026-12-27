import { basename, isAbsolute, relative, sep } from "node:path";
import { setPriority, tmpdir } from "node:os";
import { Array as Arr, Clock, Data, Effect, Option } from "effect";
import { FileSystem } from "effect/FileSystem";
import { SqlClient } from "effect/sql/SqlClient";
import {
  PROOF_ARTEFACT_MAX_BYTES,
  PROOF_MEDIA_TYPES,
  ProofPayload,
  mediaTypeFits,
  type BlobRetention,
  type CycleCondition,
  type ProofInput,
  type ProofKind,
  type ProofWorktree,
  type Range,
} from "@neuve/records-schema";
import { BlobStore, type PromoteResult } from "./blobs.ts";
import { resolveCaller, type CallerResolution } from "./caller.ts";
import { callerTurn, type LinkedCaller } from "./caller-turn.ts";
import { canonicalJson, sha256Hex } from "./canonical.ts";
import { decodeEnvelope } from "./codec.ts";
import * as Conditions from "./conditions.ts";
import { CorruptRecord } from "./errors.ts";
import {
  ACE_CHANNEL_HARNESS,
  type agentRegistration,
  baseAlias,
} from "./identity.ts";
import { mintUlid } from "./ids.ts";
import type { StoreLocation } from "./location.ts";
import * as Log from "./log.ts";
import { assertCompatible } from "./store.ts";

/**
 * Proof records. An agent records what it observed (a test
 * run, a type check, a log, telemetry, a screenshot or a video its tools saved) against the range it
 * works on; Records keeps every record as a `proof.recorded@1` event with its artefact as a blob.
 * Recording happens outside the harness: the harness only reads the records and their artefacts,
 * so its tracked-work rule is unchanged. Whether a record is current for a unit is decided
 * when it is read, from git objects: stale proof is disclosed, never treated as forged.
 */

/** A proof was not recorded: the reason is a sentence for the agent or person who asked. */
export class ProofRefused extends Data.TaggedError("ProofRefused")<{
  readonly message: string;
}> {}

/** A git read failed for a reason other than the answer being no. */
export class ProofGitFailed extends Data.TaggedError("ProofGitFailed")<{
  readonly args: ReadonlyArray<string>;
  readonly exitCode: number;
  readonly message: string;
}> {}

/** Longest range a listing walks, in commits; bounds the git output and the lookup it feeds. */
export const RANGE_COMMITS_MAX = 10_000;

/** Most records one listing returns; the harness's pager pages through them. */
export const LIST_MAX = 1_000;

/**
 * Runs git against object IDs only, never the working tree, at nice 10. Returns the exit
 * code with the output, so callers read "no" answers (`merge-base --is-ancestor`) as data.
 */
export const git = (repository: string, args: ReadonlyArray<string>) =>
  Effect.tryPromise({
    try: async (signal) => {
      const child = Bun.spawn(["git", "-C", repository, ...args], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        signal,
      });
      try {
        setPriority(child.pid, 10);
      } catch {
        // A sandbox may refuse to change priority; the read still runs.
      }
      const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      return { stdout, stderr, exitCode };
    },
    catch: (cause) =>
      new ProofGitFailed({ args, exitCode: -1, message: String(cause) }),
  });

const gitOk = (repository: string, args: ReadonlyArray<string>) =>
  Effect.flatMap(git(repository, args), (result) =>
    result.exitCode === 0
      ? Effect.succeed(result.stdout)
      : Effect.fail(
          new ProofGitFailed({
            args,
            exitCode: result.exitCode,
            message: result.stderr.trim().slice(0, 500),
          }),
        ),
  );

/** The commit a revision names, or none when git knows no such commit. */
const commitOf = (repository: string, revision: string) =>
  Effect.map(
    git(repository, [
      "rev-parse",
      "--verify",
      "--quiet",
      "--end-of-options",
      `${revision}^{commit}`,
    ]),
    (result) =>
      result.exitCode === 0
        ? Option.some(result.stdout.trim())
        : Option.none<string>(),
  );

/** Whether `ancestor` is `descendant` or in its history. */
const isAncestor = (repository: string, ancestor: string, descendant: string) =>
  Effect.flatMap(
    git(repository, ["merge-base", "--is-ancestor", ancestor, descendant]),
    (result) =>
      result.exitCode === 0
        ? Effect.succeed(true)
        : result.exitCode === 1
          ? Effect.succeed(false)
          : Effect.fail(
              new ProofGitFailed({
                args: ["merge-base", "--is-ancestor"],
                exitCode: result.exitCode,
                message: result.stderr.trim().slice(0, 500),
              }),
            ),
  );

/** `<base>..<head>` resolved to commits; `baseRef` keeps the base as it was named. */
export const resolveRange = (repository: string, text: string) =>
  Effect.gen(function* () {
    const at = text.indexOf("..");
    const base = at > 0 ? text.slice(0, at) : "";
    const head = at > 0 ? text.slice(at + 2) : "";
    if (base === "" || head === "" || head.startsWith("."))
      return yield* new ProofRefused({
        message: "Proof range takes <base>..<head>.",
      });
    const baseOid = yield* commitOf(repository, base);
    const headOid = yield* commitOf(repository, head);
    if (Option.isNone(baseOid) || Option.isNone(headOid))
      return yield* new ProofRefused({
        message: (
          [
            ["base", baseOid],
            ["head", headOid],
          ] as const
        )
          .filter(([, oid]) => Option.isNone(oid))
          .map(
            ([end]) => `The range's ${end} names no commit in this repository.`,
          )
          .join("\n"),
      });
    return {
      baseRef: base,
      baseOid: baseOid.value,
      headOid: headOid.value,
    } satisfies Range;
  });

/**
 * Whether a record counts for a unit. `current`: it observed a commit in the
 * head's history after which none of the unit's owned files changed up to the head. Anything else is
 * `stale`, which counts at most toward shallow coverage and is disclosed as stale, never as forged:
 * `changed-after` names the owned files that changed since (at most 20, with the count);
 * `not-in-history` is a commit the head does not descend from, such as one amended or rebased away;
 * `unknown-revision` is a commit this repository does not have.
 */
export type Currency =
  | { readonly status: "current" }
  | {
      readonly status: "stale";
      readonly reason: "changed-after";
      readonly changed: ReadonlyArray<string>;
      readonly changedCount: number;
    }
  | {
      readonly status: "stale";
      readonly reason: "not-in-history" | "unknown-revision";
    };

const CHANGED_SHOWN = 20;

/**
 * What git answered for a commit against a head, kept for the process: commits are immutable, so
 * the files changed between two known commits, and whether one is in the other's history, never
 * change. Keyed by the repository and both full OIDs only; an unknown commit is not kept, since a
 * fetch can bring it in. Bounded, oldest first out: every packet read and every run's check of the
 * same head asks git once per commit (checks run on every review; the desk reads on every load).
 */
const KNOWN_MAX = 256;
const KNOWN_PATHS_MAX = 20_000;
const knownAnswers = new Map<string, ReadonlySet<string> | Currency>();
const FULL_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const knownKey = (
  options: { readonly repository: string; readonly headOid: string },
  revision: string,
) =>
  FULL_OID.test(revision) && FULL_OID.test(options.headOid)
    ? `${options.repository}\u0000${options.headOid}\u0000${revision}`
    : undefined;
const known = (
  options: { readonly repository: string; readonly headOid: string },
  revision: string,
) => {
  const key = knownKey(options, revision);
  return key === undefined ? undefined : knownAnswers.get(key);
};
const remember = (
  options: { readonly repository: string; readonly headOid: string },
  revision: string,
  answer: ReadonlySet<string> | Currency,
) => {
  const key = knownKey(options, revision);
  if (
    key === undefined ||
    // A diff past this many paths is not kept: the memo stays small in a long-lived process.
    (answer instanceof Set && answer.size > KNOWN_PATHS_MAX) ||
    (!(answer instanceof Set) &&
      (answer as Currency).status === "stale" &&
      (answer as { reason?: string }).reason === "unknown-revision")
  )
    return;
  knownAnswers.delete(key);
  knownAnswers.set(key, answer);
  if (knownAnswers.size > KNOWN_MAX)
    knownAnswers.delete(knownAnswers.keys().next().value!);
};

/**
 * The currency check for one unit, as a function the harness calls per unit. `ownedPaths` are the
 * paths the unit owns on either side. It reads commit and tree objects only: the files changed
 * between the revision and the head, from `git diff --name-only` between the two OIDs, intersected
 * with the owned paths. Renames count as a change to both paths. A checker caches the diff per
 * revision, so one unit's records cost one diff per distinct revision.
 */
export const currencyChecker = (options: {
  readonly repository: string;
  readonly headOid: string;
}) => {
  const changedSince = new Map<string, ReadonlySet<string> | Currency>();
  const changedFrom = (revision: string) =>
    Effect.gen(function* () {
      const cached = changedSince.get(revision) ?? known(options, revision);
      if (cached !== undefined) return cached;
      let result: ReadonlySet<string> | Currency;
      if (Option.isNone(yield* commitOf(options.repository, revision)))
        result = { status: "stale", reason: "unknown-revision" };
      else if (
        !(yield* isAncestor(options.repository, revision, options.headOid))
      )
        result = { status: "stale", reason: "not-in-history" };
      else {
        const out = yield* gitOk(options.repository, [
          "diff",
          "--name-only",
          "-z",
          "--no-renames",
          "--no-ext-diff",
          revision,
          options.headOid,
        ]);
        result = new Set(out.split("\0").filter((path) => path !== ""));
      }
      changedSince.set(revision, result);
      remember(options, revision, result);
      return result;
    });
  return (
    revision: string,
    ownedPaths: ReadonlyArray<string>,
  ): Effect.Effect<Currency, ProofGitFailed | ProofRefused> =>
    Effect.gen(function* () {
      if (ownedPaths.length === 0)
        return yield* new ProofRefused({
          message: "A unit owns at least one path; none was given.",
        });
      const changed = yield* changedFrom(revision);
      if (!(changed instanceof Set)) return changed as Currency;
      const hit = [...new Set(ownedPaths)].filter((path) => changed.has(path));
      if (hit.length === 0) return { status: "current" } satisfies Currency;
      hit.sort();
      return {
        status: "stale",
        reason: "changed-after",
        changed: hit.slice(0, CHANGED_SHOWN),
        changedCount: hit.length,
      } satisfies Currency;
    });
};

/**
 * The paths a range changes, from the diff between its two OIDs: the owned paths of the whole range
 * taken as one unit, for counts made before units exist.
 */
export const changedPaths = (repository: string, range: Range) =>
  Effect.map(
    gitOk(repository, [
      "diff",
      "--name-only",
      "-z",
      "--no-renames",
      "--no-ext-diff",
      range.baseOid,
      range.headOid,
    ]),
    (out): ReadonlyArray<string> =>
      out.split("\0").filter((path) => path !== ""),
  );

/** One currency check, for a single record and unit. */
export const currency = (options: {
  readonly repository: string;
  readonly headOid: string;
  readonly revision: string;
  readonly ownedPaths: ReadonlyArray<string>;
}) => currencyChecker(options)(options.revision, options.ownedPaths);

/** A currency as a few words, for listings and the harness's readers. */
export const describeCurrency = (currency: Currency) => {
  if (currency.status === "current") return "current";
  switch (currency.reason) {
    case "changed-after":
      return `stale: ${currency.changedCount} owned file(s) changed after it (${currency.changed.join(", ")}${currency.changedCount > currency.changed.length ? ", ..." : ""})`;
    case "not-in-history":
      return "stale: its commit is not in the head's history";
    case "unknown-revision":
      return "stale: its commit is not in this repository";
  }
};

/**
 * A currency back from `describeCurrency`'s words, as stored outputs keep it (the units stage's proof
 * index): the status and reason, without the changed files' names. Words it does not know, or none,
 * are an unchecked currency.
 */
export const currencyFromDescription = (
  text: string | undefined,
): Currency | { readonly status: "unchecked" } => {
  if (text === "current") return { status: "current" };
  if (text === "stale: its commit is not in the head's history")
    return { status: "stale", reason: "not-in-history" };
  if (text === "stale: its commit is not in this repository")
    return { status: "stale", reason: "unknown-revision" };
  const changed = /^stale: (\d+) owned file\(s\) changed after it/.exec(
    text ?? "",
  );
  if (changed !== null)
    return {
      status: "stale",
      reason: "changed-after",
      changed: [],
      changedCount: Number(changed[1]),
    };
  return { status: "unchecked" };
};

const EXTENSION_TYPES: Readonly<Record<string, string>> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  webm: "video/webm",
  mp4: "video/mp4",
  json: "application/json",
  ndjson: "application/x-ndjson",
  jsonl: "application/x-ndjson",
  txt: "text/plain; charset=utf-8",
  log: "text/plain; charset=utf-8",
  out: "text/plain; charset=utf-8",
};

const TEXT_TYPE = "text/plain; charset=utf-8";

const mediaTypeOf = (input: ProofInput) => {
  if (input.mediaType !== undefined) return input.mediaType;
  if (input.text !== undefined) return TEXT_TYPE;
  const extension = /\.([A-Za-z0-9]+)$/.exec(input.file ?? "")?.[1];
  return extension === undefined
    ? undefined
    : EXTENSION_TYPES[extension.toLowerCase()];
};

export interface RecordRequest {
  readonly repository: string;
  /**
   * Masks credential shapes and clear identifiers in what the record stores as text: the claim, the
   * requirement and a `text` artefact. Callers pass the harness's `maskText`, the one
   * set of patterns, which Records cannot import.
   */
  readonly mask: (text: string) => string;
  /** The recorder: the agent session (or subagent) that observed the proof, and its session. */
  readonly actorId: string;
  readonly sessionId: string;
  readonly turnKey?: string | undefined;
  readonly cycleId?: string | undefined;
  readonly input: ProofInput;
  readonly lane?: { branch: string; worktree: ProofWorktree } | undefined;
}

export type RecordResult = {
  /** `existing`: this recorder already recorded the same proof; nothing new was written. */
  readonly status: "recorded" | "existing";
  readonly id: string;
  readonly seq: number;
  readonly range: Range;
  readonly revision: string;
  readonly kind: ProofKind;
  readonly worktree: ProofWorktree;
  readonly artefact: {
    readonly hash: string;
    readonly mediaType: string;
    readonly bytes: number;
    readonly retention: BlobRetention;
  };
};

const refuse = (message: string) => new ProofRefused({ message });

/** Whether `path` is strictly inside `root`; both are real paths. */
const inside = (root: string, path: string) => {
  const rel = relative(root, path);
  return (
    rel !== "" &&
    rel !== ".." &&
    !rel.startsWith(`..${sep}`) &&
    !isAbsolute(rel)
  );
};

/** The system temp folders, as real paths: the OS temp dir, `$TMPDIR` and `/private/tmp`. */
const tempRoots = Effect.gen(function* () {
  const fs = yield* FileSystem;
  const roots = new Set<string>();
  for (const candidate of [
    tmpdir(),
    process.env["TMPDIR"],
    "/private/tmp",
    "/tmp",
  ]) {
    if (candidate === undefined || candidate === "") continue;
    const real = yield* Effect.result(fs.realPath(candidate));
    if (real._tag === "Success") roots.add(real.success);
  }
  return [...roots];
});

/** The repository's working tree, as a real path; none for a bare repository. */
const worktreeRoot = (repository: string) =>
  Effect.gen(function* () {
    const result = yield* git(repository, ["rev-parse", "--show-toplevel"]);
    if (result.exitCode !== 0) return Option.none<string>();
    const real = yield* Effect.result(
      (yield* FileSystem).realPath(result.stdout.trim()),
    );
    return real._tag === "Success"
      ? Option.some(real.success)
      : Option.none<string>();
  });

/**
 * Which files an artefact may be read from, so the recording surfaces never act as a confused deputy
 * that reads past the agent's own sandbox or puts credentials into Records. The path is
 * resolved through every symbolic link first, and the real path must be inside the repository's
 * working tree, tracked or untracked but never git-ignored (which covers `.env.local`), or inside a
 * system temp folder. Anything under a `.git` folder and any `.env` file is refused wherever it is.
 * Returns the real path.
 */
const admitArtefactPath = (repository: string, path: string) =>
  Effect.gen(function* () {
    if (!isAbsolute(path))
      return yield* refuse("--file takes an absolute path to the artefact.");
    const fs = yield* FileSystem;
    const resolved = yield* Effect.result(fs.realPath(path));
    if (resolved._tag === "Failure")
      return yield* refuse(
        "--file is not a readable file. Use a readable file in the working tree or a temporary folder.",
      );
    const real = resolved.success;
    if (real.split(sep).includes(".git"))
      return yield* refuse(
        "--file points inside a .git folder. Save the artefact in the working tree or a temporary folder outside .git.",
      );
    if (/^\.env(?:\..*)?$/.test(basename(real)))
      return yield* refuse(
        "--file points to an environment file. Save the artefact in a file that is not an environment file.",
      );
    const tree = yield* worktreeRoot(repository);
    if (Option.isSome(tree) && inside(tree.value, real)) {
      const ignored = yield* git(tree.value, [
        "check-ignore",
        "--quiet",
        "--",
        relative(tree.value, real),
      ]);
      if (ignored.exitCode === 0)
        return yield* refuse(
          "--file is git-ignored. Save the artefact in a file Git does not ignore or in a temporary folder.",
        );
      if (ignored.exitCode !== 1)
        return yield* new ProofGitFailed({
          args: ["check-ignore"],
          exitCode: ignored.exitCode,
          message:
            "Git could not check whether --file is ignored. Use a readable file in the working tree or a temporary folder.",
        });
      return real;
    }
    if ((yield* tempRoots).some((root) => inside(root, real))) return real;
    return yield* refuse(
      "--file is outside the working tree and temporary folders. Save the artefact in one of them.",
    );
  });

/**
 * Reads an admitted file through one open handle, checking that the opened file is still the one
 * the path names, so a link swapped in after the check is refused rather than followed.
 */
const readAdmitted = (real: string) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem;
      const handle = yield* fs.open(real, { flag: "r" });
      const opened = yield* handle.stat;
      if (opened.type !== "File")
        return yield* refuse(
          "--file is not a regular file. Use a regular file containing the artefact.",
        );
      if (Number(opened.size) > PROOF_ARTEFACT_MAX_BYTES)
        return yield* refuse(
          `--file exceeds the proof artefact limit of ${PROOF_ARTEFACT_MAX_BYTES} bytes.`,
        );
      const again = yield* fs.stat(real);
      if (
        (yield* fs.realPath(real)) !== real ||
        Option.getOrUndefined(again.ino) !==
          Option.getOrUndefined(opened.ino) ||
        again.dev !== opened.dev
      )
        return yield* refuse(
          "--file changed while it was being read. Use a file that is no longer changing.",
        );
      const chunks: Array<Uint8Array> = [];
      let total = 0;
      for (;;) {
        const chunk = yield* handle.readAlloc(1_048_576);
        if (Option.isNone(chunk) || chunk.value.byteLength === 0) break;
        total += chunk.value.byteLength;
        if (total > PROOF_ARTEFACT_MAX_BYTES)
          return yield* refuse(
            `--file grew past the proof artefact limit of ${PROOF_ARTEFACT_MAX_BYTES} bytes while it was being read.`,
          );
        chunks.push(chunk.value);
      }
      return Buffer.concat(chunks) as Uint8Array;
    }),
  ).pipe(
    Effect.catchTag("PlatformError", () =>
      Effect.fail(
        refuse(
          "--file could not be read. Use a readable file in the working tree or a temporary folder.",
        ),
      ),
    ),
  );

/** Reads the artefact a file or text names, refusing what a record cannot keep. */
const artefactBytes = (
  repository: string,
  input: ProofInput,
  mask: (text: string) => string,
) =>
  Effect.gen(function* () {
    if (input.text !== undefined)
      return new TextEncoder().encode(mask(input.text));
    const real = yield* admitArtefactPath(repository, input.file!);
    return yield* readAdmitted(real);
  });

/**
 * The recorder's working tree now: the commit checked out and whether tracked files differ from it,
 * among `ownedPaths` when given, else anywhere in the tracked tree. Read with `git status`, which
 * takes no optional locks, so recording never writes the index.
 */
export const worktreeState = (
  repository: string,
  ownedPaths: ReadonlyArray<string> | undefined,
) =>
  Effect.gen(function* () {
    const head = (yield* gitOk(repository, [
      "rev-parse",
      "--verify",
      "HEAD^{commit}",
    ])).trim();
    const out = yield* gitOk(repository, [
      "--no-optional-locks",
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=no",
    ]);
    const changed = new Set<string>();
    const tokens = out.split("\0");
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index]!;
      if (token.length < 4) continue;
      changed.add(token.slice(3));
      // A rename or copy is followed by its original path.
      if (token[0] === "R" || token[0] === "C") {
        index += 1;
        const original = tokens[index];
        if (original !== undefined && original !== "") changed.add(original);
      }
    }
    return {
      head,
      scope: ownedPaths === undefined ? "tracked-tree" : "owned-paths",
      dirty:
        ownedPaths === undefined
          ? changed.size > 0
          : ownedPaths.some((path) => changed.has(path)),
    } satisfies ProofWorktree;
  });

const prepareProof = ({
  repository,
  input,
  mask,
}: Pick<RecordRequest, "repository" | "input" | "mask">) =>
  Effect.gen(function* () {
    const media = mediaTypeOf(input);
    const checks = yield* Effect.all(
      {
        range: resolveRange(repository, input.range),
        revision:
          input.revision === undefined
            ? Effect.succeed(undefined)
            : commitOf(repository, input.revision).pipe(
                Effect.flatMap((commit) =>
                  Option.isSome(commit)
                    ? Effect.succeed(commit.value)
                    : Effect.fail(
                        refuse(
                          "--revision takes a commit at the range's head or in its history. It names no commit in this repository.",
                        ),
                      ),
                ),
              ),
        bytes: artefactBytes(repository, input, mask).pipe(
          Effect.flatMap((bytes) =>
            bytes.byteLength === 0
              ? Effect.fail(
                  refuse(
                    input.file === undefined
                      ? "--text or --stdin takes a non-empty artefact. The artefact is empty."
                      : "--file is empty. Use a file with a non-empty artefact.",
                  ),
                )
              : Effect.succeed(bytes),
          ),
        ),
        mediaType:
          media !== undefined && mediaTypeFits(input.kind, media)
            ? Effect.succeed(media)
            : Effect.fail(
                refuse(
                  `--media-type takes ${PROOF_MEDIA_TYPES[input.kind].join(", ")} for the selected proof kind. ${media === undefined ? "No type was supplied or inferred from --file." : "The media type is incompatible with the proof kind."}`,
                ),
              ),
      },
      { mode: "result" },
    );
    const problems: string[] = [];
    for (const result of Object.values(checks)) {
      if (result._tag === "Success") continue;
      if (!(result.failure instanceof ProofRefused))
        return yield* result.failure;
      problems.push(result.failure.message);
    }
    if (
      checks.range._tag === "Success" &&
      checks.revision._tag === "Success" &&
      checks.revision.success !== undefined &&
      !(yield* isAncestor(
        repository,
        checks.revision.success,
        checks.range.success.headOid,
      ))
    ) {
      problems.push(
        "--revision is outside the range's history. Use the range's head or a commit in its history.",
      );
    }
    if (problems.length > 0) return yield* refuse(problems.join("\n"));
    const range = yield* Effect.fromResult(checks.range);
    return {
      range,
      revision: (yield* Effect.fromResult(checks.revision)) ?? range.headOid,
      mediaType: yield* Effect.fromResult(checks.mediaType),
      bytes: yield* Effect.fromResult(checks.bytes),
    };
  });

/**
 * Records one proof. The range and revision are resolved to commits, and the revision must be the
 * head or in its history, so a record always names a commit its range can reach. The artefact is
 * stored first as a raw capture, then the event is appended. A second identical record from the
 * same recorder is answered `existing`. An append that fails after the store leaves an artefact
 * no record names, which retention prunes after 30 days.
 */
export const record = (request: RecordRequest) =>
  prepareProof(request).pipe(
    Effect.flatMap((prepared) => storeProof(request, prepared)),
  );

const storeProof = (
  request: RecordRequest,
  prepared: Effect.Success<ReturnType<typeof prepareProof>>,
  registration: ReadonlyArray<ReturnType<typeof agentRegistration>> = [],
) =>
  Effect.gen(function* () {
    const { input } = request;
    const { range, revision, mediaType, bytes } = prepared;
    const worktree =
      request.lane?.worktree ??
      (yield* worktreeState(request.repository, input.ownedPaths));
    const payload = ProofPayload.safeParse({
      kind: input.kind,
      revision,
      claim: request.mask(input.claim),
      requirement: {
        text: request.mask(input.requirement),
        ...(input.scopeItem === undefined
          ? {}
          : { scopeItem: input.scopeItem }),
      },
      artefact: { mediaType, bytes: bytes.byteLength },
      worktree,
    });
    if (!payload.success)
      return yield* new ProofRefused({
        message: `Not recorded: ${payload.error.issues.map((issue) => issue.message).join("; ")}.`,
      });
    const blobs = yield* BlobStore;
    const capture = { bytes, mediaType, retention: "raw-capture" as const };
    const stored = yield* blobs.put({ ...capture, restore: "never" }).pipe(
      Effect.map(({ blob }) => blob),
      Effect.catchTag("BlobPruned", ({ hash, prunedAt }) =>
        Effect.succeed({ hash, prunedAt, retention: capture.retention }),
      ),
    );
    const occurredAt = new Date(yield* Clock.currentTimeMillis).toISOString();
    const identity = sha256Hex(
      canonicalJson({ payload: payload.data, range, artefact: stored.hash }),
    );
    const idempotencyKey = `proof:${request.actorId}:${identity}`;
    const append = Log.append([
      ...registration,
      {
        id: mintUlid(),
        kind: "proof.recorded@1",
        idempotencyKey,
        actor: request.actorId,
        occurredAt,
        attribution: {
          range,
          sessionId: request.sessionId,
          ...(request.turnKey === undefined
            ? {}
            : { turnKey: request.turnKey }),
          ...(request.cycleId === undefined
            ? {}
            : { cycleId: request.cycleId }),
        },
        refs: [{ ref: `blob:${stored.hash}`, role: "artefact" }],
        payload: payload.data,
      },
    ]);
    // A replay must leave the tombstone alone. Restore only if the new observation commits.
    const sql = yield* SqlClient;
    const results = yield* stored.prunedAt === null
      ? append
      : sql
          .withTransaction(
            Effect.gen(function* () {
              const [held] =
                yield* sql`SELECT 1 FROM events WHERE idempotency_key = ${idempotencyKey}`;
              if (!held) yield* blobs.put(capture);
              return yield* append;
            }),
          )
          // SQLite rolls back the tombstone. A file beside it needs the store's guarded removal.
          .pipe(Effect.tapError(() => blobs.removeLeftovers([stored.hash])));
    const appended = results.at(-1);
    if (appended === undefined)
      return yield* new CorruptRecord({
        message: "the proof's append returned nothing",
      });
    return {
      status: appended.status === "appended" ? "recorded" : "existing",
      id: appended.id,
      seq: appended.seq,
      range,
      revision,
      kind: input.kind,
      worktree,
      artefact: {
        hash: stored.hash,
        mediaType,
        bytes: bytes.byteLength,
        retention: stored.retention,
      },
    } satisfies RecordResult;
  });

const describeConditions = (conditions: ReadonlyArray<CycleCondition>) =>
  conditions
    .map(
      (condition) =>
        `${condition.conditionId}  ${condition.text.replace(/\s+/g, " ").slice(0, 160)}`,
    )
    .join("\n");

/**
 * The branch whose conditions a proof for `range` may name: the local branch the range's head
 * names (`main..feature`), or the checked-out branch for a commit or tag in its history.
 * A remote-tracking ref never selects a local branch.
 * Fails with the reason when neither holds, as on a detached HEAD with a head that names no branch.
 */
export const branchOfRange = (
  repository: string,
  rangeText: string,
  headOid: string,
) =>
  Effect.gen(function* () {
    const head = rangeText.slice(rangeText.indexOf("..") + 2);
    const symbolic = (warn: boolean) =>
      gitOk(repository, [
        "-c",
        `core.warnAmbiguousRefs=${warn}`,
        "rev-parse",
        "--verify",
        "--symbolic-full-name",
        "--end-of-options",
        head,
      ]);
    // Git prints no name for both a commit expression and an ambiguous ref. Only
    // the latter prints a name with ambiguity checking off. Never use that name.
    const ref = (yield* symbolic(true)).trim();
    if (ref === "" && (yield* symbolic(false)).trim() !== "")
      return yield* new ProofRefused({
        message:
          "The range head does not resolve unambiguously. Name a local branch as refs/heads/<branch> or specify a commit.",
      });
    if (ref.startsWith("refs/heads/")) return ref.slice("refs/heads/".length);
    if (ref.startsWith("refs/remotes/"))
      return yield* new ProofRefused({
        message:
          "A remote-tracking ref cannot select local conditions. Name a local branch as refs/heads/<branch>.",
      });
    const checkedOut = yield* git(repository, [
      "symbolic-ref",
      "--quiet",
      "HEAD",
    ]);
    if (checkedOut.exitCode !== 0)
      return yield* new ProofRefused({
        message: `HEAD is detached and the range's head names no local branch, and done-when conditions are recorded for a branch. Name the branch as the range's head (<base>..<branch>), check out the branch the work is on, or record the proof without --scope-item.`,
      });
    const branch = checkedOut.stdout.trim().replace(/^refs\/heads\//, "");
    const onBranch = yield* git(repository, [
      "merge-base",
      "--is-ancestor",
      headOid,
      "HEAD",
    ]);
    if (onBranch.exitCode !== 0)
      return yield* new ProofRefused({
        message: `The range's head is not on the checked-out branch ${branch}, so its done-when conditions can't be read for this proof. Name the branch as the range's head (<base>..<branch>), or record the proof without --scope-item.`,
      });
    return branch;
  });

/**
 * Refuses a scope item that names no done-when condition in force on the proof's branch, listing
 * the ones it may name. In force are the conditions of the latest list the branch's cycles
 * recorded (`Conditions.inForceOnBranch`): a plan's lines while the plan keeps their words, or, on
 * a branch no plan has stated any for, what the latest review inferred. An isolated caller uses the lane
 * the host identified. Other callers use the branch of the range.
 */
const assertNamedCondition = (
  repository: string,
  scopeItem: string | undefined,
  range: {
    readonly text: string;
    readonly headOid: string;
    readonly branch: string | undefined;
  },
) =>
  Effect.gen(function* () {
    if (scopeItem === undefined) return;
    const branch =
      range.branch ??
      (yield* branchOfRange(repository, range.text, range.headOid));
    const conditions =
      (yield* Conditions.inForceOnBranch(branch))?.conditions ?? [];
    if (conditions.length === 0)
      return yield* new ProofRefused({
        message: `Scope item ${scopeItem} names no done-when condition: none is in force for branch ${branch}. Conditions are recorded when a read names a plan, ticket or request digest that states them, or at a review where none has, and a plan's stay in force while the plan keeps their words. Record the proof without --scope-item, or read scope first.`,
      });
    if (conditions.some((entry) => entry.conditionId === scopeItem)) return;
    return yield* new ProofRefused({
      message: `Scope item ${scopeItem} names no done-when condition in force for branch ${branch}: a line the plan has since reworded, or an id the branch never recorded. The conditions in force are:\n${describeConditions(conditions)}`,
    });
  });

/**
 * What `neuve proof record` and the MCP `record_proof` tool do: tie the call to its agent session
 * (as vents do), then record. With no session, or more than one, nothing is recorded.
 */
export type CallerRecordResult =
  | (RecordResult & {
      readonly caller: LinkedCaller;
      readonly scopeItem: string | null;
    })
  | {
      readonly status: "unlinked";
      readonly caller: Exclude<CallerResolution, LinkedCaller>;
      readonly problems?: string;
    };

export const recordAsCaller = (
  location: StoreLocation,
  options: {
    readonly repository: string;
    readonly input: ProofInput;
    readonly lane?: RecordRequest["lane"];
    /** See `RecordRequest.mask`. */
    readonly mask: (text: string) => string;
    readonly override?: string | undefined;
    readonly cycleId?: string | undefined;
    readonly environment?:
      Readonly<Record<string, string | undefined>> | undefined;
  },
) =>
  Effect.gen(function* () {
    const caller = yield* resolveCaller(location, {
      requireMatchingDeclarations: true,
      override: options.override,
      environment: options.environment,
    });
    if (
      options.lane &&
      (caller._tag !== "Linked" || caller.harness !== ACE_CHANNEL_HARNESS)
    )
      return yield* refuse(
        "Records could not identify this chat. Use Ace's host-bound proof command.",
      );
    const prepared = yield* Effect.result(prepareProof(options));
    if (caller._tag !== "Linked") {
      if (
        prepared._tag === "Failure" &&
        !(prepared.failure instanceof ProofRefused)
      )
        return yield* prepared.failure;
      return {
        status: "unlinked",
        caller,
        ...(prepared._tag === "Failure"
          ? { problems: prepared.failure.message }
          : {}),
      } satisfies CallerRecordResult;
    }
    const ready = yield* Effect.fromResult(prepared);
    yield* assertNamedCondition(options.repository, options.input.scopeItem, {
      text: options.input.range,
      headOid: ready.range.headOid,
      branch: options.lane?.branch,
    });
    const { turnKey, registration } = yield* callerTurn(location, caller);
    const result = yield* storeProof(
      {
        repository: options.repository,
        actorId: caller.actorId,
        sessionId: caller.sessionId,
        turnKey,
        cycleId: options.cycleId,
        input: options.input,
        lane: options.lane,
        mask: options.mask,
      },
      ready,
      registration,
    );
    return {
      ...result,
      caller,
      scopeItem: options.input.scopeItem ?? null,
    } satisfies CallerRecordResult;
  });

/** What the hook state establishes independently of a successful installation check. */
export const describeCaller = (caller: CallerResolution) => {
  if (caller._tag === "Linked")
    return caller.harness === ACE_CHANNEL_HARNESS
      ? `Ace chat ${caller.subagentId} in channel ${caller.sessionId}`
      : `${caller.harness} session ${caller.sessionId} (${caller.method})`;
  if (caller._tag === "Ambiguous") return "more than one live agent session";
  if (caller._tag === "Unavailable")
    return "the process table cannot be read here, and Neuve cannot identify a unique live session from the harness declarations";
  if (caller.aceChannel) return "Ace could not identify this chat";
  if (caller.conflictingSource)
    return `${caller.conflictingSource} conflicts with the session identified by process ancestry`;
  return [
    "this call ran outside a captured agent session",
    ...(caller.declarations ?? []).map(({ source, live }) =>
      live
        ? `${source} names a live capture but process ancestry did not link this call to it`
        : `${source} has no matching live capture here`,
    ),
  ].join(". ");
};

export const describeRecord = (result: CallerRecordResult) => {
  if (result.status === "unlinked") {
    const problems =
      result.problems === undefined ? "" : `\n${result.problems}`;
    switch (result.caller._tag) {
      case "Ambiguous":
        return `Not recorded: this call belongs to more than one live agent session (${result.caller.sessionIds.join(", ")}), and none is chosen.${problems}`;
      case "Unavailable":
        return `Not recorded: ${describeCaller(result.caller)}.${problems}`;
      case "None":
        if (result.caller.conflictingSource)
          return `Not recorded: ${describeCaller(result.caller)}. Use the session that observed the proof.${problems}`;
        if (result.caller.aceChannel)
          return `Not recorded: ${describeCaller(result.caller)}. Use Ace's host-bound proof command.${problems}`;
        return `Not recorded: ${describeCaller(result.caller)}. If the agent hooks are not set up for this agent, ask the person to run neuve setup hooks.${problems}`;
    }
  }
  const what = `${result.kind} proof at ${result.revision.slice(0, 12)} (${result.artefact.mediaType}, ${result.artefact.bytes} bytes; ${describeWorktree(result.worktree, result.revision)})`;
  const saved =
    result.status === "recorded"
      ? `Proof recorded (${result.id}): ${what} for ${describeCaller(result.caller)}. Its artefact is kept 30 days unless a published review cites it.`
      : `You already recorded this proof (${result.id}); nothing new was written.`;
  return `${saved} ${result.scopeItem === null ? "No condition ID selected" : `Selected condition ${result.scopeItem}`}. Check delivery with neuve proof list for the same branch and range.`;
};

/** The recorder's working tree in a few words: dirty or clean, and a head other than the revision. */
export const describeWorktree = (worktree: ProofWorktree, revision: string) =>
  `recorded from a ${worktree.dirty ? "dirty" : "clean"} ${worktree.scope === "owned-paths" ? "set of owned paths" : "tracked tree"}${worktree.head === revision ? "" : ` with ${worktree.head.slice(0, 12)} checked out`}`;

export interface ProofRecordView {
  readonly id: string;
  readonly recordedAt: string;
  readonly kind: ProofKind;
  readonly revision: string;
  readonly range: Range;
  readonly cycleId: string | null;
  readonly claim: string;
  readonly requirement: {
    readonly text: string;
    readonly scopeItem: string | null;
  };
  /** The recorder's working tree when it recorded (dirty tracked files, the commit checked out). */
  readonly worktree: ProofWorktree;
  /** Who recorded it: weigh an implementer's own proof with skepticism. */
  readonly recorder: {
    readonly actorId: string;
    readonly alias: string;
    readonly harness: string | null;
    readonly sessionId: string;
    readonly subagent: boolean;
    readonly agentType: string | null;
  };
  readonly artefact: {
    readonly hash: string;
    readonly mediaType: string;
    readonly bytes: number;
    readonly retention: BlobRetention | null;
    /** Set once retention pruned the bytes; the record stays. */
    readonly prunedAt: string | null;
  };
}

interface Row {
  readonly seq: number;
  readonly recordedAt: string;
  readonly envelope: string;
  readonly alias: string | null;
  readonly harness: string | null;
  readonly subagentId: string | null;
  readonly agentType: string | null;
  readonly retention: BlobRetention | null;
  readonly prunedAt: string | null;
}

const viewOf = (row: Row) =>
  Effect.gen(function* () {
    const event = yield* decodeEnvelope(row.envelope, `event seq ${row.seq}`);
    if (event.kind !== "proof.recorded@1")
      return yield* new CorruptRecord({
        message: `event seq ${row.seq} is indexed as a proof but holds ${event.kind}`,
      });
    const p = event.payload;
    return {
      id: event.id,
      recordedAt: row.recordedAt,
      kind: p.kind,
      revision: p.revision,
      range: event.attribution.range,
      cycleId: event.attribution.cycleId ?? null,
      claim: p.claim,
      requirement: {
        text: p.requirement.text,
        scopeItem: p.requirement.scopeItem ?? null,
      },
      worktree: p.worktree,
      recorder: {
        actorId: event.actor,
        alias: row.alias ?? baseAlias(event.actor),
        harness: row.harness,
        sessionId: event.attribution.sessionId,
        subagent: row.subagentId !== null,
        agentType: row.agentType,
      },
      artefact: {
        hash: event.refs[0].ref.slice("blob:".length),
        mediaType: p.artefact.mediaType,
        bytes: p.artefact.bytes,
        retention: row.retention,
        prunedAt: row.prunedAt,
      },
    } satisfies ProofRecordView;
  });

const readViews = (sql: SqlClient, ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const records = new Map<string, ProofRecordView>();
    for (const page of Arr.chunksOf(ids, 500)) {
      const rows = yield* sql<Row>`
        SELECT e.seq, e.recorded_at, e.envelope, a.alias, a.harness, a.subagent_id,
          a.agent_type, b.retention, b.pruned_at
        FROM projection_proofs p JOIN events e ON e.id = p.event_id
        LEFT JOIN projection_actors a ON a.actor_id = p.actor_id
        LEFT JOIN blobs b ON b.hash = p.artefact_hash
        WHERE ${sql.in("p.event_id", page)}`;
      for (const row of rows) {
        const view = yield* viewOf(row);
        records.set(view.id, view);
      }
    }
    return records;
  });

/** The proof records held for these event IDs, without a range or currency check. */
export const byIds = (ids: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    if (ids.length === 0) return new Map<string, ProofRecordView>();
    yield* assertCompatible;
    return yield* readViews(yield* SqlClient, [...new Set(ids)]);
  });

/** One proof record by its event ID. */
export const get = (id: string) =>
  Effect.map(byIds([id]), (records) => Option.fromNullishOr(records.get(id)));

/** A record in a range's listing, with where it sits and, given a unit's paths, its currency. */
export interface ListedProof extends ProofRecordView {
  /** Its commit is the range's head. */
  readonly atHead: boolean;
  /** Its commit is in `base..head`, the range's own commits. */
  readonly inRange: boolean;
  /** Present when owned paths were given. */
  readonly currency: Currency | null;
}

export interface RangeProofs {
  readonly range: Range;
  readonly ownedPaths: ReadonlyArray<string> | null;
  readonly records: ReadonlyArray<ListedProof>;
  /** True when more than `LIST_MAX` records match; the newest are listed. */
  readonly truncated: boolean;
}

/**
 * Lists proof for commits in the range and records made against the same base, newest first.
 * When supplied, only the named actors' records count toward the listing and its limit.
 */
export const list = (options: {
  readonly repository: string;
  readonly range: Range;
  readonly actorIds?: ReadonlyArray<string> | undefined;
  readonly ownedPaths?: ReadonlyArray<string> | undefined;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    yield* assertCompatible;
    const { range } = options;
    const out = yield* gitOk(options.repository, [
      "rev-list",
      `--max-count=${RANGE_COMMITS_MAX + 1}`,
      `${range.baseOid}..${range.headOid}`,
    ]);
    const commits = out.split("\n").filter((line) => line !== "");
    if (commits.length > RANGE_COMMITS_MAX)
      return yield* new ProofRefused({
        message: `The range has more than ${RANGE_COMMITS_MAX} commits; list a shorter one.`,
      });
    const inRange = new Set(commits);
    const ids = new Set<string>();
    const actors =
      options.actorIds === undefined
        ? sql``
        : sql`AND ${sql.in("actor_id", options.actorIds)}`;
    const sameBase = yield* sql<{
      eventId: string;
    }>`SELECT event_id FROM projection_proofs WHERE base_oid = ${range.baseOid} ${actors}`;
    for (const row of sameBase) ids.add(row.eventId);
    for (const page of Arr.chunksOf(commits, 500)) {
      const rows = yield* sql<{
        eventId: string;
      }>`SELECT event_id FROM projection_proofs WHERE ${sql.in("revision", page)} ${actors}`;
      for (const row of rows) ids.add(row.eventId);
    }
    // ULIDs sort by time: newest first.
    const ordered = [...ids].sort().reverse();
    const chosen = ordered.slice(0, LIST_MAX);
    const check =
      options.ownedPaths === undefined
        ? undefined
        : currencyChecker({
            repository: options.repository,
            headOid: range.headOid,
          });
    const records: Array<ListedProof> = [];
    const views = yield* readViews(sql, chosen);
    for (const id of chosen) {
      const view = views.get(id);
      if (!view) continue;
      records.push({
        ...view,
        atHead: view.revision === range.headOid,
        inRange: inRange.has(view.revision),
        currency:
          check === undefined
            ? null
            : yield* check(view.revision, options.ownedPaths!),
      });
    }
    return {
      range,
      ownedPaths: options.ownedPaths ?? null,
      records,
      truncated: ordered.length > LIST_MAX,
    } satisfies RangeProofs;
  });

/** How many listed records are current and stale, by reason; null without owned paths. */
export const currencyCounts = (proofs: RangeProofs) => {
  if (proofs.ownedPaths === null) return null;
  const counts = {
    current: 0,
    stale: 0,
    changedAfter: 0,
    notInHistory: 0,
    unknownRevision: 0,
  };
  for (const record of proofs.records) {
    const currency = record.currency;
    if (currency === null || currency.status === "current") {
      counts.current += 1;
      continue;
    }
    counts.stale += 1;
    if (currency.reason === "changed-after") counts.changedAfter += 1;
    else if (currency.reason === "not-in-history") counts.notInHistory += 1;
    else counts.unknownRevision += 1;
  }
  return counts;
};

export interface Promotion {
  readonly id: string;
  /** `not-a-proof`: no proof record has this ID. Otherwise what promoting its artefact found. */
  readonly result: PromoteResult | "not-a-proof";
  readonly hash: string | null;
}

/**
 * Promotes the artefacts of the proof records a published packet cites from raw capture to durable,
 * because re-reviews reuse them. Publish calls this. Idempotent:
 * promoting again answers `durable`. An artefact retention already pruned stays pruned and says so;
 * its record stays. Uncited artefacts keep the raw-capture retention.
 */
export const promoteCited = (proofIds: ReadonlyArray<string>) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient;
    const blobs = yield* BlobStore;
    const promotions: Array<Promotion> = [];
    for (const id of new Set(proofIds)) {
      const [row] = yield* sql<{
        artefactHash: string;
      }>`SELECT artefact_hash FROM projection_proofs WHERE event_id = ${id}`;
      if (row === undefined) {
        promotions.push({ id, result: "not-a-proof", hash: null });
        continue;
      }
      promotions.push({
        id,
        result: yield* blobs.promote(row.artefactHash),
        hash: row.artefactHash,
      });
    }
    return promotions as ReadonlyArray<Promotion>;
  });
