// A portable copy withholds each reasoning string where it is carried, so a reasoning item the
// provider sent with no summary, or a thinking block with no text, must still reconcile with the
// native assistant output and leave no reasoning or continuation behind.
import { captureAuthority } from "./fixture.ts";
import { exportWhileOpen } from "./open-source.ts";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { exportPortableSnapshot } from "@neuve/harness/session-dump";
import { createRouteModels } from "../../../src/pi/providers/agent-route-provider.ts";
import { OPUS_ROUTE, SOL_ROUTE } from "../../../src/route.ts";
import { openCaptureJournal } from "../../../src/pi/capture/journal.ts";
import {
  completed,
  created,
  messageItem,
  openEndpoint,
  reasoningItem,
  sse,
  tokenCommand,
} from "../providers/fixture.ts";

const ENCRYPTED = "synthetic-encrypted-continuation";
const SUMMARY = "synthetic summary text";
const THINKING = "synthetic thinking text";
const SIGNATURE = "synthetic-thinking-signature";
const EMPTY_THINKING_SIGNATURE = "synthetic-empty-thinking-signature";
const OPENAI_PRIVATE = [ENCRYPTED, SUMMARY];
const ANTHROPIC_PRIVATE = [THINKING, SIGNATURE, EMPTY_THINKING_SIGNATURE];

const summarized = (
  index: number,
  id: string,
  parts: ReadonlyArray<string>,
) => [
  {
    type: "response.output_item.added",
    output_index: index,
    item: { type: "reasoning", id, summary: [] },
  },
  {
    type: "response.output_item.done",
    output_index: index,
    item: {
      type: "reasoning",
      id,
      summary: parts.map((text) => ({ type: "summary_text", text })),
      encrypted_content: ENCRYPTED,
    },
  },
];

const openaiFrames = [
  created("portable-reasoning"),
  ...reasoningItem(0, "rs-empty", ENCRYPTED),
  ...summarized(1, "rs-summary", [SUMMARY, SUMMARY]),
  ...summarized(2, "rs-empty-first", ["", SUMMARY]),
  ...messageItem(3, "answer", "final_answer", "ordinary answer"),
  completed("portable-reasoning"),
];

const anthropicThinking = (
  index: number,
  deltas: ReadonlyArray<string>,
  signature: string,
) => [
  {
    type: "content_block_start",
    index,
    content_block: { type: "thinking", thinking: "", signature: "" },
  },
  ...deltas.map((thinking) => ({
    type: "content_block_delta",
    index,
    delta: { type: "thinking_delta", thinking },
  })),
  {
    type: "content_block_delta",
    index,
    delta: { type: "signature_delta", signature },
  },
  { type: "content_block_stop", index },
];

const anthropicFrames = [
  {
    type: "message_start",
    message: {
      id: "portable-reasoning",
      type: "message",
      role: "assistant",
      model: OPUS_ROUTE.model,
      content: [],
      usage: { input_tokens: 3, output_tokens: 1 },
    },
  },
  ...anthropicThinking(0, [], EMPTY_THINKING_SIGNATURE),
  ...anthropicThinking(1, [THINKING, THINKING], SIGNATURE),
  {
    type: "content_block_start",
    index: 2,
    content_block: { type: "text", text: "" },
  },
  {
    type: "content_block_delta",
    index: 2,
    delta: { type: "text_delta", text: "ordinary answer" },
  },
  { type: "content_block_stop", index: 2 },
  {
    type: "message_delta",
    delta: { stop_reason: "end_turn" },
    usage: { output_tokens: 5 },
  },
  { type: "message_stop" },
];

for (const family of ["openai", "anthropic"] as const)
  test(`${family} reasoning with and without text files a portable copy that withholds all of it`, async () => {
    const directory = await mkdtemp(join(tmpdir(), "portable-reasoning-"));
    const runId = `portable-${family}`;
    const endpoint = openEndpoint();
    const variable = "NEUVE_PORTABLE_REASONING_SYNTHETIC_KEY";
    const prior = process.env[variable];
    process.env[variable] = "synthetic-local-key";
    const source = join(directory, "channel");
    const journal = openCaptureJournal(join(source, "capture"), runId);
    using authority = captureAuthority(source);
    const route =
      family === "openai"
        ? SOL_ROUTE
        : { ...OPUS_ROUTE, credentialVariable: variable };
    journal.capture({
      type: "run.start",
      scope: { runId },
      runKind: "coding",
      sourceRevision: "synthetic",
      route: route.provider,
      pricing: family === "openai" ? "subscription" : "metered",
    });
    const database = join(source, "pi.sqlite");
    const harness = await Harness.open(
      await openNodeSqliteStorage(database),
      {
        models: createRouteModels({
          credentialInspection: authority.inspection,
          route,
          runId,
          sessionAffinity: runId,
          ...(family === "openai"
            ? {
                auth: {
                  tokenCommand: tokenCommand(directory, "synthetic-lease").path,
                },
              }
            : {}),
          fetch: endpoint.fetch,
          capture: journal.capture,
        }),
        registry: createRegistry(),
        settings: { retry: { enabled: false }, compaction: { enabled: false } },
      },
      context,
    );
    try {
      const conversation = await harness.root(context, {
        agent: { model: { provider: family, modelId: route.model } },
      });
      journal.capture({
        type: "session.bind",
        scope: { runId, conversationId: conversation.id },
      });
      endpoint.respond(() =>
        sse(family === "openai" ? openaiFrames : anthropicFrames),
      );
      expect(
        (
          await (
            await conversation.submit(
              { type: "input", content: "ordinary input" },
              context,
            )
          ).wait(context)
        ).status,
      ).toBe("done");
      await harness.close(context);
      journal.capture({
        type: "run.end",
        scope: { runId },
        status: "completed",
      });
      journal.close();
      const root = join(directory, "datasets");
      await mkdir(root);
      const retention = { policy: "synthetic portable reasoning" };
      const restricted = await exportWhileOpen({
        credentialInspection: authority.inspection,
        runId,
        journal: journal.directory,
        nativeDatabase: database,
        root,
        retention,
      });
      const contents = async (folder: string) => {
        const objects = join(folder, "objects");
        return (
          await Promise.all(
            (await readdir(objects)).map((name) =>
              readFile(join(objects, name), "utf8"),
            ),
          )
        ).join("\n");
      };
      const sent = family === "openai" ? OPENAI_PRIVATE : ANTHROPIC_PRIVATE;
      const held = await contents(restricted.directory);
      for (const value of sent) expect(held).toContain(value);

      const portable = await exportPortableSnapshot({
        directory: restricted.directory,
        root,
        retention,
      });
      const copy = await contents(portable.directory);
      for (const value of sent) expect(copy).not.toContain(value);
    } finally {
      endpoint.stop();
      await rm(directory, { recursive: true, force: true });
      if (prior === undefined) delete process.env[variable];
      else process.env[variable] = prior;
    }
  }, 60_000);
