import { isolated, isolateLane } from "./isolate-lane.ts";
import { resolve } from "node:path";
import {
  parseCliArgs,
  terminalSafe,
  unknownCommandRefusal,
  usageFailure,
} from "@neuve/runtime/failure";
import { Effect } from "effect";
import type { SqlClient } from "effect/sql/SqlClient";
import { ProofInput } from "@neuve/records-schema";
import {
  Blobs,
  Caller,
  Identity,
  Proofs,
  PublishedPackets,
  ReviewStats,
} from "@neuve/records-core";
import { ProofTools } from "@neuve/harness";
import { execute, withStore, write } from "./records-cli.ts";
import { requireRepositorySetup } from "./setup-status.ts";

export const PROOF_HELP = `Usage:
  neuve proof record <base>..<head> --kind <kind> --claim <text> --requirement <text>
    (--file <path> | --text <text> | --stdin) [--revision <commit>] [--scope-item <id>]
    [--media-type <type>] [--path <owned path>]... [--session <harness>:<session id>[/<subagent id>]]
    [--json] [--repo <path>]
              Record observed proof for the range you are working on. Kinds:
              static-analysis (a declared analyser's output, such as the type checker),
              test-run, telemetry, log, screenshot, video. --revision is the commit the
              artefact observed (default: the range's head; it must be in the head's history).
              The artefact is a file (a screenshot the Chrome DevTools MCP saved, test output),
              text, or standard input; it is kept 30 days unless a published review cites it.
              A file must be inside the working tree (not git-ignored, not under .git, not a .env
              file) or a temp folder, after following links. Credential shapes and email addresses
              in text, the claim and the requirement are masked. The record says whether tracked
              files (the --path files, when given) had uncommitted changes.
              The call is tied to its agent session as neuve vent is; exits 1 when none is.
  neuve proof list <base>..<head> [--path <owned path>]... [--json] [--repo <path>]
              List the range's proof records with kind, revision, recorder, requirement, claim
              and artefact. With --path, each record's currency for a unit owning those paths:
              current only if none of them changed after its commit; stale otherwise.
  neuve proof reader <base>..<head> [--id <proof id>] [--page <n>] [--path <owned path>]...
    [--repo <path>]
              Print what the harness's proofs pager (or, with --id, its proof reader) returns,
              within the tool-result cap.
  neuve proof stats <base>..<head> [--path <owned path>]... [--json] [--repo <path>]
              Count the range's records by kind and currency, for a unit owning --path or, until
              units exist, for the whole range; and the store's proof counts from review stats.`;

const readStdin = async () => {
  const chunks: Array<Uint8Array> = [];
  for await (const chunk of Bun.stdin.stream()) chunks.push(chunk);
  return new TextDecoder().decode(Buffer.concat(chunks));
};

const recordCommand = async (args: ReadonlyArray<string>) => {
  const { values, positionals } = parseCliArgs("neuve proof", {
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      kind: { type: "string" },
      claim: { type: "string" },
      requirement: { type: "string" },
      file: { type: "string" },
      text: { type: "string" },
      stdin: { type: "boolean" },
      revision: { type: "string" },
      "scope-item": { type: "string" },
      "media-type": { type: "string" },
      path: { type: "string", multiple: true },
      session: { type: "string" },
      json: { type: "boolean" },
      repo: { type: "string" },
    },
  });
  const text = values.stdin === true ? await readStdin() : values.text;
  const parsed = ProofInput.safeParse({
    kind: values.kind,
    range: positionals[0],
    ...(values.revision === undefined ? {} : { revision: values.revision }),
    claim: values.claim,
    requirement: values.requirement,
    ...(values["scope-item"] === undefined
      ? {}
      : { scopeItem: values["scope-item"] }),
    ...(values.file === undefined ? {} : { file: resolve(values.file) }),
    ...(text === undefined ? {} : { text }),
    ...(values["media-type"] === undefined
      ? {}
      : { mediaType: values["media-type"] }),
    ...(values.path === undefined ? {} : { ownedPaths: values.path }),
  });
  if (!parsed.success) {
    throw usageFailure(
      `Not recorded: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ")}`,
    );
  }
  const repository = await requireRepositorySetup(values.repo ?? process.cwd());
  const override = values.session ?? process.env["NEUVE_SESSION"];
  const result = await execute(
    withStore(repository, "create", (location) =>
      Proofs.recordAsCaller(location, {
        repository,
        input: parsed.data,
        ...(isolateLane?.worktree && {
          lane: { branch: isolateLane.branch, worktree: isolateLane.worktree },
        }),
        mask: ProofTools.maskText,
        override: override === "" ? undefined : override,
      }).pipe(Effect.provide(Blobs.layer(location))),
    ),
  );
  const message =
    Proofs.describeRecord(result) +
    (result.status === "unlinked" && result.caller._tag === "Unavailable"
      ? " Use the `record_proof` tool if available."
      : "");
  if (values.json === true)
    await write(JSON.stringify({ ...result, message }, null, 2));
  else await write(message);
  return result.status === "unlinked" ? 1 : 0;
};

const formatList = (proofs: Proofs.RangeProofs) => {
  const lines = [
    `${proofs.range.baseRef}..${proofs.range.headOid.slice(0, 12)} (base ${proofs.range.baseOid.slice(0, 12)}): ${proofs.records.length} proof record(s)${proofs.truncated ? `, the newest ${Proofs.LIST_MAX} shown` : ""}`,
  ];
  const counts = Proofs.currencyCounts(proofs);
  if (counts !== null)
    lines.push(
      `for a unit owning ${proofs.ownedPaths!.join(", ")}: ${counts.current} current, ${counts.stale} stale`,
    );
  for (const record of proofs.records)
    lines.push("", terminalSafe(ProofTools.describeListed(record)));
  return lines.join("\n");
};

const listOptions = {
  path: { type: "string", multiple: true },
  json: { type: "boolean" },
  repo: { type: "string" },
} as const;

const listCommand = async (args: ReadonlyArray<string>) => {
  const { values, positionals } = parseCliArgs("neuve proof", {
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: listOptions,
  });
  const repository = await requireRepositorySetup(values.repo ?? process.cwd());
  const proofs = await execute(
    withStore(repository, "create", (location) =>
      Effect.gen(function* () {
        const range = yield* Proofs.resolveRange(
          repository,
          positionals[0] ?? "",
        );
        let actorIds: string[] | undefined;
        if (isolated) {
          const caller = yield* Caller.resolveCaller(location);
          if (
            caller._tag !== "Linked" ||
            caller.harness !== Identity.ACE_CHANNEL_HARNESS
          )
            return yield* Effect.fail(
              usageFailure("Records could not identify this chat."),
            );
          actorIds = [
            caller.actorId,
            ...(isolateLane?.reviews ?? []).map(
              (chat) =>
                Identity.aceChatIdentity(caller.sessionId, chat).actorId,
            ),
          ];
        }
        return yield* Proofs.list({
          repository,
          range,
          actorIds,
          ownedPaths: values.path,
        });
      }).pipe(Effect.provide(Blobs.layer(location))),
    ),
  );
  await write(
    values.json === true ? JSON.stringify(proofs, null, 2) : formatList(proofs),
  );
  return 0;
};

const readerCommand = async (args: ReadonlyArray<string>) => {
  const { values, positionals } = parseCliArgs("neuve proof", {
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: {
      id: { type: "string" },
      page: { type: "string" },
      path: { type: "string", multiple: true },
      repo: { type: "string" },
    },
  });
  const repository = await requireRepositorySetup(values.repo ?? process.cwd());
  const page = values.page === undefined ? undefined : Number(values.page);
  const text = await execute(
    withStore(repository, "create", (location) =>
      Effect.gen(function* () {
        const range = yield* Proofs.resolveRange(
          repository,
          positionals[0] ?? "",
        );
        const services = yield* Effect.context<SqlClient | Blobs.BlobStore>();
        const options = {
          repository,
          range,
          ownedPaths: values.path,
          services,
        };
        const outcome =
          values.id === undefined
            ? yield* ProofTools.proofsTool(options).handle(
                page === undefined ? {} : { page },
              )
            : yield* ProofTools.proofTool(options).handle({
                id: values.id,
                ...(page === undefined ? {} : { page }),
              });
        return outcome.text;
      }).pipe(Effect.provide(Blobs.layer(location))),
    ),
  );
  await write(terminalSafe(text));
  return 0;
};

const statsCommand = async (args: ReadonlyArray<string>) => {
  const { values, positionals } = parseCliArgs("neuve proof", {
    args: [...args],
    allowPositionals: true,
    strict: true,
    options: listOptions,
  });
  const repository = await requireRepositorySetup(values.repo ?? process.cwd());
  const stats = await execute(
    withStore(repository, "create", (location) =>
      Effect.gen(function* () {
        const range = yield* Proofs.resolveRange(
          repository,
          positionals[0] ?? "",
        );
        const forRange = yield* ReviewStats.rangeProofStats({
          repository,
          range,
          ownedPaths: values.path,
        });
        // Coverage over every cycle's packet of record only, as `neuve review stats` counts.
        const store = yield* ReviewStats.reviewStats({
          units: yield* PublishedPackets.recordUnits(),
        });
        return { range: forRange, store: store.proofs };
      }).pipe(Effect.provide(Blobs.layer(location))),
    ),
  );
  if (values.json === true) {
    await write(JSON.stringify(stats, null, 2));
    return 0;
  }
  const { range, store } = stats;
  const currency = range.currency;
  await write(
    [
      `${range.range.baseRef}..${range.range.headOid.slice(0, 12)}: ${range.records} record(s), ${range.byKind.map((row) => `${row.kind} ${row.records}`).join(", ") || "none"}`,
      currency === null
        ? "currency: not checked (the range changes no files)"
        : `currency, ${range.unit === "whole-range" ? "for the whole range as one unit (no units yet)" : "for the given paths"}: ${currency.current} current, ${currency.stale} stale (${currency.changedAfter} changed after, ${currency.notInHistory} not in the head's history, ${currency.unknownRevision} unknown commit)`,
      `store: ${store.byKind.map((row) => `${row.kind} ${row.records}`).join(", ") || "no records"}; ${store.recorders} recorder(s); requirement coverage in current assessments: ${store.coverage.map((row) => `${row.coverage} ${row.requirements}`).join(", ") || "none assessed"}`,
    ].join("\n"),
  );
  return 0;
};

export const runProofCli = async (args: readonly string[]): Promise<number> => {
  const [command, ...rest] = args;
  switch (command) {
    case "record":
      return recordCommand(rest);
    case "list":
      return listCommand(rest);
    case "reader":
      return readerCommand(rest);
    case "stats":
      return statsCommand(rest);
    case "--help":
    case "help":
    case undefined:
      await write(PROOF_HELP);
      return command === undefined ? 2 : 0;
    default:
      throw unknownCommandRefusal(command, "neuve proof", [
        "record",
        "list",
        "reader",
        "stats",
      ]);
  }
};
