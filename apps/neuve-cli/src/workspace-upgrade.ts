import { config as native } from "@ace/host/config";
import { existsSync, watch } from "node:fs";
import { dirname, join } from "node:path";
import { CLI_VERSION } from "./cli-version.ts";
import { inspectInstalledAce } from "./installed-ace.ts";

/** Check this installation only after the installer has committed or rolled back all its files. */
export function watchAceUpgrade(
  prefix: string,
  current: string,
  restart: (version: string) => void,
  signal?: AbortSignal,
) {
  const lock = join(prefix, ".install.lock");
  const failed = (error: unknown) => {
    if (!signal?.aborted)
      console.error(
        "Could not check the Ace upgrade. Restart the workspace after upgrading.",
        error,
      );
  };
  const check = async () => {
    if (signal?.aborted || existsSync(lock)) return;
    const next = await inspectInstalledAce(prefix);
    if (signal?.aborted || existsSync(lock)) return;
    if (next.kind !== "ready")
      throw new Error("The new Ace installation is incomplete.");
    if (next.version !== current) restart(next.version);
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

/** Replace the foreground process only once its normal shutdown has completed successfully. */
export function restartOnAceUpgrade(
  args: string[],
  restart: (replace: (environment?: NodeJS.ProcessEnv) => never) => void,
  env?: NodeJS.ProcessEnv,
  signal?: AbortSignal,
) {
  const executable = process.execPath;
  // The tailnet HTTPS listener binds independently of the local coding app.
  if (env && native.webPort !== undefined)
    env.ACE_WEB_PORT = String(native.webPort);
  watchAceUpgrade(
    dirname(dirname(executable)),
    CLI_VERSION,
    (version) => {
      restart((environment = env ?? process.env) => {
        console.error(`Neuve ${version} is installed. Restarting Ace.`);
        return process.execve!(executable, [executable, ...args], environment);
      });
    },
    signal,
  );
}
