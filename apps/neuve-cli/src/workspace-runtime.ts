import { CLI_VERSION, RELEASE_BUILD } from "./cli-version";
import { isolateState, linuxIsolation } from "./isolate-runtime.ts";
import { requireInstalledAce } from "./installed-ace.ts";
import { restartOnAceUpgrade } from "./workspace-upgrade.ts";
import { CliFailure } from "@neuve/runtime/failure";
import {
  readFile,
  rename,
  writeFile,
  realpath,
  rm,
  stat,
} from "node:fs/promises";
import { mkdirSync } from "node:fs";
import chromeDevToolsLicense from "../../neuve-host/plugins/chrome-devtools/LICENSE.txt" with { type: "text" };
import chromeDevToolsSkill from "../../neuve-host/plugins/chrome-devtools/skills/chrome-devtools/SKILL.md" with { type: "text" };
import { join, resolve } from "node:path";
import { z } from "zod";
import { config as native } from "@ace/host/config";
import { settingsRoute, type AnyRouteConfig } from "@neuve/harness/coding";
import { Starter } from "@neuve/records-core/capture";
import { configureRuntime } from "@ace/host/runtime-hooks";
import { workspaceNativeSources } from "./workspace-native-sources.ts";
import { routeCodingDefaults } from "./workspace-models.ts";
import { writeSkillShare } from "./skill-bundle.ts";
import { findSkillSource } from "./skills-cli.ts";
import {
  HostConfigSchema,
  configure,
  bindConfiguredCatalog,
  type HostConfig,
} from "@ace/host/host-config";
import {
  localWorkspaceRoot,
  readStorageProfile,
  StorageProfile,
  spawnEnvironment,
  validateStorageProfile,
  prepareStorage,
  type ValidatedStorage,
} from "../../../scripts/pi-storage.ts";

const RECEIPT = "workspace-runtime.json";
const bundledWorker = [process.execPath, "workspace", "worker"];

export function useWorkspaceProject(): void {
  const project = process.env.NEUVE_WORKSPACE_PROJECT;
  if (!project) return;
  // Consumed here, so channels and workers this command starts keep their own folders.
  delete process.env.NEUVE_WORKSPACE_PROJECT;
  for (const key of Starter.GIT_LOCAL) delete process.env[key];
  process.chdir(project);
}

export function requireWorkspaceBun(executable: string): void {
  let version = "unreadable";
  try {
    const runtime = Bun.spawnSync([executable, "--version"]);
    version = runtime.stdout.toString().trim() || "unreadable";
    // Older Bun can hang Vite's probe; 1.4.4 is the version the checks run on.
    if (runtime.success && version === "1.4.4") return;
  } catch {}
  throw new CliFailure(
    "refused",
    "workspace_bun_version",
    `The workspace requires Bun 1.4.4. ${executable} reported ${JSON.stringify(version)}. Install it with curl -fsSL https://bun.com/install | bash -s bun-v1.4.4.`,
  );
}

const RuntimeReceipt = z.strictObject({
  version: z.literal(1),
  source: z.string().min(1).optional(),
  profile: StorageProfile,
  settings: z.string().min(1),
  keychain: z.string().min(1),
  appUrl: z.url().optional(),
  configuration: z
    .record(z.string(), z.unknown())
    .refine(
      (value) => !Object.hasOwn(value, "environment"),
      "A public workspace receipt cannot contain an environment",
    ),
});

export async function writeWorkspaceRuntime(
  profile: StorageProfile,
  source: string | undefined,
  configuration: HostConfig,
  appUrl?: string,
): Promise<void> {
  const { environment: _environment, ...publicConfiguration } =
    HostConfigSchema.parse(configuration);
  const path = join(configuration.home, RECEIPT);
  const temporary = `${path}.${process.pid}.tmp`;
  try {
    await writeFile(
      temporary,
      JSON.stringify(
        RuntimeReceipt.parse({
          version: 1,
          profile,
          ...(source === undefined ? {} : { source }),
          settings: native.settings,
          keychain: native.keychain,
          appUrl,
          configuration: publicConfiguration,
        }),
      ),
      { mode: 0o600 },
    );
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

/** A personal restart must never reconnect to a shared worker or open its saved channels. */
export function workspaceDirectories(
  storage: Pick<ValidatedStorage, "paths">,
  hosted = false,
) {
  const home = join(
    storage.paths.state,
    hosted ? "neuve-hosted" : "neuve-host",
  );
  const lanes = join(
    storage.paths.worktrees,
    hosted ? "neuve-hosted-lanes" : "neuve-lanes",
  );
  for (const directory of [home, lanes, join(storage.paths.captures, "coding")])
    mkdirSync(directory, { recursive: true, mode: 0o700 });
  return { home, lanes };
}

/** Where the host keeps its isolates' mirrors, image recipe, server and clone lists. */
function isolatesDirectory(home: string) {
  const directory = join(home, "isolates");
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  return directory;
}

/**
 * The isolates' folder when a local VM runtime is available. Only a workspace start or a
 * command deciding where a channel works waits for a stopped service.
 */
function isolatesOn(
  path: string,
  home: string,
  look = false,
  again = "Restart the workspace to try again.",
) {
  const container = isolateState(path, look);
  if ((container === "stopped" || container === "denied") && !look)
    process.stderr.write(
      process.platform === "linux"
        ? `${linuxIsolation(container)} ${again}\n`
        : `Apple's container is installed but did not start when tried again, so chats work in this Mac's folders. ${again}\n`,
    );
  return container === "ready" ? isolatesDirectory(home) : undefined;
}

function hostedIsolates(home: string) {
  const root = isolatesDirectory(home);
  if (
    process.platform !== "linux" ||
    !Bun.spawnSync(
      [
        "/usr/bin/python3",
        "-I",
        "/opt/neuve/guest/guest.py",
        root,
        "kvm",
        "check",
      ],
      { stdin: "ignore", stdout: "ignore", stderr: "ignore", timeout: 10000 },
    ).success
  )
    throw new Error("The hosted sandbox image or KVM device is unavailable.");
  return root;
}

export function workspaceConfiguration(
  input: {
    storage: ValidatedStorage;
    environment: Record<string, string>;
    profile: StorageProfile;
    source?: string;
    user: string;
    port: number;
    app?: string;
    /** Only looks at the local runtime; the caller starts a stopped one again when a channel's place depends on it. */
    look?: boolean;
  } & (
    | { route: AnyRouteConfig; hosted?: never }
    | {
        hosted: {
          guestRuntime: HostConfig["guestRuntime"];
        };
        route?: never;
      }
  ),
): HostConfig {
  const { home, lanes } = workspaceDirectories(input.storage, !!input.hosted);
  const bundled = Bun.main.startsWith("/$bunfs/");
  const source = input.source;
  if (!bundled && source === undefined)
    throw new Error("A source workspace requires its checkout.");
  const command = bundled
    ? bundledWorker
    : [
        process.execPath,
        ...Starter.sourceRunFlags(),
        join(source ?? "", "apps/neuve-cli/src/workspace-worker.ts"),
      ];
  // A bundled worker uses the executable's code, regardless of the source checkout.
  const provenance =
    bundled || source === undefined
      ? undefined
      : Bun.spawnSync(["git", "-C", source, "rev-parse", "HEAD"], {
          env: input.environment,
          timeout: 2000,
        });
  const commit = provenance?.success
    ? provenance.stdout.toString().trim()
    : undefined;
  const environment = { ...input.environment };
  delete environment.NEUVE_WORKSPACE_SOURCE;
  const isolates = input.hosted?.guestRuntime
    ? hostedIsolates(home)
    : isolatesOn(input.environment.PATH ?? "", home, input.look);
  return HostConfigSchema.parse({
    build: {
      version: CLI_VERSION,
      release: RELEASE_BUILD,
      ...(commit ? { commit } : {}),
    },
    ...(input.app === undefined ? {} : { app: input.app }),
    home,
    lanes,
    ...(input.storage.volume === undefined
      ? {}
      : { volume: input.storage.volume.mountPoint }),
    projects: resolve(input.storage.paths.canonicalClone, ".."),
    user: input.user,
    port: input.port,
    ...(input.environment.ACE_WEB_PORT
      ? { webPort: Number(input.environment.ACE_WEB_PORT) }
      : input.port === 0
        ? { webPort: 0 }
        : {}),
    ...(isolates === undefined ? {} : { isolates }),
    ...(input.hosted
      ? {
          hosted: true,
          guestRuntime: input.hosted.guestRuntime,
        }
      : routeCodingDefaults(input.route)),
    workerCloseTimeoutMs: 130_000,
    worker: command,
    environment: {
      ...environment,
      NEUVE_WORKSPACE_PROFILE: JSON.stringify(input.profile),
      ...(source === undefined ? {} : { NEUVE_WORKSPACE_SOURCE: source }),
    },
  });
}

/**
 * Writes Ace's carried skills into the host's home on launch.
 */
export async function writeCarriedSkill(
  home: string,
): Promise<{ skills?: string }> {
  const carried = await findSkillSource();
  const skills = join(home, "skills");
  await rm(skills, { recursive: true, force: true });
  if (carried.found)
    await writeSkillShare({ bundle: carried.bundle, shareDirectory: skills });
  const devtools = join(skills, "chrome-devtools");
  mkdirSync(devtools, { recursive: true });
  await Promise.all([
    writeFile(join(devtools, "SKILL.md"), chromeDevToolsSkill),
    writeFile(join(devtools, "LICENSE"), chromeDevToolsLicense),
  ]);
  return { skills };
}

async function activateWorkspaceCli(
  profile: StorageProfile,
  source: string | undefined,
  configuration: HostConfig,
  serve: readonly string[] | undefined,
  fresh: boolean,
  storage: ValidatedStorage,
) {
  const local = serve?.includes("--loopback");
  if (serve && RELEASE_BUILD && source === undefined) {
    const env = { ...process.env };
    configureRuntime({
      onUpgrade(restart) {
        const flags = serve.map((arg, index) => {
          if (serve[index - 1] === "--port") return String(native.port);
          if (arg.startsWith("--port=")) return `--port=${native.port}`;
          return arg;
        });
        restartOnAceUpgrade(["ace", ...flags], restart, env);
      },
    });
  }
  const managed = configure({
    ...configuration,
    ...(serve ? await writeCarriedSkill(configuration.home) : {}),
    ...(local ? { channelScope: "local" } : {}),
  });
  await bindConfiguredCatalog(
    fresh && !local ? { scope: "automatic" } : undefined,
  );
  configureRuntime({
    nativeSources: workspaceNativeSources(storage),
    listening(port) {
      const final = configure({ ...managed, port });
      return writeWorkspaceRuntime(profile, source, final);
    },
  });
}

/** Configure the original CLI before its catalog and worker command capture process state. */
export async function configureWorkspaceCli(
  args: readonly string[],
  command = args[0],
): Promise<boolean> {
  if (RELEASE_BUILD && command === "open") native.command = "neuve ace";
  const checkout = RELEASE_BUILD
    ? undefined
    : await realpath(resolve(import.meta.dirname, "../../.."));
  const serve = command === "serve" ? args : undefined;
  const configuredHome = process.env.ACE_HOME;
  const initial =
    configuredHome !== undefined
      ? undefined
      : process.env.NEUVE_WORKSPACE_PROFILE
        ? StorageProfile.parse(JSON.parse(process.env.NEUVE_WORKSPACE_PROFILE))
        : checkout === undefined
          ? undefined
          : await readStorageProfile(checkout);
  const home =
    configuredHome ??
    join(
      initial?.paths.state ?? join(localWorkspaceRoot(), "state"),
      "neuve-host",
    );
  let text: string;
  try {
    text = await readFile(join(home, RECEIPT), "utf8");
  } catch (error) {
    if (!(error instanceof Error && "code" in error && error.code === "ENOENT"))
      throw error;
    if (configuredHome !== undefined && checkout !== undefined) return false;
    const app =
      checkout === undefined ? await requireInstalledAce() : undefined;
    const profile =
      initial ?? (await readStorageProfile(process.cwd(), "local"));
    const storage = await prepareStorage(
      await validateStorageProfile(
        profile,
        checkout === undefined ? {} : { checkout },
      ),
    );
    const environment = spawnEnvironment(storage, process.env);
    // Only `serve` starts a workspace; any other command waits for a stopped container only if it
    // makes a channel, starts an isolated channel's worker or tears its isolates down.
    const look = !serve;
    const configuration = workspaceConfiguration({
      storage,
      profile,
      ...(checkout === undefined ? {} : { source: checkout }),
      ...(app === undefined ? {} : { app }),
      environment,
      user: process.env.USER ?? process.env.LOGNAME ?? "",
      port: 4140,
      route: settingsRoute(),
      look,
    });
    await activateWorkspaceCli(
      profile,
      checkout,
      configuration,
      serve,
      true,
      storage,
    );
    if (look) {
      let settled: { isolates: string | undefined } | undefined;
      configureRuntime({
        isolates: () =>
          (settled ??= {
            isolates: isolatesOn(
              environment.PATH ?? "",
              configuration.home,
              false,
              "The next command tries again.",
            ),
          }).isolates,
      });
    }
    return true;
  }
  const receipt = RuntimeReceipt.parse(JSON.parse(text));
  const source =
    receipt.source === undefined ? undefined : await realpath(receipt.source);
  if (checkout !== undefined && source !== checkout)
    throw new CliFailure(
      "refused",
      "workspace_checkout_mismatch",
      source === undefined
        ? "The workspace runs from an installed release."
        : `The workspace runs from ${JSON.stringify(source)}.`,
      command === "serve" || source === undefined
        ? undefined
        : [
            {
              argv: ["bun", "--cwd", source, "ace", ...args],
              when: "To run the same Ace command from the active checkout",
            },
          ],
    );
  const app = source === undefined ? await requireInstalledAce() : undefined;
  const storage = await validateStorageProfile(
    receipt.profile,
    source === undefined ? {} : { checkout: source },
  );
  const environment = spawnEnvironment(storage, process.env);
  delete environment.NEUVE_WORKSPACE_SOURCE;
  const configuration = HostConfigSchema.parse({
    ...receipt.configuration,
    ...(app === undefined ? {} : { app }),
    // Only the new server takes ownership. A client keeps using the host's recorded worker.
    ...(serve &&
      app && {
        worker: bundledWorker,
        ...(native.webPort !== undefined && { webPort: native.webPort }),
        build: { version: CLI_VERSION, release: true },
      }),
    environment: {
      ...environment,
      ACE_CONFIG_HOME: receipt.settings,
      ACE_KEYCHAIN_SERVICE: receipt.keychain,
      NEUVE_WORKSPACE_PROFILE: JSON.stringify(receipt.profile),
      ...(source === undefined ? {} : { NEUVE_WORKSPACE_SOURCE: source }),
    },
  });
  const workerUnavailable = () =>
    new CliFailure(
      "refused",
      "workspace_worker_unavailable",
      "The workspace worker executable or its source is unavailable.",
    );
  const workerFile = (path: string) =>
    stat(path).catch((error: unknown) => {
      if (error instanceof Error && "code" in error && error.code === "ENOENT")
        throw workerUnavailable();
      throw error;
    });
  const [executable, ...workerArgs] = configuration.worker;
  if (!(await workerFile(executable)).isFile()) throw workerUnavailable();
  for (const argument of workerArgs)
    if (argument.startsWith("/") && argument.endsWith(".ts"))
      await workerFile(argument);
  if (configuration.home !== (await realpath(home)))
    throw new CliFailure(
      "refused",
      "workspace_home_mismatch",
      "The workspace runtime receipt belongs to another home.",
    );
  if (!serve && receipt.appUrl !== undefined) native.appUrl = receipt.appUrl;
  await activateWorkspaceCli(
    receipt.profile,
    source,
    configuration,
    serve,
    false,
    storage,
  );
  return true;
}
