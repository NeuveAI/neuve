import { strict as assert } from "node:assert";
import { homedir } from "node:os";
import { join } from "node:path";
import { Option } from "effect";
import { Log, readData } from "@neuve/records-core";
import { PipelineConfig } from "@neuve/harness/config";
import { execute, withStore } from "../../src/records-cli.ts";
import { requestRangeReview } from "../../src/review-cli.ts";
import { writeSetting } from "../../src/settings-file.ts";
import { nativeReviewCallbacks } from "../../src/workspace-native-review.ts";
import { workspaceReviewSettings } from "../../src/workspace-review-settings.ts";

const [, , root, base, head] = Bun.argv;
assert(root && base && head);
const home = join(root, "home");
assert.equal(homedir(), home);
const project = join(root, "repo");
const callbacks = nativeReviewCallbacks(
  async () => "http://127.0.0.1:4040/",
  async (path) => path,
  async () => {},
);
const handoff = {
  project,
  cwd: project,
  base,
  head,
  channel: "fixture",
  chat: 0,
  origin: {
    kind: "channel" as const,
    host: "fixture",
    channel: "fixture",
    chat: 0,
    items: [],
  },
  externalSources: [],
};
const prepare = async () => ({
  ...(await callbacks.reviewPrepare(handoff)),
  target: { kind: "project-branch" as const },
  handoff,
});
const off = await prepare();
await workspaceReviewSettings(
  { key: "review.hybridSearch", value: true },
  home,
);
await workspaceReviewSettings({ key: "review.deadline", value: 15 }, home);
const on = await prepare();
const pending = await prepare();
const submit = async (prepared: typeof on) => {
  const result = await callbacks.reviewSubmit(prepared, async () => {});
  assert.equal(result.kind, "review");
  const { event } = Option.getOrThrow(
    await execute(withStore(project, "read", Log.get(prepared.requestId))),
  );
  assert.equal(event.kind, "review.requested@1");
  return readData(PipelineConfig, event.payload.pipeline.config);
};
assert.equal((await submit(off)).hybridSearch, undefined);
const cli = await requestRangeReview(project, `${base}..${head}`);
await workspaceReviewSettings(
  { key: "review.hybridSearch", value: false },
  home,
);
const saved = await submit(on);
assert.deepEqual(saved, cli.request.config);
assert.equal(saved.hybridSearch?.prepared.length, 1);
assert.equal(saved.budgets.lifetimeMs, 15 * 60_000);
await writeSetting("search.hybrid.python", "/unavailable", home);
assert.deepEqual(await submit(on), saved);
await assert.rejects(submit(pending), (error) => {
  assert.match(String(error), /check search.hybrid/);
  assert.doesNotMatch(String(error), /\/unavailable/);
  return true;
});
