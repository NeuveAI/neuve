import { resolve } from "node:path";
import {
  parseCliArgs,
  terminalSafe,
  unknownCommandRefusal,
  usageFailure,
} from "@neuve/runtime/failure";
import { Effect } from "effect";
import * as BunFileSystem from "@effect/platform-bun/BunFileSystem";
import { z } from "zod";
import {
  DISAGREEMENT_TEXT_MAX,
  DisagreementSubject,
  FindingAbout,
  FindingKindV3,
} from "@neuve/records-schema";
import { Caller, Disagreements } from "@neuve/records-core";
import { ProofTools, commentKey } from "@neuve/harness";
import { execute, withStore, write } from "./records-cli.ts";

export const LOOP_HELP = `Usage:
  neuve loop justify <base>..<head> --finding <the reviewer's words> --anchor <path>:<lines>
    --subject <bug|scope|decision> --text <your justification> [--evidence <cite>]...
    [--condition <id> | --decision <path>:<line>] [--kind <kind>] [--about <code|tests|proof>]
    [--side <new|old>] [--finding-evidence <cite>]... [--session <harness>:<session id>]
    [--json] [--repo <path>]
              As the implementer: dispute one finding the inner-loop reviewer gave on the
              range's head, quoting it as given, and say why. A scope disagreement names the
              done-when condition it is over; a decision disagreement the decision's line. Cite
              what shows it (a cite is <path>:<line>[-<line>], condition:<id> or
              decision:<path>:<line>, read at the range's head); a bug needs at least one. A
              fix needs no record.
  neuve loop reply <base>..<head> <disagreement id> --as <reviewer|implementer> --text <words>
    [--evidence <cite>]... [--session ...] [--json] [--repo <path>]
              Record a later turn of the conversation.
  neuve loop settle <base>..<head> <disagreement id> --resolution <held|withdrawn|sent-to-person>
    --reason <what changed, or why nothing did> [--evidence <cite>]... [--session ...] [--json]
    [--repo <path>]
              As the reviewer: end it. A withdrawal cites what showed the finding wrong.
              Send it to a person only where the scope or a recorded decision does not say
              which reading wins, and go on with the rest. A later settlement replaces it.
  neuve loop decide <base>..<head> <disagreement id> --resolution <held|withdrawn>
    --reason <words> [--email <email>] [--repo <path>]
              As a person: decide one sent to you. Recorded as git's user.email unless --email
              names another; refused inside an agent session.
  neuve loop show <base>..<head> [--json] [--repo <path>]
              The range's disagreements, those waiting on a person first, each with its turns
              and how it ended.
  neuve loop export <base>..<head> [--repo <path>]
              JSON for judging: each opening and its replies, with the words of the
              conditions they cite, and no settlement, session or actor.

Each record carries the session and turn that wrote it. Text takes at most ${DISAGREEMENT_TEXT_MAX.toLocaleString("en")} characters a turn and is kept.`;

/** `src/a.ts:12`, `src/a.ts:12-14`, `condition:<id>` or `decision:<path>:<line>`. */
export const parseCite = (text: string): Disagreements.CiteInput => {
  if (text.startsWith("condition:")) {
    const conditionId = text.slice("condition:".length);
    if (/^[\x21-\x7e]{1,128}$/.test(conditionId))
      return { kind: "condition", conditionId };
  }
  const decision = /^decision:(?<path>.+):(?<line>[1-9]\d*)$/.exec(
    text,
  )?.groups;
  if (decision !== undefined)
    return {
      kind: "decision",
      path: decision["path"]!,
      line: Number(decision["line"]),
    };
  const lines = /^(?<path>.+):(?<start>[1-9]\d*)(?:-(?<end>[1-9]\d*))?$/.exec(
    text,
  )?.groups;
  if (lines !== undefined && !text.startsWith("decision:")) {
    const startLine = Number(lines["start"]);
    const endLine = Number(lines["end"] ?? lines["start"]);
    if (endLine >= startLine)
      return { kind: "lines", path: lines["path"]!, startLine, endLine };
  }
  throw usageFailure(
    `${text}: a cite is <path>:<line>[-<line>], condition:<id> or decision:<path>:<line>`,
  );
};

const Text = z
  .string()
  .min(1)
  .refine((text) => [...text].length <= DISAGREEMENT_TEXT_MAX, {
    message: `at most ${DISAGREEMENT_TEXT_MAX} characters`,
  })
  .regex(/\S/, "needs some text");
const Cite = z
  .string()
  .describe(
    "<path>:<line>[-<line>] at the range's head, condition:<id>, or decision:<path>:<line>",
  );
const Range = z
  .string()
  .describe("<base>..<head>; the head is the commit reviewed");

/** What `neuve loop justify` and the `loop_justify` tool take. */
export const JustifyInput = z.strictObject({
  range: Range,
  finding: Text.describe("The finding as the reviewer gave it, word for word"),
  anchor: z.string().describe("<path>:<line>[-<line>] the finding is on"),
  side: z.enum(["new", "old"]).default("new"),
  kind: FindingKindV3.default("defect"),
  about: FindingAbout.default("code"),
  findingEvidence: z.array(Cite).max(32).default([]),
  subject: DisagreementSubject,
  condition: z.string().optional().describe("For scope: the condition's id"),
  decision: z
    .string()
    .optional()
    .describe("For decision: <path>:<line> of the decision"),
  text: Text.describe("Your justification"),
  evidence: z.array(Cite).max(32).default([]),
});

/** What `neuve loop reply` and the `loop_reply` tool take. */
export const ReplyInput = z.strictObject({
  range: Range,
  disagreementId: z.string(),
  as: z.enum(["reviewer", "implementer"]),
  text: Text,
  evidence: z.array(Cite).max(32).default([]),
});

/** What `neuve loop settle` and the `loop_settle` tool take. */
export const SettleInput = z.strictObject({
  range: Range,
  disagreementId: z.string(),
  resolution: z.enum(["held", "withdrawn", "sent-to-person"]),
  reason: Text.describe("What changed, or why nothing did"),
  evidence: z.array(Cite).max(32).default([]),
});

const anchorOf = (text: string, side: "new" | "old") => {
  const cite = parseCite(text);
  if (cite.kind !== "lines")
    throw usageFailure(`--anchor takes <path>:<line>[-<line>], not ${text}`);
  return {
    path: cite.path,
    side,
    startLine: cite.startLine,
    endLine: cite.endLine,
  };
};

const overOf = (input: z.infer<typeof JustifyInput>) => {
  const needed = { bug: undefined, scope: "condition", decision: "decision" }[
    input.subject
  ];
  if (needed === "condition" && input.condition === undefined)
    throw usageFailure(
      "A scope disagreement names its condition: --condition <id>.",
    );
  if (needed === "decision" && input.decision === undefined)
    throw usageFailure(
      "A decision disagreement names the decision's line: --decision <path>:<line>.",
    );
  if (needed === undefined && (input.condition ?? input.decision) !== undefined)
    throw usageFailure(
      "A bug is over the finding itself; cite a condition or decision with --evidence instead.",
    );
  if (needed === "condition")
    return { kind: "condition", conditionId: input.condition! } as const;
  if (needed === "decision") {
    const cite = parseCite(`decision:${input.decision}`);
    return cite;
  }
  return undefined;
};

type Options = {
  readonly override?: string | undefined;
  readonly environment?:
    Readonly<Record<string, string | undefined>> | undefined;
};

/** The library calls behind each agent command and tool, given parsed input. */
export const justify = (
  repository: string,
  input: z.infer<typeof JustifyInput>,
  options: Options = {},
) => {
  const anchor = anchorOf(input.anchor, input.side);
  const over = overOf(input);
  const findingEvidence = input.findingEvidence.map(parseCite);
  const evidence = input.evidence.map(parseCite);
  return withStore(repository, "write", (location) =>
    Disagreements.justifyAsCaller(location, {
      repository,
      range: input.range,
      finding: {
        text: input.finding,
        kind: input.kind,
        about: input.about,
        anchor,
        evidence: findingEvidence,
      },
      findingId: commentKey({
        ...anchor,
        kind: input.kind,
        text: input.finding,
      }),
      subject: input.subject,
      over,
      text: input.text,
      evidence,
      mask: ProofTools.maskText,
      ...options,
    }),
  );
};

export const reply = (
  repository: string,
  input: z.infer<typeof ReplyInput>,
  options: Options = {},
) => {
  const evidence = input.evidence.map(parseCite);
  return withStore(repository, "write", (location) =>
    Disagreements.replyAsCaller(location, {
      repository,
      range: input.range,
      disagreementId: input.disagreementId,
      as: input.as,
      text: input.text,
      evidence,
      mask: ProofTools.maskText,
      ...options,
    }).pipe(Effect.provide(BunFileSystem.layer)),
  );
};

export const settle = (
  repository: string,
  input: z.infer<typeof SettleInput>,
  options: Options = {},
) => {
  const evidence = input.evidence.map(parseCite);
  return withStore(repository, "write", (location) =>
    Disagreements.settleAsCaller(location, {
      repository,
      range: input.range,
      disagreementId: input.disagreementId,
      resolution: input.resolution,
      reason: input.reason,
      evidence,
      mask: ProofTools.maskText,
      ...options,
    }).pipe(Effect.provide(BunFileSystem.layer)),
  );
};

/** What an agent is told after a command, recorded or not. */
export const describeAgentResult = (
  what: string,
  result: Disagreements.AgentResult,
) => {
  if (result.status === "unlinked")
    return `Not recorded: this call is not tied to one agent session (${result.caller._tag}). Run it from the session itself, or pass --session <harness>:<session id>.`;
  return result.status === "recorded"
    ? `${what} recorded (${result.id}) for ${result.caller.harness} session ${result.caller.sessionId}${result.turnKey === undefined ? "" : `, turn ${result.turnKey}`}.`
    : `Already recorded (${result.id}); nothing new was written.`;
};

const printable = (text: string) => terminalSafe(text);

const citeText = (
  cite: Disagreements.DisagreementRow["opened"]["payload"]["positions"]["answered"]["evidence"][number],
) =>
  cite.kind === "lines"
    ? `${cite.path}:${cite.startLine}${cite.endLine === cite.startLine ? "" : `-${cite.endLine}`}`
    : cite.kind === "condition"
      ? `condition ${cite.conditionId}`
      : `${cite.path}:${cite.line} "${cite.quote}"`;

const cites = (evidence: ReadonlyArray<Parameters<typeof citeText>[0]>) =>
  evidence.length === 0 ? "" : `  [${evidence.map(citeText).join("; ")}]`;

const formatRows = (rows: ReadonlyArray<Disagreements.DisagreementRow>) => {
  if (rows.length === 0) return "No disagreements recorded on this range.";
  const waiting = (row: Disagreements.DisagreementRow) =>
    row.resolution === "sent-to-person" ? 0 : 1;
  return [...rows]
    .sort((a, b) => waiting(a) - waiting(b) || a.opened.seq - b.opened.seq)
    .map((row) => {
      const { raised, answered } = row.opened.payload.positions;
      const over =
        row.target.kind === "condition"
          ? `condition ${row.target.conditionId}${row.conditions[row.target.conditionId] === undefined ? "" : `: "${row.conditions[row.target.conditionId]}"`}`
          : row.target.kind === "decision"
            ? `${row.target.path}:${row.target.line} "${row.target.quote}"`
            : `the finding at ${raised.anchor.path}:${raised.anchor.startLine}`;
      const lines = [
        `${row.disagreementId}  ${row.subject}  ${row.resolution === "sent-to-person" ? "WAITING ON A PERSON" : row.resolution}  at ${row.reviewedHeadOid.slice(0, 12)}`,
        `  Over         ${over}`,
        `  Reviewer     ${raised.text}${cites(raised.evidence)}`,
        `  Implementer  ${answered.text}${cites(answered.evidence)}`,
        ...row.replies.map(
          (turn) =>
            `  ${turn.payload.by === "reviewer" ? "Reviewer   " : "Implementer"}  ${turn.payload.text}${cites(turn.payload.evidence)}`,
        ),
        ...row.settlements.map(
          (turn) =>
            `  Settled      ${turn.payload.resolution} by ${turn.payload.settledBy}: ${turn.payload.reason}${cites(turn.payload.evidence)}`,
        ),
      ];
      return lines.map(printable).join("\n");
    })
    .join("\n\n");
};

const SESSION_OPTIONS = {
  session: { type: "string" },
  json: { type: "boolean" },
  repo: { type: "string" },
} as const;

const parsed = <T extends z.ZodType>(schema: T, value: unknown): z.infer<T> => {
  const result = schema.safeParse(value);
  if (!result.success)
    throw usageFailure(
      `Not recorded: ${result.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`).join("; ")}`,
    );
  return result.data;
};

const overrideOf = (session: string | undefined) => {
  const value = session ?? process.env["NEUVE_SESSION"];
  return value === "" ? undefined : value;
};

const finish = async (
  what: string,
  result: Disagreements.AgentResult,
  json: boolean | undefined,
) => {
  const message = describeAgentResult(what, result);
  await write(
    json === true ? JSON.stringify({ ...result, message }, null, 2) : message,
  );
  return result.status === "unlinked" ? 1 : 0;
};

export const runLoopCli = async (args: readonly string[]): Promise<number> => {
  const [command, ...rest] = args;
  if (command === undefined || command === "--help" || command === "-h") {
    await write(LOOP_HELP);
    return command === undefined ? 2 : 0;
  }
  switch (command) {
    case "justify": {
      const { values, positionals } = parseCliArgs("neuve loop justify", {
        args: rest,
        allowPositionals: true,
        strict: true,
        options: {
          ...SESSION_OPTIONS,
          finding: { type: "string" },
          anchor: { type: "string" },
          side: { type: "string" },
          kind: { type: "string" },
          about: { type: "string" },
          "finding-evidence": { type: "string", multiple: true },
          subject: { type: "string" },
          condition: { type: "string" },
          decision: { type: "string" },
          text: { type: "string" },
          evidence: { type: "string", multiple: true },
        },
      });
      const input = parsed(JustifyInput, {
        range: positionals[0],
        finding: values.finding,
        anchor: values.anchor,
        side: values.side,
        kind: values.kind,
        about: values.about,
        findingEvidence: values["finding-evidence"],
        subject: values.subject,
        condition: values.condition,
        decision: values.decision,
        text: values.text,
        evidence: values.evidence,
      });
      const repository = resolve(values.repo ?? process.cwd());
      const result = await execute(
        justify(repository, input, { override: overrideOf(values.session) }),
      );
      return finish("Disagreement", result, values.json);
    }
    case "reply": {
      const { values, positionals } = parseCliArgs("neuve loop reply", {
        args: rest,
        allowPositionals: true,
        strict: true,
        options: {
          ...SESSION_OPTIONS,
          as: { type: "string" },
          text: { type: "string" },
          evidence: { type: "string", multiple: true },
        },
      });
      const input = parsed(ReplyInput, {
        range: positionals[0],
        disagreementId: positionals[1],
        as: values.as,
        text: values.text,
        evidence: values.evidence,
      });
      const repository = resolve(values.repo ?? process.cwd());
      const result = await execute(
        reply(repository, input, { override: overrideOf(values.session) }),
      );
      return finish("Reply", result, values.json);
    }
    case "settle": {
      const { values, positionals } = parseCliArgs("neuve loop settle", {
        args: rest,
        allowPositionals: true,
        strict: true,
        options: {
          ...SESSION_OPTIONS,
          resolution: { type: "string" },
          reason: { type: "string" },
          evidence: { type: "string", multiple: true },
        },
      });
      const input = parsed(SettleInput, {
        range: positionals[0],
        disagreementId: positionals[1],
        resolution: values.resolution,
        reason: values.reason,
        evidence: values.evidence,
      });
      const repository = resolve(values.repo ?? process.cwd());
      const result = await execute(
        settle(repository, input, { override: overrideOf(values.session) }),
      );
      return finish("Settlement", result, values.json);
    }
    case "decide": {
      const { values, positionals } = parseCliArgs("neuve loop decide", {
        args: rest,
        allowPositionals: true,
        strict: true,
        options: {
          resolution: { type: "string" },
          reason: { type: "string" },
          email: { type: "string" },
          repo: { type: "string" },
        },
      });
      const input = parsed(
        z.strictObject({
          range: Range,
          disagreementId: z.string(),
          resolution: z.enum(["held", "withdrawn"]),
          reason: Text,
        }),
        {
          range: positionals[0],
          disagreementId: positionals[1],
          resolution: values.resolution,
          reason: values.reason,
        },
      );
      const repository = resolve(values.repo ?? process.cwd());
      const email =
        values.email ??
        (
          await Bun.$`git -C ${repository} config user.email`.nothrow().quiet()
        ).stdout
          .toString()
          .trim();
      const name = (
        await Bun.$`git -C ${repository} config user.name`.nothrow().quiet()
      ).stdout
        .toString()
        .trim();
      const result = await execute(
        withStore(repository, "write", (location) =>
          Effect.gen(function* () {
            const caller = yield* Caller.resolveCaller(location, {});
            // Only a call with no agent session around it is a person's: one session, several, an
            // Ace channel whose chat is not named, or a process table that could not be read all refuse.
            if (caller._tag !== "None" || caller.aceChannel !== undefined)
              return yield* new Disagreements.DisagreementRefused({
                message:
                  caller._tag === "Unavailable"
                    ? "A person decides, and Neuve could not check that this call runs outside an agent session. Run it from your own terminal."
                    : "A person decides; this call runs inside an agent session. Tell the person it waits on them and the command to run.",
              });
            return yield* Disagreements.decide({
              repository,
              range: input.range,
              disagreementId: input.disagreementId,
              person: { email, ...(name === "" ? {} : { displayName: name }) },
              resolution: input.resolution,
              reason: input.reason,
              mask: ProofTools.maskText,
            });
          }),
        ),
      );
      await write(
        result.status === "recorded"
          ? `Decision recorded (${result.id}) as ${email}.`
          : `Already recorded (${result.id}); nothing new was written.`,
      );
      return 0;
    }
    case "show":
    case "export": {
      const { values, positionals } = parseCliArgs(`neuve loop ${command}`, {
        args: rest,
        allowPositionals: true,
        strict: true,
        options: { json: { type: "boolean" }, repo: { type: "string" } },
      });
      const range = parsed(Range, positionals[0]);
      const repository = resolve(values.repo ?? process.cwd());
      const rows = await execute(
        withStore(repository, "read", () =>
          Disagreements.list(repository, range),
        ),
      );
      if (command === "export")
        await write(
          JSON.stringify(Disagreements.exportForJudging(rows), null, 2),
        );
      else
        await write(
          values.json === true
            ? JSON.stringify(rows, null, 2)
            : formatRows(rows),
        );
      return 0;
    }
    default:
      throw unknownCommandRefusal(command, "neuve loop", [
        "justify",
        "reply",
        "settle",
        "decide",
        "show",
        "export",
      ]);
  }
};
