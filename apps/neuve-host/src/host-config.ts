import { existsSync, lstatSync, mkdirSync, realpathSync, statSync } from "node:fs";
import { dirname, isAbsolute, join } from "node:path";

import { z } from "zod";

import { ModelRefSchema } from "@ace/channel/parse";
import { Identity, Starter } from "@neuve/records-core/capture";

import type { Listing } from "./catalog";
import { secretName } from "./plugin-manifest";

/** An absolute directory that already exists, by its real path; nothing is created here. */
const directory = (name: string) =>
	z.string().refine(isAbsolute, `The host's ${name} must be an absolute path`).transform(
		(value, context) => {
			try {
				const real = realpathSync(value);
				if (statSync(real).isDirectory()) return real;
				context.issues.push({ code: "custom", message: `${value} is not a directory`, input: value });
			} catch {
				context.issues.push({ code: "custom", message: `${value} does not exist`, input: value });
			}
			return z.NEVER;
		},
	);

export function inside(path: string, dir: string): boolean {
	return path === dir || path.startsWith(dir.endsWith("/") ? dir : `${dir}/`);
}

export const LanesDirectory = directory("lanes");
export const separateDirectories = (first: string, second: string) =>
	!inside(first, second) && !inside(second, first);

const MISSING_ISOLATES = "A hosted workspace requires a VM runtime and its isolates directory";

/**
 * What a host and its channel workers run with. Every path comes from the validated storage
 * profile (scripts/pi-storage.ts); the host has no default location and creates neither root.
 */
export const HostConfigSchema = z.strictObject({
	/** Captured by the launcher and carried unchanged into workers. */
	build: z.strictObject({
		version: z.string().optional(),
		release: z.boolean().optional(),
		commit: z.string().optional(),
	}).optional(),
	/** Existing directory on the validated state volume: catalog, channel stores, logs, token. */
	home: directory("home"),
	app: directory("app").optional(),
	channelScope: z.enum(["local", "tailnet"]).default("local"),
	/** This service owns shared channels and never runs a chat on the host. */
	hosted: z.boolean().optional(),
	/** Acceleration for a Linux service that runs its own per-chat VMs. */
	guestRuntime: z.literal("kvm").optional(),
	/** The already validated storage-profile volume; project admission cannot cross it. */
	volume: directory("volume").optional(),
	/** Default clone destination parent from the validated storage profile. */
	projects: directory("projects").optional(),
	/** Existing directory under the validated worktrees root: `<lanes>/<channel id>/<lane>`. */
	lanes: LanesDirectory,
	/** The owner's author name, which every request the host relays is stamped with. */
	user: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._@-]*$/).refine(
		(user) => !user.startsWith("agent@"),
		"The host's user can't be an agent's author name",
	),
	/** Loopback port for the gateway; 0 picks a free one. */
	port: z.int().min(0).max(65_535),
	/** HTTPS port for the tailnet; 0 selects a free listener independently. */
	webPort: z.int().min(0).max(65_535).optional(),
	/**
	 * The complete environment for workers, terminals, and Git: `spawnEnvironment(storage, env)`,
	 * without Git's repository-local variables, an inherited Ace chat, or a workspace project override.
	 */
	environment: z.record(z.string(), z.string()).transform((environment) =>
		Object.fromEntries(Object.entries(environment).filter(([name]) =>
			!Starter.GIT_LOCAL.has(name) && name !== Identity.ACE_CHAT_VARIABLE && name !== "NEUVE_WORKSPACE_PROJECT"
		))
	),
	/** The command that runs `runWorker`; the channel ID is appended. */
	worker: z.tuple([z.string().min(1)], z.string().min(1)),
	/** The workspace fallback for a chat with no explicit choice or saved default. */
	model: ModelRefSchema.optional(),
	thinkingLevel: z.enum(["low", "medium", "high"]).optional(),
	/**
	 * Where isolates keep their mirrors, image recipe, server and clone lists. Set when the host's
	 * VM runtime is available, and then every chat's file and shell calls run only in its isolate.
	 */
	isolates: directory("isolates").optional(),
	/** The skills the `neuve` command carries, listed to agents after every installed skill. */
	skills: directory("skills").optional(),
	/** Native close, including any injected finalization, before the host reports failure. */
	workerCloseTimeoutMs: z.int().positive().default(10_000),
}).refine(
	({ home, lanes }) => separateDirectories(home, lanes),
	"The host's home and lanes directories must be separate",
).refine(
	({ hosted, isolates }) => !hosted || !!isolates,
	MISSING_ISOLATES,
).refine(
	({ hosted, guestRuntime }) => !guestRuntime || (!!hosted && process.platform === "linux"),
	"Selecting guest acceleration requires a hosted Linux workspace",
).refine(
	({ hosted, home, skills }) => !hosted || !skills || skills === join(home, "skills"),
	"Hosted workspaces can mount only their bundled skills",
);

export type HostConfig = z.output<typeof HostConfigSchema>;

/** The variable a host passes its configuration to channel workers in; it holds no secrets. */
export const CONFIG_VARIABLE = "NEUVE_HOST_CONFIG";

/** Set once per process, by `startHost` or `runWorker`, before any module reads it. */
export const config = {} as HostConfig;

/** Only the host's default lanes directory belongs to Neuve. Never recreate the volume above it. */
export function ensureDefaultLanes(root = config.lanes) {
	if (!root || root !== config.lanes || existsSync(root)) return;
	if (lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`Reconnect the lanes folder at ${root}.`);
	if (!existsSync(dirname(root)) || realpathSync(dirname(root)) !== dirname(root)) throw new Error(`Reconnect the lanes folder at ${dirname(root)}.`);
	try { mkdirSync(root, { mode: 0o700 }); }
	catch (error) { if (!existsSync(root)) throw error; }
}

/** A legacy hosted channel delegates authority to another service, even if it once used isolates. */
export function isolatedRecord(record: Listing): boolean {
	return record.isolated === true && record.hosted === undefined && record.compute === undefined && record.moving === undefined;
}

export function requireHostedIsolation(record: Listing): void {
	if (config.hosted && (!config.isolates || !isolatedRecord(record))) {
		throw new Error("Hosted work requires an isolated channel owned by this service");
	}
}

import { config as ace } from "./config";
const originalApp = ace.app;
const originalWebPort = ace.webPort;
import { configureRuntime, runtimeHooks } from "./runtime-hooks";

export function workspaceSettingsEnvironment(home: string, environment: NodeJS.ProcessEnv = {}) {
	return {
		ACE_CONFIG_HOME: environment.ACE_CONFIG_HOME || join(home, "settings"),
		ACE_KEYCHAIN_SERVICE: environment.ACE_KEYCHAIN_SERVICE || `neuve-${home}`,
	};
}

/** Parses a host configuration at its boundary, the root entry or a worker's environment. */
export function configure(value: unknown): HostConfig {
	const parsed = HostConfigSchema.safeParse(value);
	if (!parsed.success) throw new Error(`Invalid host configuration\n${z.prettifyError(parsed.error)}`);
	for (const key of Object.keys(config)) Reflect.deleteProperty(config, key);
	configureRuntime({workerCloseTimeoutMs: parsed.data.workerCloseTimeoutMs});
	const { ACE_CONFIG_HOME: settings, ACE_KEYCHAIN_SERVICE: keychain } = workspaceSettingsEnvironment(parsed.data.home, parsed.data.environment);
	Object.assign(ace, { app: parsed.data.app || originalApp, settings, keychain, home: parsed.data.home, user: parsed.data.user, port: parsed.data.port, webPort: parsed.data.webPort ?? originalWebPort, worker: parsed.data.worker });
	for (const name of Starter.GIT_LOCAL) delete process.env[name];
	delete process.env[Identity.ACE_CHAT_VARIABLE];
	process.env[CONFIG_VARIABLE] = JSON.stringify({...parsed.data, environment: publicEnvironment(parsed.data.environment)});
	process.env.ACE_HOME = parsed.data.home;
	process.env.ACE_CONFIG_HOME = ace.settings;
	process.env.ACE_KEYCHAIN_SERVICE = ace.keychain;
	process.env.ACE_USER = parsed.data.user;
	process.env.ACE_PORT = String(parsed.data.port);
	return Object.assign(config, {...parsed.data, environment: publicEnvironment(parsed.data.environment)});
}

/**
 * Settles whether isolates run before the acts that depend on it for good: making a channel, and
 * starting the worker or tearing down the isolates of one made in them, left or not. A host settles it when it
 * starts; a command without one has only looked, and is asked here, so that no other command waits
 * for a stopped container.
 */
export function settleIsolates(): void {
	if (config.isolates) return;
	if (config.hosted) throw new Error(MISSING_ISOLATES);
	const isolates = runtimeHooks().isolates?.();
	if (!isolates) return;
	config.isolates = isolates;
	process.env[CONFIG_VARIABLE] = JSON.stringify(config);
}

function publicEnvironment(environment: Record<string, string>): Record<string, string> {
	return Object.fromEntries(Object.entries(environment).filter(([name]) => !secretName(name) && name !== CONFIG_VARIABLE));
}

/** A validated managed entry joins the same catalog scope before the original CLI executes. */
export async function bindConfiguredCatalog(options?: {scope: "automatic"}): Promise<void> {
	configureRuntime({
		modelAvailability: () => config.model ? [config.model] : [],
		onFork: async (source, child) => (await import("./fork-origin")).forkOrigin(source, child),
	});
	const catalog = await import("./catalog");
	if (options?.scope === "automatic") {
		config.channelScope = catalog.tailnet ? "tailnet" : "local";
		process.env[CONFIG_VARIABLE] = JSON.stringify(config);
	}
	catalog.bind({home: config.home, user: config.user, local: config.channelScope === "local"});
}
