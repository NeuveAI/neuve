// Why: `neuve loop` is how agents and a person record a disagreement, and the MCP tools are how a
// sandboxed agent does. This runs the real command entry in a Git repository with its own store:
// the conversation through to a person's decision, what `show` and `export` print from it, that a
// bug disputed without a citation and a decision from a process owning agent sessions are refused, and that
// the MCP server offers the three agent tools and answers them as the commands do.
import { afterAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import {
  Ancestry,
  Identity,
  Log,
  Sessions,
  mintUlid,
  storeLocationIn,
} from "@neuve/records-core";
import { markSetUp } from "./fixtures/set-up.ts";
import { execute, withStore } from "../src/records-cli";

const roots: Array<string> = [];
afterAll(() => {
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@example.com",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@example.com",
  NEUVE_SESSION: "",
  CLAUDE_CODE_SESSION_ID: "",
  CODEX_THREAD_ID: "",
  NEUVE_ACE_CHAT: "",
};

const git = (root: string, ...args: Array<string>) => {
  const result = Bun.spawnSync(["git", "-C", root, ...args], { env: ENV });
  if (result.exitCode !== 0) throw new Error(result.stderr.toString());
  return result.stdout.toString().trim();
};

const neuve = (root: string, ...args: Array<string>) => {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "../src/cli.ts"),
      ...args,
      "--repo",
      root,
    ],
    { env: ENV, cwd: root },
  );
  return {
    code: result.exitCode,
    out: result.stdout.toString(),
    err: result.stderr.toString(),
  };
};

const fixture = async () => {
  const root = mkdtempSync(join(tmpdir(), "neuve-loop-"));
  roots.push(root);
  git(root, "init", "-q", "-b", "main");
  writeFileSync(join(root, "README.md"), "x\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "base");
  git(root, "checkout", "-q", "-b", "work");
  writeFileSync(
    join(root, "share.ts"),
    "export function revoke(id) {\n  const link = find(id)\n  db.delete(link.row)\n  return ok()\n}\n",
  );
  writeFileSync(
    join(root, "decisions.md"),
    "# Decisions\n\nA review would rather miss something than make something up.\n",
  );
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "revoke");
  git(root, "config", "user.email", "owner@example.com");
  await markSetUp(root);
  // The reviewer's verdict turn, as background capture records its end.
  await execute(
    withStore(
      root,
      "create",
      Log.append([
        {
          id: mintUlid(),
          kind: "turn.ended@1",
          idempotencyKey: `turn:${mintUlid()}`,
          actor: Identity.agentFingerprint({
            harness: "claude-code",
            sessionId: "reviewer",
          }),
          occurredAt: "2026-01-01T00:00:00.000Z",
          attribution: { sessionId: "reviewer", turnKey: "verdict" },
          payload: { harness: "claude-code" },
        },
      ]),
    ),
  );
  return root;
};

const idOf = (out: string) => /\(([0-9A-HJKMNP-TV-Z]{26})\)/.exec(out)?.[1];

/** A disagreement opened by the implementer and sent to a person by the reviewer; its id. */
const sentToPerson = (root: string) => {
  const opened = neuve(
    root,
    "loop",
    "justify",
    "main..work",
    "--finding",
    "Nothing checks the link is refused after revoke.",
    "--anchor",
    "share.ts:3",
    "--subject",
    "decision",
    "--decision",
    "decisions.md:3",
    "--text",
    "find() reads the same table the delete writes.",
    "--evidence",
    "share.ts:2-3",
    "--session",
    "claude-code:implementer",
  );
  const id = idOf(opened.out)!;
  const sent = neuve(
    root,
    "loop",
    "settle",
    "main..work",
    id,
    "--resolution",
    "sent-to-person",
    "--reason",
    "The scope does not say whether a test must try the old link.",
    "--session",
    "claude-code:reviewer",
  );
  expect(sent.out).toContain("Settlement recorded (");
  return id;
};

test("neuve loop records a disagreement through to a person's decision, and shows and exports it", async () => {
  const root = await fixture();
  const bare = neuve(
    root,
    "loop",
    "justify",
    "main..work",
    "--finding",
    "Nothing checks the link is refused after revoke.",
    "--anchor",
    "share.ts:3",
    "--subject",
    "bug",
    "--text",
    "It is refused.",
    "--session",
    "claude-code:implementer",
  );
  expect(bare.code).not.toBe(0);
  expect(bare.out + bare.err).toContain(
    "a justification cites code lines, a condition or a decision",
  );

  const opened = neuve(
    root,
    "loop",
    "justify",
    "main..work",
    "--finding",
    "Nothing checks the link is refused after revoke.",
    "--anchor",
    "share.ts:3",
    "--subject",
    "decision",
    "--decision",
    "decisions.md:3",
    "--text",
    "find() reads the same table the delete writes.",
    "--evidence",
    "share.ts:2-3",
    "--session",
    "claude-code:implementer",
  );
  expect(opened.out).toContain("Disagreement recorded (");
  const id = idOf(opened.out)!;

  const replied = neuve(
    root,
    "loop",
    "reply",
    "main..work",
    id,
    "--as",
    "reviewer",
    "--text",
    "Nothing in a test tries the old link.",
    "--evidence",
    "decision:decisions.md:3",
    "--session",
    "claude-code:reviewer",
  );
  expect(replied.out).toContain("Reply recorded (");

  const sent = neuve(
    root,
    "loop",
    "settle",
    "main..work",
    id,
    "--resolution",
    "sent-to-person",
    "--reason",
    "The scope does not say whether a test must try the old link.",
    "--session",
    "claude-code:reviewer",
  );
  expect(sent.out).toContain("Settlement recorded (");

  const waiting = neuve(root, "loop", "show", "main..work");
  expect(waiting.code).toBe(0);
  expect(waiting.out).toContain("WAITING ON A PERSON");
  expect(waiting.out).toContain(
    'decisions.md:3 "A review would rather miss something than make something up."',
  );

  const decided = neuve(
    root,
    "loop",
    "decide",
    "main..work",
    id,
    "--resolution",
    "held",
    "--reason",
    "The finding stands.",
  );
  expect(decided.out).toContain("Decision recorded (");
  expect(decided.out).toContain("owner@example.com");

  const shown = JSON.parse(
    neuve(root, "loop", "show", "main..work", "--json").out,
  );
  expect(shown[0]).toMatchObject({
    disagreementId: id,
    resolution: "held",
    settledBy: "person",
  });
  expect(shown[0].opened.sessionId).toBe("implementer");
  expect(shown[0].replies[0].sessionId).toBe("reviewer");

  const exported = neuve(root, "loop", "export", "main..work").out;
  const judged = JSON.parse(exported);
  expect(judged[0].replies[0].text).toBe(
    "Nothing in a test tries the old link.",
  );
  expect(exported).not.toContain("sent-to-person");
  expect(exported).not.toContain("The finding stands.");
  expect(exported).not.toContain("sessionId");
}, 60_000);

test("neuve loop decide is refused when its process owns agent sessions, even two it cannot choose between", async () => {
  const root = await fixture();
  const id = sentToPerson(root);
  const decide = () =>
    neuve(
      root,
      "loop",
      "decide",
      "main..work",
      id,
      "--resolution",
      "held",
      "--reason",
      "It stands.",
    );
  const before = await execute(withStore(root, "read", Log.history({})));
  // This test's process is the command's parent: two live sessions owned by it are ambiguous.
  const row = Ancestry.snapshotProcesses()?.get(process.pid);
  if (row === undefined)
    throw new Error("the process table can't be read here");
  for (const sessionId of ["first", "second"])
    await execute(
      withStore(
        root,
        "write",
        Sessions.writeSession(storeLocationIn(join(root, ".git")), {
          version: 1,
          harness: "claude-code",
          sessionId,
          actorId: Identity.agentFingerprint({
            harness: "claude-code",
            sessionId,
          }),
          owner: Ancestry.identityOf(row),
        }),
      ),
    );
  const refused = decide();
  expect(refused.code).not.toBe(0);
  expect(refused.err).toContain("runs inside an agent session");
  expect(await execute(withStore(root, "read", Log.history({})))).toHaveLength(
    before.length,
  );
});

test("neuve loop decide is refused inside an Ace channel even when its chat is not named", async () => {
  const root = await fixture();
  const id = sentToPerson(root);
  const row = Ancestry.snapshotProcesses()?.get(process.pid);
  if (row === undefined)
    throw new Error("the process table can't be read here");
  await execute(
    withStore(
      root,
      "write",
      Sessions.writeSession(storeLocationIn(join(root, ".git")), {
        version: 1,
        harness: Identity.ACE_CHANNEL_HARNESS,
        sessionId: "channel",
        actorId: Identity.agentFingerprint({
          harness: Identity.ACE_CHANNEL_HARNESS,
          sessionId: "channel",
        }),
        owner: Ancestry.identityOf(row),
      }),
    ),
  );
  const before = await execute(withStore(root, "read", Log.history({})));
  // ENV leaves the chat variable unset, so no chat of the channel is named.
  const refused = neuve(
    root,
    "loop",
    "decide",
    "main..work",
    id,
    "--resolution",
    "held",
    "--reason",
    "It stands.",
  );
  expect(refused.code).not.toBe(0);
  expect(refused.err).toContain("runs inside an agent session");
  expect(await execute(withStore(root, "read", Log.history({})))).toHaveLength(
    before.length,
  );
});

test("the MCP server offers the loop tools and answers them as the commands do", async () => {
  const root = await fixture();
  const server = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "../src/cli.ts"),
      "mcp",
      "--repo",
      root,
    ],
    {
      env: ENV,
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      signal: AbortSignal.timeout(30_000),
    },
  );
  const replies = createInterface({ input: Readable.from(server.stdout) })[
    Symbol.asyncIterator
  ]();
  const receive = async () =>
    JSON.parse((await replies.next()).value ?? "null");
  const send = (message: object) =>
    server.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  try {
    send({
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "loop-test", version: "1" },
      },
    });
    await receive();
    send({ method: "notifications/initialized" });
    send({ id: 2, method: "tools/list" });
    const tools = (await receive()).result.tools.map(
      (tool: { name: string }) => tool.name,
    );
    expect(tools).toEqual(
      expect.arrayContaining(["loop_justify", "loop_reply", "loop_settle"]),
    );
    const call = async (id: number, name: string, args: object) => {
      send({
        id,
        method: "tools/call",
        params: { name, arguments: args },
      });
      return (await receive()).result.content[0].text as string;
    };
    // A cite that names no line is refused before anything is resolved.
    expect(
      await call(3, "loop_justify", {
        range: "main..work",
        finding: "Nothing checks the link is refused.",
        anchor: "share.ts:3",
        subject: "bug",
        text: "It is refused.",
        evidence: ["share.ts"],
      }),
    ).toContain("a cite is <path>:<line>");
    // A well-formed call from no agent session is answered, and nothing is written.
    expect(
      await call(4, "loop_justify", {
        range: "main..work",
        finding: "Nothing checks the link is refused.",
        anchor: "share.ts:3",
        subject: "bug",
        text: "It is refused.",
        evidence: ["share.ts:2"],
      }),
    ).toContain("Not recorded: this call is not tied to one agent session");
  } finally {
    server.stdin.end();
    server.kill();
  }
  const written = await execute(
    withStore(
      root,
      "read",
      Log.history({ kind: "review.disagreement-recorded@1" }),
    ),
  );
  expect(written).toHaveLength(0);
}, 60_000);
