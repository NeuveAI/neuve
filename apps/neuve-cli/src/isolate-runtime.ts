import { existsSync } from "node:fs";
import { findProgram } from "@neuve/runtime";
import { localDocker } from "@neuve/runtime/local-docker";
import {
  containerRuns,
  containerState,
  containerStep,
} from "./apple-container.ts";
import type { SetupStep } from "./setup-steps.ts";
import type { Screen } from "./terminal.ts";

const guide =
  "https://github.com/kata-containers/kata-containers/blob/main/docs/installation.md#use-kata-containers-with-docker";
const reasons = {
  "no-kvm": "KVM is unavailable (/dev/kvm is missing)",
  absent: "Docker Engine's CLI is missing",
  denied: "the current user cannot access local Docker Engine",
  stopped: "the local Docker Engine did not answer",
  "no-kata": "local Docker has no Kata shim registered as kata",
};

/** Registration selects the runtime. The host checks for a separate kernel on each guest boot. */
export function kataState(
  path: string,
  kvm = "/dev/kvm",
): keyof typeof reasons | "ready" {
  if (!existsSync(kvm)) return "no-kvm";
  if (!findProgram(localDocker[0], undefined, path)) return "absent";
  try {
    const result = Bun.spawnSync(
      [...localDocker, "info", "--format", "{{json .Runtimes.kata}}"],
      {
        env: { ...process.env, PATH: path },
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        timeout: 5000,
      },
    );
    if (!result.success)
      return /permission denied/i.test(result.stderr.toString())
        ? "denied"
        : "stopped";
    const runtime = JSON.parse(result.stdout.toString());
    // Docker reports a containerd shim as an object without a runc-compatible executable path.
    return runtime &&
      typeof runtime === "object" &&
      !Array.isArray(runtime) &&
      !("path" in runtime)
      ? "ready"
      : "no-kata";
  } catch {
    return "stopped";
  }
}

export function isolateSteps(
  screen: Screen,
  platform = process.platform,
): SetupStep[] {
  const apple = containerStep(screen);
  if (platform !== "linux") return [apple];
  return [
    { ...apple, dropped: true },
    {
      id: "linux-kata",
      scope: "machine",
      label: "Isolates",
      does: "checks for local Docker with Kata Containers and KVM",
      asks: false,
      async run() {
        const state = kataState(process.env.PATH ?? "");
        await screen.step(
          state === "ready" ? "done" : "skipped",
          "Isolates",
          linuxIsolation(state),
        );
        return "checked";
      },
    },
  ];
}

/** A read-only command never waits for a service to come back. Docker is managed by the host. */
export function isolateState(
  path: string,
  look: boolean,
  platform = process.platform,
  probe = kataState,
  delay = 2000,
) {
  if (platform !== "linux")
    return look ? containerState(path) : containerRuns(path);
  let state = probe(path);
  for (let retry = 0; !look && state === "stopped" && retry < 2; retry++) {
    Bun.sleepSync(delay * 2 ** retry);
    state = probe(path);
  }
  return state;
}

export function linuxIsolation(state: ReturnType<typeof kataState>) {
  return state === "ready"
    ? "Local Docker lists a runtime named kata. The first image build needs Docker Buildx. Ace checks for a separate kernel on every boot."
    : `Chats use host worktrees with your permissions because ${reasons[state]}. For micro-VMs see ${guide}`;
}
