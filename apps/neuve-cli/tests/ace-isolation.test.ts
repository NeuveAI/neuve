import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canRunContainer,
  containerRuns,
  containerState,
  containerStep,
} from "../src/apple-container.ts";
import {
  isolateState,
  isolateSteps,
  kataState,
  linuxIsolation,
} from "../src/isolate-runtime.ts";
import { runSteps } from "../src/setup-steps.ts";
import { plainScreen } from "../src/terminal.ts";

const folders: string[] = [];
afterEach(async () => {
  for (const folder of folders.splice(0))
    await rm(folder, { recursive: true, force: true });
});

async function scratch() {
  const folder = await mkdtemp(join(tmpdir(), "ace isolation-"));
  folders.push(folder);
  return folder;
}

/** A PATH holding stand-ins for `names`, and a screen answering `answer` to every question. */
async function surroundings(
  names: ReadonlyArray<string>,
  answer: string | null,
) {
  const bin = await scratch();
  for (const name of names) {
    await writeFile(join(bin, name), "#!/bin/sh\nexit 0\n");
    await chmod(join(bin, name), 0o755);
  }
  let said = "";
  const asked: string[] = [];
  const ran: ReadonlyArray<string>[] = [];
  const screen = plainScreen(
    async (text) => {
      said += text;
    },
    {
      canAsk: true,
      ask: async (question) => {
        asked.push(question);
        return answer;
      },
    },
  );
  const step = containerStep(screen, {
    path: bin,
    supported: true,
    run: async (argv) => {
      ran.push(argv);
      return 0;
    },
  });
  if (step.dropped === true) throw new Error("The step is not dropped.");
  return { bin, step, ran, asked, said: () => said };
}

test("only macOS 26 or later on Apple silicon can run Apple's container, and any other machine leaves the offer out", () => {
  expect(canRunContainer("darwin", "arm64", "25.0.0")).toBe(true);
  expect(canRunContainer("darwin", "arm64", "24.6.0")).toBe(false);
  expect(canRunContainer("darwin", "x64", "25.0.0")).toBe(false);
  expect(canRunContainer("linux", "arm64", "6.8.0")).toBe(false);
  const screen = plainScreen(async () => {});
  expect(containerStep(screen, { supported: false }).leftOut).toBe(
    "Apple's container needs macOS 26 or later on Apple silicon",
  );
});

test("a yes installs Apple's container with Homebrew and starts it with its kernel", async () => {
  const { bin, step, ran, asked } = await surroundings(["brew"], "y");
  expect(await step.run()).toBe("applied");
  expect(asked[0]).toContain(
    "Install Apple's container (brew install container) and start it",
  );
  expect(ran).toEqual([
    [join(bin, "brew"), "install", "container"],
    ["container", "system", "start", "--enable-kernel-install"],
  ]);
});

test("an installed container is started without asking, and a no to the install is recorded so it isn't asked again", async () => {
  const installed = await surroundings(["container"], "n");
  // It asks nothing, so setup without a terminal starts it too.
  expect(installed.step.asks).toBe(false);
  expect(await installed.step.run()).toBe("applied");
  expect(installed.asked).toEqual([]);
  expect(installed.ran).toEqual([
    ["container", "system", "start", "--enable-kernel-install"],
  ]);
  const no = await surroundings(["brew"], "n");
  expect(no.step.asks).toBe(true);
  expect(await no.step.run()).toBe("applied");
  expect(no.ran).toEqual([]);
  expect(no.said()).toContain("chats work in this Mac's folders");
});

test("without Homebrew it names the signed package, and no answer leaves the step for next time", async () => {
  const none = await surroundings([], "y");
  expect(await none.step.run()).toEqual({
    considered:
      "Apple's container isn't installed; its package is at https://github.com/apple/container/releases",
  });
  expect(none.asked).toEqual([]);
  const ended = await surroundings(["brew"], null);
  expect(await ended.step.run()).toBe("skipped");
  expect(ended.ran).toEqual([]);
});

test("a stopped container is started again until it answers, and a state no retry changes is returned at once", async () => {
  const bin = await scratch();
  const kernel = join(bin, "kernel");
  await writeFile(kernel, "");
  const starts = join(bin, "starts");
  // A container that answers only once it has been started `needed` times.
  const container = async (needed: number) => {
    await writeFile(starts, "");
    await writeFile(
      join(bin, "container"),
      `#!/bin/sh\nif [ "$2" = start ]; then printf x >> "${starts}"; exit 1; fi\n[ "$(/usr/bin/wc -c < "${starts}")" -ge ${needed} ]\n`,
    );
    await chmod(join(bin, "container"), 0o755);
  };
  const started = async () => (await Bun.file(starts).text()).length;
  const options = { kernel, supported: true, wait: 1 };

  expect(containerRuns(bin, { ...options, supported: false })).toBe(
    "unsupported",
  );
  expect(containerRuns(bin, options)).toBe("absent");
  await container(0);
  expect(containerRuns(bin, { ...options, kernel: join(bin, "none") })).toBe(
    "no-kernel",
  );
  expect(containerRuns(bin, options)).toBe("ready");
  expect(await started()).toBe(0);
  // A start that fails or runs out of time can pass on the next try.
  await container(2);
  expect(containerRuns(bin, options)).toBe("ready");
  expect(await started()).toBe(2);
  await container(9);
  expect(containerRuns(bin, options)).toBe("stopped");
  expect(await started()).toBe(3);
  // Looking alone starts nothing.
  await container(1);
  expect(containerState(bin, kernel, true)).toBe("stopped");
  expect(await started()).toBe(0);
});

test("a start that runs out of time is ended and tried again, and the container is used once it answers", async () => {
  const bin = await scratch();
  const kernel = join(bin, "kernel");
  await writeFile(kernel, "");
  const starts = join(bin, "starts");
  // Every start hangs; the container answers once `needed` starts have begun.
  const container = async (needed: number) => {
    await writeFile(starts, "");
    await writeFile(
      join(bin, "container"),
      `#!/bin/sh\nif [ "$2" = start ]; then printf x >> "${starts}"; exec /bin/sleep 30; fi\n[ "$(/usr/bin/wc -c < "${starts}")" -ge ${needed} ]\n`,
    );
    await chmod(join(bin, "container"), 0o755);
  };
  const started = async () => (await Bun.file(starts).text()).length;
  const options = { kernel, supported: true, wait: 1, start: 200 };

  await container(2);
  let began = performance.now();
  expect(containerRuns(bin, options)).toBe("ready");
  expect(await started()).toBe(2);
  expect(performance.now() - began).toBeLessThan(5_000);
  await container(9);
  began = performance.now();
  expect(containerRuns(bin, options)).toBe("stopped");
  expect(await started()).toBe(3);
  expect(performance.now() - began).toBeLessThan(5_000);
});

// The workspace chooses where new chats run. Installing Docker alone must never select isolates.
test("Linux needs KVM and a Kata shim on the local engine, even with Docker on PATH", async () => {
  const bin = await scratch();
  const kvm = join(bin, "kvm");
  expect(kataState(bin, kvm)).toBe("no-kvm");
  await writeFile(kvm, "");
  expect(kataState(bin, kvm)).toBe("absent");
  const probe = async (result: string) => {
    await writeFile(
      join(bin, "docker"),
      `#!/bin/sh
[ "$*" = '--host=unix:///var/run/docker.sock info --format {{json .Runtimes.kata}}' ] || exit 1
${result}
`,
      { mode: 0o755 },
    );
    return kataState(bin, kvm);
  };
  expect(await probe("exit 1")).toBe("stopped");
  expect(await probe("echo permission denied >&2; exit 1")).toBe("denied");
  expect(await probe("echo null")).toBe("no-kata");
  expect(await probe(`echo '{"path":"runc"}'`)).toBe("no-kata");
  expect(await probe("echo '[]'")).toBe("no-kata");
  expect(await probe("echo '{}'")).toBe("ready");
  expect(linuxIsolation("no-kata")).toContain("host worktrees");
});

test("only a lasting decision retries a stopped Docker service before leaving isolates", () => {
  let attempts = 0;
  const probe = () =>
    ++attempts === 3 ? ("ready" as const) : ("stopped" as const);
  expect(isolateState("", true, "linux", probe, 0)).toBe("stopped");
  expect(attempts).toBe(1);
  attempts = 0;
  expect(isolateState("", false, "linux", probe, 0)).toBe("ready");
  expect(attempts).toBe(3);
  attempts = 0;
  expect(
    isolateState(
      "",
      false,
      "linux",
      () => {
        attempts++;
        return "no-kata";
      },
      0,
    ),
  ).toBe("no-kata");
  expect(attempts).toBe(1);
});

test("Linux upgrade replaces the skipped Apple offer with a non-privileged Kata check once", async () => {
  const root = await scratch();
  const record = join(root, "steps.json");
  await writeFile(
    record,
    JSON.stringify({
      schemaVersion: 1,
      steps: {
        "apple-container": {
          appliedAt: "2026-12-01",
          by: "0.3.21",
          outcome: "considered",
        },
      },
    }),
  );
  const screen = plainScreen(async () => {});
  const upgrade = () =>
    runSteps({
      steps: isolateSteps(screen, "linux"),
      record,
      mode: "upgrade",
      where: "this machine",
      version: "0.4.0",
      screen,
    });
  expect((await upgrade()).changed).toEqual(["apple-container", "linux-kata"]);
  expect((await Bun.file(record).json()).steps["linux-kata"].outcome).toBe(
    "checked",
  );
  expect((await upgrade()).changed).toEqual([]);
});

test.skipIf(
  process.platform !== "linux" || process.env.NEUVE_TEST_MICROVM !== "1",
)("the workspace recognizes the local Kata registration", () => {
  expect(isolateState(process.env.PATH ?? "", true)).toBe("ready");
});
