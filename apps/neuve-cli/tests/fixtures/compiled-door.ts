import { $ } from "bun";
import assert from "node:assert/strict";
import { join } from "node:path";
import { pushCommand, receivePush } from "../../../neuve-host/src/door.ts";

const root = process.argv[2]!;
const clone = join(root, "clone");
const repository = join(root, "door.git");
const chat = "chat-1";

async function push(argv: string[]) {
  const pusher = Bun.spawn(argv, {
    cwd: clone,
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  await receivePush({
    repository,
    chat,
    stream: { output: pusher.stdout, input: pusher.stdin },
  });
  const stderr = await new Response(pusher.stderr).text();
  return { status: await pusher.exited, stderr };
}

await $`git init --quiet --initial-branch=main ${clone}`;
await $`git -C ${clone} commit --quiet --allow-empty -m first`;
const head = (await $`git -C ${clone} rev-parse HEAD`.text()).trim();
const accepted = await push(pushCommand(chat));
assert.equal(accepted.status, 0, accepted.stderr);
const refused = await push(pushCommand("chat-2"));
assert.notEqual(refused.status, 0);
assert.ok(
  refused.stderr.includes(
    "The door takes no push to refs/neuve/agents/chat-2.",
  ),
  refused.stderr,
);
const refs = await $`git -C ${repository} show-ref`.text();
assert.equal(refs.trim(), `${head} refs/neuve/agents/chat-1`);
