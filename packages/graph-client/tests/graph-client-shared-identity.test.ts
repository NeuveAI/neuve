// Count engine invocations and hash reads at the public inspection boundary.
import { afterEach, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runGraphInspection, type GraphCommandReceipt } from "../src/index.ts";
import {
  fakeExecutable,
  fixtureRepository,
  removeRoots,
  request,
  roots,
  run,
  waitForFile,
} from "./graph-client-support.ts";

afterEach(removeRoots);

async function engine(mode = "reported-build-identity") {
  const executable = await fakeExecutable(mode);
  const source = await Bun.file(executable).text();
  await Bun.write(
    executable,
    source.replace(
      'if (command === "version") {',
      `
if (command === "version" || command === "capabilities") {
  appendFileSync(controlRoot + "/facts-calls", command + "\\n");
  if (command === "version") {
    writeFileSync(controlRoot + "/facts-started", "started");
    await wait("facts-release");
  }
}
if (command === "version") {`,
    ),
  );
  return { executable, root: dirname(executable) };
}

async function paired(
  mode = "reported-build-identity",
  {
    cancelHolder = false,
    cancelAll = false,
    onTemporaryView,
  }: {
    cancelHolder?: boolean;
    cancelAll?: boolean;
    onTemporaryView?: (caller: 0 | 1, path: string) => void;
  } = {},
) {
  const repository = await fixtureRepository();
  const { executable, root } = await engine(mode);
  const receipts: GraphCommandReceipt[][] = [[], []];
  const views = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const controllers = [new AbortController(), new AbortController()];
  const inspect = (index: 0 | 1) =>
    runGraphInspection(
      request(executable, repository.root, repository.first, false),
      {
        reuseIdentity: true,
        signal: controllers[index]!.signal,
        emit: async () => {},
        onTemporaryView: ({ path }) => onTemporaryView?.(index, path),
        onCommand: (receipt) => {
          receipts[index]!.push(receipt);
          if (receipt.stage === "worktree_add") views[index]!.resolve();
        },
      },
    );
  const first = inspect(0);
  // Attach rejection handlers before cancellation can reject either inspection.
  const firstResult = Promise.allSettled([first]);
  await waitForFile(join(root, "facts-started"));
  const second = inspect(1);
  const secondResult = Promise.allSettled([second]);
  await views[1]!.promise;
  // Both worktree commands have settled; drain their continuations into the shared run.
  await new Promise<void>((resolve) => setImmediate(resolve));
  if (cancelHolder || cancelAll) controllers[0]!.abort();
  if (cancelAll) controllers[1]!.abort();
  await Bun.write(join(root, "facts-release"), "go");
  const results = [...(await firstResult), ...(await secondResult)];
  const retry = () =>
    runGraphInspection(
      request(executable, repository.root, repository.first, false),
      { reuseIdentity: true, emit: async () => {} },
    );
  return { results, receipts, repository, root, inspect, retry };
}

test("cold inspections share version/capabilities, joiners omit those receipts", async () => {
  const { results, receipts, root, inspect } = await paired();
  expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
  expect(await Bun.file(join(root, "facts-calls")).text()).toBe(
    "version\ncapabilities\n",
  );
  expect(
    receipts[0]!
      .filter((r) => ["version", "capabilities"].includes(r.stage))
      .map((r) => r.stage),
  ).toEqual(["version", "capabilities"]);
  expect(
    receipts[1]!.filter((r) => ["version", "capabilities"].includes(r.stage)),
  ).toEqual([]);
  await inspect(1);
  expect(await Bun.file(join(root, "facts-calls")).text()).toBe(
    "version\ncapabilities\n",
  );
}, 60000);

test.each(["bad-build-identity", "malformed-capabilities"])(
  "provider validation failure %s reaches all callers and is retryable",
  async (mode) => {
    const { results, root, inspect } = await paired(mode);
    expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
    if (results[0]?.status === "rejected" && results[1]?.status === "rejected")
      expect(results[0].reason).toBe(results[1].reason);
    await expect(inspect(1)).rejects.toThrow();
    const calls = (await Bun.file(join(root, "facts-calls")).text())
      .trim()
      .split("\n");
    expect(calls.filter((c) => c === "version")).toHaveLength(2);
    expect(calls.filter((c) => c === "capabilities")).toHaveLength(
      mode === "bad-build-identity" ? 0 : 2,
    );
  },
  60000,
);

test("overlapping worktree removals preserve the shared capabilities error", async () => {
  const wrapperRoot = await fs.promises.mkdtemp(join(tmpdir(), "neuve-git-"));
  roots.push(wrapperRoot);
  const git = join(wrapperRoot, "git");
  const realGit = Bun.which("git");
  if (realGit === null) throw new Error("Git is required for this test.");
  const viewFiles = [
    join(wrapperRoot, "first-view"),
    join(wrapperRoot, "second-view"),
  ] as const;
  const firstRemoved = join(wrapperRoot, "first-registration-removed");
  run(["mkfifo", firstRemoved], wrapperRoot);
  await Bun.write(
    git,
    `#!${process.execPath}
import { existsSync, readFileSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const args = process.argv.slice(2);
const realGit = () => Bun.spawnSync([${JSON.stringify(realGit)}, ...args], {
  stdin: "inherit", stdout: "inherit", stderr: "inherit",
}).exitCode ?? 1;
const [command, action] = args.slice(args.indexOf("-C") + 2);
// A removal whose view is already gone is the retry, which nothing crosses.
if (command !== "worktree" || action !== "remove" || !existsSync(args.at(-1))) process.exit(realGit());

const [firstView, secondView] = ${JSON.stringify(viewFiles)}.map((file) => readFileSync(file, "utf8"));
const firstRemoved = ${JSON.stringify(firstRemoved)};
const view = args.at(-1);
if (view !== firstView && view !== secondView) process.exit(realGit());
setTimeout(() => {
  console.error("Timed out waiting for the other worktree removal.");
  process.exit(1);
}, 10_000).unref();

if (view === secondView) {
  const removedRegistration = await readFile(firstRemoved, "utf8");
  if (!removedRegistration) throw new Error("The first worktree registration was not removed.");
  console.error("fatal: Invalid path '" + removedRegistration + "': No such file or directory");
  process.exit(128);
}

const pointer = readFileSync(join(firstView, ".git"), "utf8").trimEnd();
const gitdir = /^gitdir: (.+)$/.exec(pointer)?.[1];
if (gitdir === undefined) throw new Error("Missing first worktree's Git pointer.");
const registration = resolve(firstView, gitdir);
if (!existsSync(registration)) throw new Error("Missing first worktree's registration before removal.");
// Opening the FIFO for writing blocks until the second removal opens it for reading.
const gate = await open(firstRemoved, "w");
const exitCode = realGit();
try {
  if (exitCode === 0 && !existsSync(registration)) await gate.writeFile(registration);
} finally {
  await gate.close();
}
process.exit(exitCode);
`,
  );
  await fs.promises.chmod(git, 0o755);

  const previousPath = process.env.PATH;
  process.env.PATH = `${wrapperRoot}:${previousPath ?? ""}`;
  const pair = await paired("malformed-capabilities", {
    onTemporaryView: (caller, path) =>
      fs.writeFileSync(viewFiles[caller], path),
  }).finally(() => {
    if (previousPath === undefined) delete process.env.PATH;
    else process.env.PATH = previousPath;
  });

  expect(await Bun.file(join(pair.root, "facts-calls")).text()).toBe(
    "version\ncapabilities\n",
  );
  const removals = pair.receipts.map((receipts) =>
    receipts.find(({ stage }) => stage === "worktree_remove"),
  );
  expect(removals[0]?.exitCode).toBe(0);
  expect(removals[1]).toMatchObject({
    exitCode: 128,
    stderr: expect.stringMatching(
      /^fatal: Invalid path '.+': No such file or directory\n$/,
    ),
  });
  for (const file of viewFiles) {
    expect(fs.existsSync(await Bun.file(file).text())).toBe(false);
  }
  expect(
    run([realGit, "worktree", "list", "--porcelain"], pair.repository.root)
      .split("\n")
      .filter((line) => line.startsWith("worktree ")),
  ).toEqual([`worktree ${fs.realpathSync(pair.repository.root)}`]);

  const [first, second] = pair.results;
  if (first?.status !== "rejected" || second?.status !== "rejected") {
    throw new Error("Expected both Graph inspections to reject.");
  }
  expect(first.reason).toBe(second.reason);
  expect(first.reason).toBeInstanceOf(Error);
  expect(first.reason).not.toBeInstanceOf(AggregateError);
  expect(first.reason).toHaveProperty(
    "message",
    "Neuve Graph capabilities.schema_version must be compatible with 1.x.",
  );
}, 60000);

test("cancelling the holder preserves a live subscriber's provider commands", async () => {
  const { results, root } = await paired("reported-build-identity", {
    cancelHolder: true,
  });
  expect(results.map((r) => r.status)).toEqual(["rejected", "fulfilled"]);
  expect(await Bun.file(join(root, "facts-calls")).text()).toBe(
    "version\ncapabilities\n",
  );
}, 60000);

test("cancelling every subscriber stops the provider run and permits a later claim", async () => {
  const { results, root, retry } = await paired("reported-build-identity", {
    cancelAll: true,
  });
  expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
  expect(await Bun.file(join(root, "facts-calls")).text()).toBe("version\n");
  await retry();
  expect(await Bun.file(join(root, "facts-calls")).text()).toBe(
    "version\nversion\ncapabilities\n",
  );
}, 60000);

test("concurrent cold inspections hash each configured file identity once", async () => {
  const repository = await fixtureRepository();
  const executable = await fakeExecutable("reported-build-identity");
  const reads = spyOn(fs, "createReadStream");
  try {
    const inspect = () =>
      runGraphInspection(
        request(executable, repository.root, repository.first, false),
        { reuseIdentity: true, emit: async () => {} },
      );
    await Promise.all([inspect(), inspect()]);
    expect(
      reads.mock.calls.filter(([path]) => path === executable),
    ).toHaveLength(1);
    // A changed executable gets a different identity and must be hashed again.
    fs.appendFileSync(executable, "\n// changed identity\n");
    await inspect();
    expect(
      reads.mock.calls.filter(([path]) => path === executable),
    ).toHaveLength(2);
  } finally {
    reads.mockRestore();
  }
}, 60000);

// One held build must not claim another build's version/capabilities request.
test("different executable digests run provider commands independently", async () => {
  const repository = await fixtureRepository();
  const a = await engine();
  const b = await engine();
  let firstSettled = false;
  const inspect = (executable: string) =>
    runGraphInspection(
      request(executable, repository.root, repository.first, false),
      { reuseIdentity: true, emit: async () => {} },
    );
  const first = inspect(a.executable).finally(() => {
    firstSettled = true;
  });
  const firstResult = Promise.allSettled([first]);
  await waitForFile(join(a.root, "facts-started"));
  const second = inspect(b.executable);
  const secondResult = Promise.allSettled([second]);
  await waitForFile(join(b.root, "facts-started"));
  await Bun.write(join(b.root, "facts-release"), "go");
  expect((await secondResult).map((r) => r.status)).toEqual(["fulfilled"]);
  expect(firstSettled).toBe(false);
  await Bun.write(join(a.root, "facts-release"), "go");
  expect((await firstResult).map((r) => r.status)).toEqual(["fulfilled"]);
  for (const { root } of [a, b])
    expect(await Bun.file(join(root, "facts-calls")).text()).toBe(
      "version\ncapabilities\n",
    );
}, 60000);
