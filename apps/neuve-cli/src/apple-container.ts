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

/** Whether Apple's container can boot a VM on this Mac now: it answers, and its default kernel is there. */
export const containerAnswers = (
  path = process.env["PATH"] ?? "",
  kernel = KERNEL,
) =>
  canRunContainer() &&
  existsSync(kernel) &&
  succeeds(["container", "system", "status"], path);

/**
 * Whether chats run in isolates: Apple's container can boot a VM, after starting it when it is
 * installed but stopped, as after a restart; having installed it is the person's choice. The
 * default kernel is never installed here, since that downloads it; setup does.
 */
export const containerRuns = (path = process.env["PATH"] ?? "") => {
  if (
    !canRunContainer() ||
    findProgram("container", undefined, path) === undefined
  )
    return false;
  if (containerAnswers(path)) return true;
  succeeds(
    ["container", "system", "start", "--disable-kernel-install"],
    path,
    60_000,
  );
  return containerAnswers(path);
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
