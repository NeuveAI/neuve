import { CliFailure } from "@neuve/runtime/failure";
import { lstat, readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { CLI_VERSION } from "./cli-version.ts";
import { ACE_RELEASE_PATH, releaseSchema } from "./release-metadata.ts";
import { quote } from "./shell-quote.ts";

/** Inspect the optional part only when the release record says it was installed. */
export const inspectInstalledAce = async (
  prefix: string,
  expected?: string,
) => {
  const metadata = await Bun.file(join(prefix, "lib/neuve/release.json"))
    .json()
    .catch(() => undefined);
  const release = releaseSchema.safeParse(metadata);
  if (!release.success || !release.data.files.includes(ACE_RELEASE_PATH))
    return { kind: "absent" } as const;
  const version = expected ?? release.data.version;
  const directory = join(prefix, ACE_RELEASE_PATH);
  const app = join(directory, "app");
  const ready = await (async () => {
    if (release.data.version !== version) return false;
    if (
      !(await lstat(directory)).isDirectory() ||
      !(await lstat(app)).isDirectory()
    )
      return false;
    return (
      (await lstat(join(app, "index.html"))).isFile() &&
      (await lstat(join(directory, "version"))).isFile() &&
      (await readFile(join(directory, "version"), "utf8")) === `${version}\n`
    );
  })().catch(() => false);
  return ready
    ? ({ kind: "ready", app, version } as const)
    : ({ kind: "incomplete", directory } as const);
};

export const aceInstallCommand = async (prefix: string, version: string) => {
  const standard = join(homedir(), ".neuve");
  const defaultPrefix = await realpath(standard).catch(() => standard);
  return `curl -fsSL https://neuve.ai/install.sh | sh -s -- --with ace --version ${quote(version)}${prefix === defaultPrefix ? "" : ` --prefix ${quote(prefix)}`}`;
};

export const requireInstalledAce = async () => {
  const prefix = resolve(dirname(await realpath(process.execPath)), "..");
  const ace = await inspectInstalledAce(prefix, CLI_VERSION);
  if (ace.kind !== "ready")
    throw new CliFailure(
      "refused",
      "workspace_ace_unavailable",
      `${ace.kind === "absent" ? "This install does not include Ace's coding app." : `The installed Ace app at ${ace.directory} is incomplete or from another version.`}\n${await aceInstallCommand(prefix, CLI_VERSION)}${ace.kind === "incomplete" ? " --force" : ""}`,
    );
  return ace.app;
};
