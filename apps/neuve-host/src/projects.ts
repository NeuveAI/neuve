import { SharedWork } from "@neuve/records-core/shared-work";
import { gitArgs, type GitCommand, worktreeDisk, worktreeLink, worktreeList, worktreePath } from "@ace/channel/git";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { randomUUID } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";

import * as catalog from "./catalog";
import { config } from "./config";
import { config as host, ensureDefaultLanes, inside, LanesDirectory, separateDirectories } from "./host-config";
import { lanePreferences } from "./preferences";
import { clone, parse, remote, REMOTES } from "./github";
import type { FolderListing, Project } from "./protocol";

/** `commit` is whether lanes can start: the folder is a Git repository with a commit. */
type Checkout = { root: string; repo?: string; commit: boolean };

/** `status` is null when Git could not start. */
type Git = { status: number | null; stdout: string; stderr: string };

/** Listings probe every project; more Git processes at once only contend for the same disk. */
const LIMIT = 8;
let running = 0;
const waiting: (() => void)[] = [];

/** Git runs off the gateway's event loop, so a slow repository cannot stall every client. */
export async function git(dir: string, args: GitCommand, config?: readonly string[], env?: Record<string, string>, cancelled?: () => boolean, input?: string): Promise<Git> {
	const command = gitArgs(args, config);
	// A finishing call hands its slot straight to the next waiter, so the limit holds.
	if (running < LIMIT) running++;
	else await new Promise<void>((resolve) => waiting.push(resolve));
	try {
		if (cancelled?.()) return { status: null, stdout: "", stderr: "" };
		// Without `env`, Bun resolves `git` on the startup PATH, before the login shell's is adopted.
		const child = Bun.spawn(["git", "-C", dir, ...command], {
			env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", ...env },
			stdin: input === undefined ? "ignore" : Buffer.from(input),
			stdout: "pipe",
			stderr: "pipe",
		});
		const [stdout, stderr, status] = await Promise.all([
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
			child.exited,
		]);
		return { status, stdout, stderr };
	} catch {
		return { status: null, stdout: "", stderr: "" };
	} finally {
		const next = waiting.shift();
		if (next) next();
		else running--;
	}
}

const filesystem = new NodeExecutionEnv({ cwd: "/" });
export const worktreeDirectory = worktreeDisk(filesystem, BACKGROUND_CONTEXT);
export const checkoutLink = (path: string) => worktreeLink(filesystem, path, BACKGROUND_CONTEXT);
export const worktreeKey = (path: string) => worktreePath(path, worktreeDirectory);

/** Match protective claims to the directory on disk. A matching name or alias can block cleanup, never authorize it. */
export function worktreeClaims(paths: Iterable<string>) {
	const names = new Set(paths);
	const identity = (path: string) => stat(path, { bigint: true }).then(info => `${info.dev}:${info.ino}`, () => worktreeKey(path));
	let index: Promise<Map<string, string>> | undefined;
	return async (path: string) => {
		if (!names.size) return;
		if (names.has(path)) return path;
		index ??= Promise.all(Array.from(names, async name => [await identity(name), name] as const)).then(entries => new Map(entries));
		return (await index).get(await identity(path));
	};
}

/** Git is the authority for the path, checked-out branch, and lock. Preserve paths containing newlines. */
export async function gitWorktrees(project: string) {
	const listed = await git(project, ["worktree", "list", "--porcelain", "-z"]);
	if (listed.status !== 0) throw new Error(listed.stderr.trim() || "Could not read Git worktrees");
	return worktreeList(listed.stdout, new NodeExecutionEnv({ cwd: project }), BACKGROUND_CONTEXT);
}

/** A channel's lanes in Git's worktree list: those in its lanes folder, and the worktree it was given. */
export async function workLanes(project: string, folder: string | undefined, given?: { name: string; path: string }, listed?: Awaited<ReturnType<typeof gitWorktrees>>) {
	const parent = folder === undefined ? undefined : await realpath(folder).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
	if (parent === undefined && !given && !listed) return [];
	const location = folder && (parent === folder ? parent : await worktreePath(folder, worktreeDirectory, dirname(folder)));
	const assigned = given && await worktreeKey(given.path);
	const lanes = [];
	for (const { path, ...registration } of listed ?? await gitWorktrees(project)) {
		if (given && path === assigned) lanes.push({ ...given, ...registration });
		else if (folder && dirname(path) === location) {
			// A lane keeps its lowercase name after a change of spelling only if the volume still resolves it.
			const original = basename(path), lower = original.toLowerCase();
			const name = original !== lower && await worktreeKey(join(folder, lower)) === path ? lower : original;
			lanes.push({ name, path: join(folder, name), ...registration });
		}
	}
	return lanes;
}

/**
 * Worktrees and remotes rarely move, and listings resolve every channel's checkout. A folder without
 * a commit is checked again on each listing, so running `git init` outside Ace is noticed. Probes
 * in flight are shared, so windows connecting together do not repeat them.
 */
const checkouts = new Map<string, Checkout>();
const checkoutWork = new SharedWork<Checkout>();

/**
 * A Git worktree belongs to its repository's main checkout, so lanes and other agents' worktrees
 * join that project instead of appearing as their own.
 */
export async function checkout(path: string): Promise<Checkout> {
	const known = checkouts.get(path);
	if (known) return known;
	const result = await checkoutWork.run({
		scope: "checkout",
		key: path,
		run: async () => {
			const value = checkouts.get(path) ?? (await probe(path));
			if (value.commit) checkouts.set(path, value);
			return { kind: "succeeded", value };
		},
	});
	if (result.outcome.kind === "failed") throw result.outcome.error;
	return result.outcome.value;
}

async function probe(path: string): Promise<Checkout> {
	const [worktrees, head, remotes] = await Promise.all([
		git(path, ["worktree", "list", "--porcelain"]),
		git(path, ["rev-parse", "--verify", "-q", "HEAD"]),
		git(path, REMOTES),
	]);
	const main = worktrees.status === 0 ? /^worktree (.+)$/m.exec(worktrees.stdout)?.[1] : undefined;
	const repo = remotes.status === 0 ? remote(remotes.stdout) ?? undefined : undefined;
	return { root: main || path, repo, commit: !!main && head.status === 0 };
}

async function project(path: string): Promise<Project> {
	const { root, repo, commit } = await checkout(path);
	const value: Project = { path: root, name: repo?.split("/")[1] || basename(root) || root };
	if (repo) value.repo = repo;
	if (!commit) {
		value.git = false;
		if (existsSync(join(root, ".git"))) value.empty = true;
		if (existsSync(join(root, ".gitignore"))) value.ignored = true;
	}
	return value;
}

function paths(): string[] {
	try {
		const value: unknown = JSON.parse(readFileSync(join(config.home, "projects.json"), "utf8"));
		if (!Array.isArray(value) || !value.every((path) => typeof path === "string")) {
			throw new Error("Neuve's project list must contain folder paths");
		}
		return value;
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
		throw error;
	}
}

/** Existing CLI channels remain visible without having to open their projects again. */
export async function list(channels: readonly catalog.Listing[] = catalog.list()): Promise<Project[]> {
	const found = await Promise.all(
		[...new Set([...paths(), ...channels.map((channel) => channel.project)])].map(project),
	);
	return [...new Map(found.map((value) => [value.path, value])).values()];
}

const expand = (value: string) =>
	value === "~" ? homedir() : value.startsWith("~/") ? homedir() + value.slice(1) : value;

/** A missing Git process cannot establish that the folder is outside a checkout. */
export async function inCheckout(path: string) {
	const { status } = await git(path, ["rev-parse", "--git-dir"]);
	if (status === null) throw new Error("Git is unavailable. Check that the host can run Git, then try again.");
	return status === 0;
}

export async function checkLanesFolder(path: string) {
	if (!separateDirectories(path, host.home)) throw new Error("Choose a lanes folder separate from the host's state folder");
	if (await inCheckout(path)) throw new Error("Choose a lanes folder outside Git checkouts");
}

/** A moved root must satisfy the same placement rules as a newly selected folder. */
export async function prepareLaneRoot(root: string) {
	ensureDefaultLanes(root);
	const folder = LanesDirectory.safeParse(root);
	if (folder.success && folder.data !== root) await checkLanesFolder(folder.data);
}

/** Pick an existing parent outside checkouts and other managed data. Only a new private child is used. */
export async function storageParent(value: string) {
	const expanded = expand(value);
	const folder = LanesDirectory.safeParse(expanded);
	if (!folder.success) throw new Error("Choose an existing folder for storage.");
	const path = folder.data;
	if ([host.home, config.settings, host.lanes, lanePreferences().lanesFolder].some(root => root && inside(path, root))
		|| /\/Neuve (VMs|team)-[^/]+(?:\/|$)/.test(path)
		|| await inCheckout(path)) {
		throw new Error("Choose a folder outside the workspace state, work lanes and Git checkouts.");
	}
	return path;
}

const browsing = new SharedWork<FolderListing>();
const picking = new SharedWork<string | null | false>();

const chooseFolder = `on run argv
	ignoring application responses
		activate
	end ignoring
	try
		return POSIX path of (choose folder default location (POSIX file (item 1 of argv)))
	on error number -128
		return ""
	end try
end run`;

/** A browser cannot give the host an absolute path. Null cancels, false means there is no graphical picker. */
export async function pickFolder(value = "~", signal?: AbortSignal): Promise<string | null | false> {
	const path = expand(value);
	const home = homedir();
	const start = path !== home && isAbsolute(path) && await stat(path).then(info => info.isDirectory(), () => false) ? path : home;
	let command: string[];
	if (process.platform === "darwin" && statSync("/dev/console", { throwIfNoEntry: false })?.uid === process.getuid?.()) {
		command = ["/usr/bin/osascript", "-e", chooseFolder, start];
	} else if (process.platform === "linux" && (host.environment.DISPLAY || host.environment.WAYLAND_DISPLAY)) {
		const system = { PATH: "/usr/bin:/bin" };
		const kde = Bun.which("kdialog", system), gtk = Bun.which("zenity", system);
		if (kde && (!gtk || host.environment.KDE_FULL_SESSION)) command = [kde, "--getexistingdirectory", start];
		else if (gtk) command = [gtk, "--file-selection", "--directory", "--filename=" + join(start, "/")];
		else return false;
	} else return false;
	// One system dialog per display. Only the window that opened it may apply the answer.
	let opened = false;
	const { outcome } = await picking.run({
		scope: "folder-pick", key: "system", signal, run: async signal => {
			opened = true;
			const child = Bun.spawn(command, { signal, stdin: "ignore", stdout: "pipe", stderr: "pipe", env: host.environment });
			const [code, output, error] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
			if (code !== 0 && process.platform === "linux") {
				// A stale display variable can give the same exit status as Cancel.
				if (/cannot open display|could not connect to display|failed to create wl_display/i.test(error)) return { kind: "succeeded", value: false };
				if (code === 1) return { kind: "succeeded", value: null };
			}
			if (code !== 0) throw new Error("Could not open the system folder picker.");
			const choice = output.replace(/\n$/, "");
			if (choice && (!isAbsolute(choice) || !(await stat(choice)).isDirectory())) throw new Error("Choose an existing folder.");
			return { kind: "succeeded", value: choice ? await realpath(choice) : null };
		},
	});
	if (outcome.kind === "failed") throw outcome.error;
	return opened ? outcome.value : null;
}

function folderProblem(error: NodeJS.ErrnoException): never {
	switch (error.code) {
		case "ENOENT": throw new Error("This folder is unavailable. Choose another folder or reconnect the drive.");
		case "ENOTDIR": throw new Error("Choose a folder instead of a file.");
		case "EACCES":
		case "EPERM": throw new Error("You don’t have permission to use this folder.");
		default: throw error;
	}
}

/** List only directories, including links to directories. Browsing never opens or registers a project. */
export async function folders(value = "~"): Promise<FolderListing> {
	const expanded = expand(value);
	if (!isAbsolute(expanded)) throw new Error("Choose a folder or enter a full path.");
	const { outcome } = await browsing.run({
		scope: "folders",
		key: expanded,
		run: async () => {
			const path = await realpath(expanded);
			const entries = await readdir(path, { withFileTypes: true });
			const folders = [];
			for (const entry of entries) {
				if (entry.isDirectory() || (entry.isSymbolicLink() &&
					await stat(join(path, entry.name)).then(info => info.isDirectory(), () => false))) {
					folders.push(entry.name);
				}
			}
			const parent = dirname(path);
			return { kind: "succeeded", value: { path, parent: parent === path ? null : parent, folders: folders.sort() } };
		},
	}).catch(folderProblem);
	if (outcome.kind === "failed") throw outcome.error;
	return outcome.value;
}

/**
 * Opening a folder must not require model credentials or create a channel. A folder inside a
 * repository opens that repository, and `from` names the folder asked for so the app can say so.
 */
export async function open(value: string): Promise<Project & { from?: string }> {
	// A relative path would resolve against Ace Helper's working directory, which no one sees.
	const expanded = expand(value.trim());
	if (!isAbsolute(expanded)) throw new Error("Enter a full folder path, such as ~/code/project");
	if (!existsSync(expanded)) throw new Error(`There's no folder at ${expanded}. Check the path.`);
	const folder = realpathSync(expanded);
	if (!statSync(folder).isDirectory()) throw new Error("Choose a folder to open as a project");
	const path = realpathSync((await checkout(folder)).root);
	const opened = paths();
	if (!opened.includes(path)) save([...opened, path]);
	return { ...await project(path), ...(path === folder ? {} : { from: folder }) };
}

/** Removing a project forgets the folder; its files and lanes stay where they are. */
export function remove(path: string): void {
	const channels = catalog.list().filter((channel) => channel.project === path).length;
	if (channels) {
		throw new Error(
			`This project still has ${
				channels === 1 ? "a channel" : `${channels} channels`
			}, counting archived ones. Delete ${channels === 1 ? "it" : "them"} first.`,
		);
	}
	save(paths().filter((value) => value !== path));
}

function save(opened: string[]): void {
	mkdirSync(config.home, { recursive: true, mode: 0o700 });
	const temporary = join(config.home, `.projects-${randomUUID()}.json`);
	try {
		writeFileSync(temporary, `${JSON.stringify(opened, null, "\t")}\n`, { mode: 0o600 });
		renameSync(temporary, join(config.home, "projects.json"));
	} finally {
		rmSync(temporary, { force: true });
	}
}

/** Secrets, dependencies, and build output that a first commit of a whole folder must not take. */
const IGNORE = `# Secrets
.env
.env.*
!.env.example
!.env.sample
*.pem

# Dependencies
node_modules/
.venv/
venv/
__pycache__/
.gradle/
Pods/

# Build output and caches
target/
dist/
build/
.next/
.nuxt/
.turbo/
.cache/
coverage/
*.log

# System files
.DS_Store
Thumbs.db
`;

/**
 * Makes an opened folder a Git repository whose first commit holds its current files, since lanes
 * are worktrees of a commit and would otherwise start without them. Ace commits only under its
 * own `.gitignore`, so a folder that already has one is left for its owner to commit.
 */
export async function init(path: string): Promise<Project> {
	if (!paths().includes(path)) throw new Error("Open this folder in Neuve first");
	const run = async (args: GitCommand) => {
		const result = await git(path, args);
		if (result.status === null) throw new Error("Git is unavailable. Check Settings → Neuve Helper.");
		if (result.status !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} failed`);
	};
	if ((await checkout(path)).commit) return project(path);
	const ignore = join(path, ".gitignore");
	if (existsSync(ignore)) {
		throw new Error(
			`${path} already has a .gitignore. Initialize Git and commit its files yourself to start channels.`,
		);
	}
	await run(["init"]);
	writeFileSync(ignore, IGNORE);
	await run(["add", "-A"]);
	await run(["commit", "--allow-empty", "-m", "Initial commit"]);
	return project(path);
}

const cloning = new Set<string>();

/**
 * Sets up a GitHub repository on this host: clones it into `value`, or opens the checkout of it
 * already there, marked `found`. Anything else at `value` is left untouched.
 */
export async function setup(
	source: string,
	value: string,
): Promise<Project & { found?: true }> {
	const repo = parse(source);
	const expanded = expand(value.trim());
	if (!isAbsolute(expanded)) throw new Error("Enter a full folder path, such as ~/code/project");
	const path = resolve(expanded);
	if (cloning.has(path)) throw new Error("This folder is already being set up");
	cloning.add(path);
	try {
		if (existsSync(path)) {
			if (!statSync(path).isDirectory()) throw new Error(`${path} is a file. Choose a folder.`);
			const real = realpathSync(path);
			checkouts.delete(real);
			const found = existsSync(join(real, ".git")) ? (await checkout(real)).repo : undefined;
			if (found?.toLowerCase() === repo.toLowerCase()) {
				// An interrupted clone already names its remote but has no commit to work from.
				const head = await git(real, ["rev-parse", "--verify", "-q", "HEAD"]);
				if (head.status === 0) return { ...(await open(real)), found: true };
				throw new Error(
					`${path} has an incomplete clone of ${repo}. Remove it or choose another folder.`,
				);
			}
			if (found) throw new Error(`${path} is a checkout of ${found}. Choose another folder.`);
			if (readdirSync(real).length) {
				throw new Error(`${path} already has other files. Choose an empty or new folder.`);
			}
		}
		await clone(repo, path);
		checkouts.delete(realpathSync(path));
		return await open(path);
	} finally {
		cloning.delete(path);
	}
}
