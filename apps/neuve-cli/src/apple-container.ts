/**
 * Apple's container, which runs each chat's work in its own isolate. Whether it works on this Mac
 * when the workspace starts decides whether chats run in isolates; without it, by the person's
 * choice or because the Mac can't run it, chats work in the Mac's folders. Setup and its upgrade
 * offer to install and start it once per machine.
 */
import { existsSync } from "node:fs";
import { homedir, release } from "node:os";
import { join } from "node:path";
import { findProgram } from "@neuve/runtime";
import type { SetupStep, StepResult } from "./setup-steps.ts";
import type { Screen } from "./terminal.ts";

const RELEASES = "https://github.com/apple/container/releases";

/** Runs `argv` and says whether it exited 0; a program that can't be started counts as failed. */
const succeeds = (
  argv: ReadonlyArray<string>,
  path: string,
  timeout = 10_000,
) => {
  try {
    return Bun.spawnSync([...argv], {
      env: { ...process.env, PATH: path },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      timeout,
    }).success;
  } catch {
    return false;
  }
};

/** Apple's container needs macOS 26 or later (Darwin 25) on Apple silicon. */
export const canRunContainer = (
  platform = process.platform,
  arch = process.arch,
  darwin = release(),
) =>
  platform === "darwin" &&
  arch === "arm64" &&
  Number(darwin.split(".")[0]) >= 25;

/** The default kernel a VM boots, where Apple's container keeps it by default; setup installs it. */
const KERNEL = join(
  homedir(),
  "Library/Application Support/com.apple.container/kernels/default.kernel-arm64",
);

/**
 * Where Apple's container stands on this Mac. `unsupported`, `absent` and `no-kernel` wait for the
 * person: another Mac, an install, or setup. `stopped` is the only one that can pass by itself: it
 * is installed and set up but doesn't answer, as after a restart or while it is still starting.
 */
export type ContainerState =
  "ready" | "unsupported" | "absent" | "no-kernel" | "stopped";

export const containerState = (
  path = process.env["PATH"] ?? "",
  kernel = KERNEL,
  supported = canRunContainer(),
): ContainerState =>
  !supported
    ? "unsupported"
    : findProgram("container", undefined, path) === undefined
      ? "absent"
      : !existsSync(kernel)
        ? "no-kernel"
        : succeeds(["container", "system", "status"], path)
          ? "ready"
          : "stopped";

/** Whether Apple's container can boot a VM on this Mac now: it answers, and its default kernel is there. */
export const containerAnswers = (
  path = process.env["PATH"] ?? "",
  kernel = KERNEL,
) => containerState(path, kernel) === "ready";

/**
 * How many times a stopped container is started, how long each start may take, and the wait before
 * the second; each later wait doubles. Together they stay well inside the time a workspace's start
 * is given, and a start still running when its time is up is found by the next check.
 */
const STARTS = 3;
const START = 20_000;
const WAIT = 2_000;

/**
 * Where Apple's container stands once a stopped one has been started: chats run in isolates only
 * when it is `ready`. A stopped one is started up to three times with a doubling wait between, since
 * a start can fail or run out of time and pass on the next try; any other state is returned at once,
 * since no retry changes it. The default kernel is never installed here, since that downloads it;
 * setup does.
 */
export const containerRuns = (
  path = process.env["PATH"] ?? "",
  options: {
    readonly kernel?: string;
    readonly supported?: boolean;
    readonly wait?: number;
    readonly start?: number;
  } = {},
): ContainerState => {
  const state = () => containerState(path, options.kernel, options.supported);
  let found = state();
  for (let tries = 0; found === "stopped" && tries < STARTS; tries++) {
    if (tries) Bun.sleepSync((options.wait ?? WAIT) * 2 ** (tries - 1));
    succeeds(
      ["container", "system", "start", "--disable-kernel-install"],
      path,
      options.start ?? START,
    );
    found = state();
  }
  return found;
};

/** What the offer runs, with the person's terminal; the exit code. */
type Run = (argv: ReadonlyArray<string>) => Promise<number>;

const inherit: Run = async (argv) => {
  try {
    return await Bun.spawn([...argv], {
      stdio: ["inherit", "inherit", "inherit"],
    }).exited;
  } catch {
    return 127;
  }
};

/**
 * Setup's machine step for Apple's container, with its default kernel. At a terminal it asks to
 * install it with Homebrew and start it; one already installed is started without asking, since
 * installing it was the person's choice. A no is recorded, so it is not asked again;
 * without Homebrew it names the signed package to install. On a machine that can't run it the step
 * is left out, recorded with the reason, so every machine's record knows it.
 */
export const containerStep = (
  screen: Screen,
  options: {
    readonly path?: string;
    readonly run?: Run;
    readonly supported?: boolean;
    readonly answers?: () => boolean;
  } = {},
): SetupStep => {
  const path = options.path ?? process.env["PATH"] ?? "";
  const run = options.run ?? inherit;
  const start = ["container", "system", "start", "--enable-kernel-install"];
  const installed = findProgram("container", undefined, path) !== undefined;
  return {
    id: "apple-container",
    scope: "machine",
    label: "Isolates",
    does: "offers to install and start Apple's container, which runs each chat's work in its own isolate",
    command: "neuve setup",
    // Starting one already installed asks nothing, so setup without a terminal does it too.
    asks: !installed,
    ...((options.supported ?? canRunContainer())
      ? {}
      : {
          leftOut: "Apple's container needs macOS 26 or later on Apple silicon",
        }),
    done: async () => (options.answers ?? (() => containerAnswers(path)))(),
    run: async (): Promise<StepResult> => {
      const brew = findProgram("brew", undefined, path);
      if (!installed && brew === undefined) {
        await screen.step(
          "needs",
          "Isolates",
          `Apple's container isn't installed; its signed package is at ${RELEASES}. Then run`,
          start.join(" "),
        );
        return {
          considered: `Apple's container isn't installed; its package is at ${RELEASES}`,
        };
      }
      const install = [brew ?? "brew", "install", "container"];
      // Having installed it is the person's choice, so an installed one is only started.
      const yes =
        installed ||
        (await screen.confirm(
          "Install Apple's container (brew install container) and start it, so each chat works in its own isolate? Without it, chats work in this Mac's folders.",
        ));
      if (yes === undefined) return "skipped";
      if (!yes) {
        await screen.step(
          "skipped",
          "Isolates",
          "chats work in this Mac's folders",
        );
        return "applied";
      }
      for (const argv of installed ? [start] : [install, start]) {
        const code = await run(argv);
        if (code !== 0) {
          await screen.step(
            "failed",
            "Isolates",
            `${argv.join(" ")} exited ${code}; to try again`,
            "neuve setup",
          );
          return "skipped";
        }
      }
      await screen.step("done", "Isolates", "Apple's container started");
      return "applied";
    },
  };
};
