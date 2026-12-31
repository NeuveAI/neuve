import { Database } from "bun:sqlite";
import { randomBytes } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";

import { channelNameFromPrefix, type Metadata, type ModelRef, type Options, type PlanSummary, type RunEnd, type Said, validateName } from "@ace/channel";
import { gitArgs } from "@ace/channel/git";
import { Starter } from "@neuve/records-core/capture";
import type { GitHubExternalRef } from "@neuve/records-schema";

import { config } from "./config";
import { config as host, inside, isolatedRecord, settleIsolates } from "./host-config";
import { lanePreferences, vmPreferences } from "./preferences";
import { identity } from "./tailnet";

export type Listing = {
	version: 2;
	id: string;
	name: string;
	/** The prefix chosen at creation remains fixed after a rename. */
	prefix: string;
	/** Whether the initial name was chosen deliberately rather than randomly. */
	named: boolean;
	/** A listing projection; pi's metadata document is authoritative once the channel opens. */
	summary?: string;
	revision?: number;
	owner: string;
	/**
	 * The tailnet the channel was created on, by MagicDNS suffix. Records from before tailnets were
	 * recorded have none; they stay on disk but no host lists them.
	 */
	tailnet?: string;
	/** A library host-local channel, separate from every tailnet. */
	local?: true;
	/** On a shared host this is the local library account, while owner is the verified creator. */
	localOwner?: string;
	project: string;
	/** The lanes root chosen at creation; older channels use the host's configured root. */
	lanes?: string;
	/** True runs in a sandbox. False records a move that retires both draft refs. Older moves and host-only channels omit it. */
	isolated?: boolean;
	/** Runs without the sandbox the person had switched on, since the host had no runtime for it. */
	unsandboxed?: true;
	/** An external VM store belongs to the channel until its last guest is removed. */
	vmStore?: string;
	model?: ModelRef;
	/** Only a starting worktree created by the host can be removed and restored. */
	lane?: Options["lane"];
	/** Verified host checkouts, including older named lanes that need to return after cleanup. */
	chatLanes?: Record<string, { path: string; branch: string; base: string }>;
	created: number;
	/** GitHub items supplied at creation, independent of later review associations. */
	items?: GitHubExternalRef[];
	/** When the transcript last grew; channels from older builds have none until they next do. */
	active?: number;
	/** Rebuildable live-run projection, not history; valid only while its source is connected. */
	busy?: boolean;
	plans?: PlanSummary;
	/** The latest invoked run's end, a hint for its author's attention; pi keeps the run itself. */
	ran?: RunEnd;
	/** The latest message, a hint for teammates' attention like `ran`. */
	said?: { at: number; author: string };
	/** Messages that @mentioned each name since this record began counting; never reset. */
	mentions?: Record<string, number>;
	archived?: boolean;
	/** Base URL of the service hosting the channel; this host serves its workspace unless `compute`. */
	hosted?: string;
	/** The hosting service is a cloud compute service, whose own container serves the workspace. */
	compute?: true;
	/**
	 * The compute workspace has no container: it was created stopped or stopped since. Only this
	 * host's own start and stop change it; records before #426 omit it even when stopped.
	 */
	stopped?: true;
	/**
	 * A move in progress fences the channel: no worker starts and no client connects until the
	 * move finishes or is resolved. `digest` names the snapshot an outbound move tried to activate.
	 */
	moving?: { to: string; digest?: string };
};

export let home = config.home;
let root = join(home, "channels");
let local = false;
let hostedProject: string | undefined;

/**
 * The local human, named by their Tailscale login so they are the same participant on every
 * host. Without Tailscale the host is single-user and the OS account name stands in.
 */
const current = identity();
export let user = config.user || current.login || userInfo().username;

/** Rebind an owned library host; the process's actual tailnet identity stays unchanged. */
export function bind(value: {home: string; user: string; local: boolean; hostedProject?: string}): void {
	home = value.home;
	root = join(home, "channels");
	user = value.user;
	local = value.local;
	hostedProject = value.hostedProject;
}

/**
 * Channels belong to the tailnet they were created on, and a host shows only its own tailnet's.
 * Like `user`, it is fixed when the process starts; without Tailscale the host has no channels.
 */
export const tailnet = current.tailnet;

export function dir(id: string): string {
	return join(root, id);
}

export function paths(channel: string | Pick<Listing, "id" | "lanes">) {
	const id = typeof channel === "string" ? channel : channel.id;
	const base = dir(id);
	const record = join(base, "channel.json");
	return {
		base,
		record,
		storage: join(base, "channel.sqlite"),
		plans: join(base, "plans"),
		socket: join(base, "channel.sock"),
		pid: join(base, "worker.pid"),
		lock: join(base, "worker.lock"),
		log: join(base, "worker.log"),
		/** Undefined when neither the channel nor the host names a lanes folder: the channel has no lanes. */
		get lanes(): string | undefined {
			const saved = typeof channel === "string" ? (existsSync(record) ? read(id).lanes : undefined) : channel.lanes;
			const directory = saved ?? host.lanes;
			return directory ? join(directory, id) : undefined;
		},
	};
}

const WORDS = [
	[
		"amber",
		"brisk",
		"calm",
		"deft",
		"eager",
		"fair",
		"glad",
		"hazy",
		"keen",
		"lucid",
		"mellow",
		"nimble",
	],
	[
		"anchor",
		"beacon",
		"cedar",
		"delta",
		"ember",
		"fjord",
		"grove",
		"harbor",
		"ladder",
		"meadow",
		"orbit",
		"ridge",
	],
];

function pick(words: string[]): string {
	return words[randomBytes(1)[0] % words.length];
}

export function channelSelf(record: Listing) {
	return { id: record.id, name: channelNameFromPrefix(record.prefix) };
}

/**
 * Hidden channels keep their lane branches in the same projects, so names stay unique across all.
 * A prefix's first segment holds a channel's branches and its last names it in messages, whichever
 * branch prefix setting it was created under.
 */
function taken(channels = records()): Set<string> {
	return new Set(channels.flatMap(({ name, prefix }) => [name, prefix.split("/", 1)[0]!, channelNameFromPrefix(prefix)]));
}

/** `base`, or the first of `base-2`, `base-3`, … not in `names`, within the 63-character limit. */
function unused(base: string, names: Set<string>, first = 2): string {
	let name = base;
	for (let count = first; names.has(name); count++) {
		name = `${base.slice(0, 62 - String(count).length).replace(/-+$/, "")}-${count}`;
	}
	return name;
}

export function assertBranchPrefixAvailable(branchPrefix: string, channels = records()): void {
	if (channels.some((channel) => channel.prefix === branchPrefix)) {
		throw new Error("That branch prefix is already used by another channel. Choose a different branch prefix.");
	}
}

function lanePrefix(project: string, name: string, branchPrefix: string, channels: Listing[], reserved: Set<string>): string {
	const namespace = branchPrefix ? `${branchPrefix}/` : "";
	// The prefix may be the default the person never chose, so the refusal says where to change it.
	const settings = "Choose a different branch prefix for new channels in Settings.";
	if (branchPrefix && channels.some((channel) => channel.prefix === branchPrefix)) {
		throw new Error(`That branch prefix is already another channel's. ${settings}`);
	}
	// Cloud channels may have no checkout on this host.
	if (existsSync(join(project, ".git"))) {
		const env = Starter.clearGitLocal({ ...process.env });
		// A deleted channel can still have a saved draft after its branch is gone.
		const roots = ["refs/heads", "refs/neuve/snapshots", "refs/neuve/host-snapshots"];
		const args = gitArgs(["for-each-ref", "--format=%(refname)", ...roots.map(root => `${root}/${branchPrefix}`)]);
		const refs = Bun.spawnSync(["git", "-C", project, ...args], { env });
		if (!refs.success) throw new Error(refs.stderr.toString().trim() || "Could not read the project's Git branches.");
		for (const full of refs.stdout.toString().trimEnd().split("\n")) {
			const root = roots.find(root => full.startsWith(root + "/"));
			if (!root) continue;
			const ref = full.slice(root.length + 1);
			if (namespace && ref === branchPrefix) {
				throw new Error(`The project already has a branch named like that branch prefix. ${settings}`);
			}
			if (!ref.startsWith(namespace)) continue;
			const [prefix] = ref.slice(namespace.length).split("/", 1);
			if (prefix) reserved.add(prefix);
		}
	}
	return namespace + unused(name, reserved);
}

/**
 * Serializes a name check with the record write that claims the name, across the host process
 * and every channel worker; the transaction ends when the connection closes.
 */
function exclusive<T>(work: () => T): T {
	mkdirSync(root, { recursive: true });
	const db = new Database(join(root, "names.lock"));
	try {
		db.run("PRAGMA busy_timeout = 10000");
		db.run("BEGIN EXCLUSIVE");
		return work();
	} finally {
		db.close();
	}
}

/**
 * Writes a channel's new name to its record before pi commits it, so other workers see it as
 * taken. A person's `exact` choice is refused when taken; an agent's is numbered past it.
 */
export function claim(id: string, name: string, exact: boolean): string {
	return exclusive(() => {
		const names = taken(records().filter((record) => record.id !== id));
		if (exact && names.has(name)) throw new Error(`A channel named ${name} already exists`);
		const chosen = unused(name, names);
		write({ ...read(id), name: chosen });
		return chosen;
	});
}

/** A restored copy's name: its original's, or Finder-style `<name>-1`, `<name>-2`, … when taken. */
export function restored(name: string): string {
	return unused(name, taken(), 1);
}

/**
 * A fork's record, not yet saved, named for its source and numbered past channel names in use.
 * The fork's agent names it once its work takes shape, as it would a random one.
 */
export function fork(source: Listing, model: ModelRef | undefined): Listing {
	const base = `fork-of-${source.name}`.slice(0, 63).replace(/-+$/, "");
	return { ...draft(source.project, model, unused(base, taken())), named: false, items: source.items };
}

/** A new channel's record, not yet saved: a hosted channel saves it once the service has it. */
export function draft(project: string, model?: ModelRef, name?: string, hosted?: string): Listing {
	if (!local && !tailnet) {
		// The tailnet is read once at startup; Ace Helper restarts itself when Tailscale starts later.
		throw new Error(
			!identity().tailnet
				? "Start Tailscale first: every channel belongs to a tailnet."
				: config.helper
				? "Neuve Helper is restarting to use Tailscale. Try again in a moment."
				: "Restart ace serve: it started before Tailscale was running.",
		);
	}
	// Before a name is chosen, since settling can wait on a stopped container.
	settleIsolates();
	const channels = records();
	const names = taken(channels);
	const random = () => `${pick(WORDS[0])}-${pick(WORDS[1])}`;
	let chosen = name ? validateName(name) : random();
	if (name && names.has(chosen)) throw new Error(`A channel named ${chosen} already exists`);
	while (names.has(chosen)) chosen = random();
	const { lanesFolder, branchPrefix } = lanePreferences();
	if (lanesFolder && inside(lanesFolder, existsSync(project) ? realpathSync(project) : project)) throw new Error("Choose a work lanes folder outside the project checkout");
	const vm = vmPreferences();
	const isolated = host.isolates && (host.hosted || vm.enabled !== false);
	const record: Listing = {
		version: 2,
		id: randomBytes(8).toString("hex"),
		name: chosen,
		prefix: lanePrefix(project, chosen, branchPrefix, channels, names),
		named: !!name,
		owner: user,
		...(local ? {local: true as const} : {tailnet}),
		project,
		...(lanesFolder ? { lanes: lanesFolder } : {}),
		...(isolated ? { isolated: true as const, ...(vm.store && !hosted ? { vmStore: vm.store } : {}) } : {}),
		...(vm.enabled && !isolated && !hosted ? { unsandboxed: true as const } : {}),
		model,
		created: Date.now(),
		...(hosted ? { hosted } : {}),
	};
	return record;
}

export function create(project: string, model?: ModelRef, name?: string, creator?: string, items?: GitHubExternalRef[]): Listing {
	// Settling can wait on a stopped container for longer than the names lock is waited for.
	settleIsolates();
	return exclusive(() => {
		const record = { ...draft(project, model, name), ...(items?.length ? { items } : {}) };
		if (creator === undefined) return save(record);
		if (!record.local || !record.isolated) throw new Error("Hosted channels require an isolated local workspace");
		return save({ ...record, localOwner: user, owner: creator });
	});
}

export function save(record: Listing): Listing {
	const { base, record: file } = paths(record.id);
	mkdirSync(base, { recursive: true });
	writeFileSync(file, JSON.stringify(record, null, "\t"));
	return record;
}

/** Whether this host runs the channel. Ids arrive from peers, so only well-formed ones reach the disk. */
export function owns(id: string): boolean {
	return /^[0-9a-f]{16}$/.test(id) && existsSync(paths(id).record) && isListed(read(id));
}

export function read(id: string): Listing {
	const record = JSON.parse(readFileSync(paths(id).record, "utf8")) as
		& Omit<Listing, "version" | "prefix" | "named">
		& Partial<Pick<Listing, "prefix" | "named">>
		& { version?: number };
	if (record.version !== undefined && record.version !== 1 && record.version !== 2) {
		throw new Error(
			`Channel ${id} uses catalog version ${record.version}. Open it with a compatible Neuve build.`,
		);
	}
	// Before forks recorded ownership, only the host could create a starting checkout in a new channel's private folder.
	if (record.lane && record.lane.hostCreated === undefined) {
		const { lanes, base } = paths(record);
		record.lane.hostCreated = record.lane.path === join(lanes ?? join(base, "lanes"), record.lane.name);
	}
	if (record.version === 2) return record as Listing;
	// Older channels retain both their chosen name and their existing lane branch prefix.
	return { ...record, version: 2, prefix: record.name, named: true };
}

export function write(record: Listing): void {
	const path = paths(record.id).record;
	const temporary = `${path}.${process.pid}.tmp`;
	writeFileSync(temporary, JSON.stringify(record, null, "\t"));
	renameSync(temporary, path);
}

/** Rebuildable listing metadata from the channel's committed pi document. */
export function metadata(id: string, value: Metadata): void {
	const record = read(id);
	if (record.revision !== undefined && record.revision >= value.revision) return;
	write({ ...record, ...value });
}

export function activity(id: string, active: number): void {
	write({ ...read(id), active });
}

export function busy(id: string, busy: boolean): void {
	const record = read(id);
	if (record.busy === busy) return;
	write({ ...record, busy });
}

export function plans(id: string, plans: PlanSummary | undefined): void {
	const record = read(id);
	if (JSON.stringify(record.plans) === JSON.stringify(plans)) return;
	write({ ...record, plans });
}

export function ran(id: string, ran: RunEnd): void {
	write({ ...read(id), ran });
}

export function said(id: string, { at, author, mentions }: Said): void {
	const record = read(id);
	const counts = { ...record.mentions };
	for (const name of mentions || []) counts[name] = (counts[name] || 0) + 1;
	write({ ...record, said: { at, author }, ...(mentions ? { mentions: counts } : {}) });
}

function isListed(record: Listing): boolean {
	// Scope both discovery and restart recovery. A shared service may not resume private work, or vice versa.
	if (hostedProject !== undefined) {
		return record.local === true && record.localOwner === user && record.project === hostedProject && isolatedRecord(record);
	}
	if (record.localOwner !== undefined) return false;
	return local ? record.local === true && record.owner === user : !record.local && !!tailnet && record.tailnet === tailnet;
}

function records(): Listing[] {
	if (!existsSync(root)) return [];
	return readdirSync(root)
		.filter((id) => existsSync(paths(id).record))
		.map(read);
}

const listed = (all: Listing[]) => all.filter(isListed).sort((a, b) => a.created - b.created);

/** Only the channels visible to the current host. */
export function list(): Listing[] {
	return listed(records());
}

/** Hidden channels protect their folders without contributing rows to storage management. */
export function storageChannels() {
	const all = records();
	const supplied = new Set(all.flatMap(record => record.lane && !record.lane.hostCreated ? [record.project, record.lane.path] : [record.project]));
	return { records: listed(all), supplied };
}

/** Resolve a channel by ID or name. */
export function find(ref: string): Listing {
	const records = list();
	const identified = records.find((record) => record.id === ref);
	if (identified) return identified;
	const matches = records.filter((record) => record.name === ref);
	if (matches.length > 1) throw new Error(`More than one channel is named ${ref}; use its ID`);
	const record = matches[0];
	if (!record) throw new Error(`No channel ${ref}`);
	return record;
}

const held = new Map<string, Database>();

/**
 * One process owns a channel's storage: its worker, or a delete or move removing it. The owner
 * holds an exclusive SQLite lock, which the kernel releases when the owner exits or crashes, so no
 * contender ever reclaims a dead owner's claim by hand. The pid file only names the live owner.
 */
export function lock(id: string): boolean {
	const { lock, pid } = paths(id);
	const db = new Database(lock);
	try {
		db.run("BEGIN EXCLUSIVE");
	} catch (error) {
		db.close();
		if ((error as { code?: string }).code === "SQLITE_BUSY") return false;
		throw error;
	}
	held.set(id, db);
	const temporary = `${pid}.${process.pid}.tmp`;
	writeFileSync(temporary, String(process.pid));
	renameSync(temporary, pid);
	return true;
}

/** PID liveness also covers startup, before the worker has opened its listener. */
export function isWorkerAlive(id: string): boolean {
	try {
		const owner = Number(readFileSync(paths(id).pid, "utf8"));
		if (!Number.isSafeInteger(owner) || owner <= 0) return false;
		process.kill(owner, 0);
		return true;
	} catch {
		return false;
	}
}

/** The pid file goes first: removed after the release, it could already be a new owner's. */
export function unlock(id: string): void {
	const db = held.get(id);
	if (!db) return;
	rmSync(paths(id).pid, { force: true });
	db.close();
	held.delete(id);
}

/** The caller holds the worker lock; a worker that takes it as the directory goes finds no record. */
export function remove(id: string): void {
	rmSync(paths(id).record, { force: true });
	rmSync(dir(id), { recursive: true, force: true, maxRetries: 5 });
	held.get(id)?.close();
	held.delete(id);
}
