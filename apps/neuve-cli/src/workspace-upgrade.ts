import { existsSync, watch } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { CLI_VERSION } from "./cli-version.ts";
import { inspectInstalledAce } from "./installed-ace.ts";
import { ACE_RELEASE_PATH } from "./release-metadata.ts";

/** The installer releases its prefix only after committing the whole release or rolling it back. */
export function watchAceUpgrade(
  prefix: string,
  current: string,
  restart: (version: string) => void,
  signal: AbortSignal,
) {
  const lock = join(prefix, ".install.lock");
  const failed = (error: unknown) =>
    console.error(
      "Could not check the Ace upgrade. Restart the workspace after upgrading.",
      error,
    );
  const check = async () => {
    if (signal.aborted || existsSync(lock)) return;
    const version = (
      await readFile(join(prefix, ACE_RELEASE_PATH, "version"), "utf8")
    ).trim();
    if (version === current) return;
    const next = await inspectInstalledAce(prefix, version);
    if (signal.aborted || existsSync(lock)) return;
    if (next.kind !== "ready")
      throw new Error("The new Ace installation is incomplete.");
    restart(version);
  };
  const changed = () => void check().catch(failed);
  try {
    watch(prefix, { signal, persistent: false }, (_, file) => {
      if (!file || file === ".install.lock") changed();
    }).on("error", failed);
    changed();
  } catch (error) {
    failed(error);
  }
}

/** Keep the foreground terminal, launch arguments and original environment across a clean shutdown. */
export function installedAceRestart(
  args: string[],
  env: NodeJS.ProcessEnv,
  stop: () => void,
  signal: AbortSignal,
) {
  const executable = process.execPath;
  let restart = false;
  watchAceUpgrade(
    dirname(dirname(executable)),
    CLI_VERSION,
    (version) => {
      console.error(`Neuve ${version} is installed. Restarting Ace.`);
      restart = true;
      stop();
    },
    signal,
  );
  return () => {
    if (restart) process.execve!(executable, [executable, ...args], env);
  };
}
