import { isolated, isolateLane } from "./isolate-lane.ts";
import { resolve } from "node:path";
import type { ParseArgsOptionsConfig } from "node:util";
import {
  asCliFailure,
  CliFailure,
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
  Conditions,
  Identity,
  Proofs,
  PublishedPackets,
  ReviewStats,
} from "@neuve/records-core";
import { ProofTools } from "@neuve/harness";
import { execute, write } from "./records-cli.ts";
import { withProjectStore } from "./setup-status.ts";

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
              and artefact. Check caller identity and saved condition IDs on the branch.
              A match alone does not establish coverage. With --path, each record's currency for a unit owning those paths:
              current only if none of them changed after its commit; stale otherwise.
  neuve proof reader <base>..<head> [--id <proof id>] [--page <n>] [--path <owned path>]...
    [--repo <path>]
              Print what the harness's proofs pager (or, with --id, its proof reader) returns,
              within the tool-result cap.
  neuve proof stats <base>..<head> [--path <owned path>]... [--json] [--repo <path>]
              Count the range's records by kind and currency, for a unit owning --path or, until
              units exist, for the whole range; and the store's proof counts from review stats.`;

const readOptions = {
  path: { type: "string", multiple: true },
  json: { type: "boolean" },
  repo: { type: "string" },
} as const;

const parseProof = <const T extends ParseArgsOptionsConfig>(
  args: readonly string[],
  options: T,
) =>
  parseCliArgs("neuve proof", {
    args,
    allowPositionals: true,
    strict: true,
    options,
  });

const recordCommand = async (args: readonly string[]) => {
  const { values, positionals } = parseProof(args, {
    kind: { type: "string" },
    claim: { type: "string" },
    requirement: { type: "string" },
    file: { type: "string" },
    text: { type: "string" },
    stdin: { type: "boolean" },
    revision: { type: "string" },
    "scope-item": { type: "string" },
    "media-type": { type: "string" },
    path: readOptions.path,
    session: { type: "string" },
    json: readOptions.json,
    repo: readOptions.repo,
  });
  const text =
    values.stdin === true
      ? new TextDecoder().decode(await Bun.stdin.bytes())
      : values.text;
  const parsed = ProofInput.safeParse({
    kind: values.kind,
    range: positionals[0],
    revision: values.revision,
    claim: values.claim,
    requirement: values.requirement,
    scopeItem: values["scope-item"],
    file: values.file === undefined ? undefined : resolve(values.file),
    text,
    mediaType: values["media-type"],
    ownedPaths: values.path,
  });
  if (!parsed.success) {
    throw usageFailure(
      `Not recorded: ${parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ")}`,
    );
  }
  const directory = resolve(values.repo ?? process.cwd());
  const override = values.session ?? process.env["NEUVE_SESSION"];
  const result = await execute(
    withProjectStore(directory, "write", (location, repository) =>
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

/** Match the visible records against saved conditions before a review has units or a verdict. */
const delivery = (
  repository: string,
  rangeText: string,
  proofs: Proofs.RangeProofs,
  caller: Caller.CallerResolution,
) =>
  Effect.gen(function* () {
    const { headOid } = proofs.range;
    const resolved =
      isolateLane?.branch ??
      (yield* Proofs.branchOfRange(repository, rangeText, headOid).pipe(
        Effect.catchTag("ProofRefused", (failure) => Effect.succeed(failure)),
      ));
    const branch = typeof resolved === "string" ? resolved : null;
    const conditions =
      branch === null
        ? []
        : ((yield* Conditions.inForceOnBranch(branch))?.conditions ?? []);
    const attachments =
      branch === null || !conditions.length || !proofs.records.length
        ? []
        : yield* Conditions.attachedOnBranch(branch);
    const check = Proofs.currencyChecker({ repository, headOid });
    const conditionIds = conditions.map((condition) => condition.conditionId);
    const noCandidate = new Set(conditionIds);
    const rows = [];
    for (const proof of proofs.records) {
      const { scopeItem, text } = proof.requirement;
      const matches = conditions.filter((condition) =>
        ProofTools.servesRow(
          { id: proof.id, scopeItem, requirement: text },
          {
            row: condition.conditionId,
            text: condition.text,
            conditionId: condition.conditionId,
            requirements: [],
          },
        ),
      );
      for (const match of matches) noCandidate.delete(match.conditionId);
      const attached = attachments
        .filter((a) => a.conditionId === scopeItem)
        .map((a) => a.path);
      const currency =
        attached.length && matches.length
          ? yield* check(proof.revision, [
              ...(proofs.ownedPaths ?? []),
              ...attached,
            ])
          : proof.currency;
      rows.push({
        id: proof.id,
        selected: scopeItem,
        matches: matches.map((condition) => condition.conditionId),
        status: (() => {
          if (branch === null) return "no-branch";
          if (!conditions.length) return "no-scope";
          if (!matches.length) return "unmatched";
          if (proof.artefact.prunedAt !== null) return "pruned";
          if (currency?.status === "stale") return "stale";
          if (!proof.inRange && !proof.atHead) return "outside-range";
          return currency === null ? "unchecked" : "current";
        })(),
      });
    }
    return {
      branch,
      ...(typeof resolved !== "string" && { branchProblem: resolved.message }),
      caller,
      conditionIds,
      noCandidate: [...noCandidate],
      rows,
    };
  });

const formatList = (
  proofs: Proofs.RangeProofs,
  report: Effect.Success<ReturnType<typeof delivery>>,
) => {
  const lines = [
    `${proofs.range.baseRef}..${proofs.range.headOid.slice(0, 12)} (base ${proofs.range.baseOid.slice(0, 12)}): ${proofs.records.length} proof record(s)${proofs.truncated ? `, the newest ${Proofs.LIST_MAX} shown` : ""}`,
    `Caller: ${Proofs.describeCaller(report.caller)}.`,
    `Branch: ${report.branch ?? report.branchProblem}`,
    `Conditions: ${report.branch === null ? "unavailable" : report.conditionIds.join(", ") || "no saved scope for this branch"}`,
  ];
  if (report.noCandidate.length)
    lines.push(
      `No candidate among the listed records for ${report.noCandidate.join(", ")}.`,
    );
  if (!report.rows.length && !report.noCandidate.length)
    lines.push("No candidate proof in this listing.");
  if (report.rows.length)
    lines.push("Delivery only. A match does not establish coverage.");
  for (const row of report.rows) {
    const match =
      row.selected === null
        ? `no ID selected${row.matches.length ? `, wording matches ${row.matches.join(", ")}` : ""}`
        : `selected ${row.selected}`;
    lines.push(`  ${row.id}  ${match}  ${row.status}`);
  }
  if (report.rows.some((row) => row.status === "unchecked"))
    lines.push("Use --path for the files this proof covers to check currency.");
  const counts = Proofs.currencyCounts(proofs);
  if (counts !== null)
    lines.push(
      `for a unit owning ${proofs.ownedPaths!.join(", ")}: ${counts.current} current, ${counts.stale} stale`,
    );
  for (const record of proofs.records)
    lines.push("", ProofTools.describeListed(record));
  return terminalSafe(lines.join("\n"));
};

const readCommand = async (
  command: "list" | "reader" | "stats",
  args: readonly string[],
) => {
  const request =
    command === "reader"
      ? {
          command,
          ...parseProof(args, {
            id: { type: "string" },
            page: { type: "string" },
            path: readOptions.path,
            repo: readOptions.repo,
          }),
        }
      : { command, ...parseProof(args, readOptions) };
  const { values, positionals } = request;
  const directory = resolve(values.repo ?? process.cwd());
  const output = await execute(
    withProjectStore(directory, "read", (location, repository) =>
      Effect.gen(function* () {
        const query = {
          repository,
          range: yield* Proofs.resolveRange(repository, positionals[0] ?? ""),
          ownedPaths: values.path,
        };
        if (request.command === "reader") {
          const { id, page } = request.values;
          const options = {
            ...query,
            services: yield* Effect.context<SqlClient | Blobs.BlobStore>(),
          };
          const input = page === undefined ? {} : { page: Number(page) };
          const outcome =
            id === undefined
              ? yield* ProofTools.proofsTool(options).handle(input)
              : yield* ProofTools.proofTool(options).handle({ id, ...input });
          return terminalSafe(outcome.text);
        }
        const { json } = request.values;
        if (request.command === "stats") {
          const range = yield* ReviewStats.rangeProofStats(query);
          const { proofs: store } = yield* ReviewStats.reviewStats({
            units: yield* PublishedPackets.recordUnits(),
          });
          if (json) return JSON.stringify({ range, store }, null, 2);
          const { currency } = range;
          return [
            `${range.range.baseRef}..${range.range.headOid.slice(0, 12)}: ${range.records} record(s), ${range.byKind.map((row) => `${row.kind} ${row.records}`).join(", ") || "none"}`,
            currency === null
              ? "currency: not checked (the range changes no files)"
              : `currency, ${range.unit === "whole-range" ? "for the whole range as one unit (no units yet)" : "for the given paths"}: ${currency.current} current, ${currency.stale} stale (${currency.changedAfter} changed after, ${currency.notInHistory} not in the head's history, ${currency.unknownRevision} unknown commit)`,
            `store: ${store.byKind.map((row) => `${row.kind} ${row.records}`).join(", ") || "no records"}; ${store.recorders} recorder(s); requirement coverage in current assessments: ${store.coverage.map((row) => `${row.coverage} ${row.requirements}`).join(", ") || "none assessed"}`,
          ].join("\n");
        }
        let actorIds: string[] | undefined;
        const caller = yield* Caller.resolveCaller(location, {
          requireMatchingDeclarations: true,
        });
        if (isolated) {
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
        const proofs = yield* Proofs.list({ ...query, actorIds });
        const report = yield* delivery(
          repository,
          positionals[0]!,
          proofs,
          caller,
        );
        return json
          ? JSON.stringify({ ...proofs, delivery: report }, null, 2)
          : formatList(proofs, report);
      }).pipe(Effect.provide(Blobs.layer(location))),
    ),
  );
  await write(output);
  return 0;
};

export const runProofCli = async (args: readonly string[]): Promise<number> => {
  const [command, ...rest] = args;
  switch (command) {
    case "record":
      return recordCommand(rest);
    case "list":
      try {
        return await readCommand(command, rest);
      } catch (error) {
        if (error instanceof CliFailure) throw error;
        const failure = asCliFailure(error);
        throw new CliFailure(
          failure.kind,
          failure.reason,
          `Proof listing unavailable. ${failure.message}`,
          failure.next,
        );
      }
    case "reader":
    case "stats":
      return readCommand(command, rest);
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
