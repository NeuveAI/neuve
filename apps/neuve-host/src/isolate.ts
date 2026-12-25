/**
 * Each chat's file and shell calls run in an isolate of its own: a Linux micro-VM
 * managed by the host's container runtime, holding its own clone of each folder the chat works in, at the same path as on
 * the host. Calls cross by Ace's workspace protocol over the runtime's stdin and stdout, to
 * the server in isolate-server.ts. The isolate starts at the chat's first call, stops when a turn
 * ends with no call running, and boots again on the next call with its disk as it was. Shell and file calls
 * stay in the VM. The host answers allowed neuve commands on the same connection. After each shell call,
 * the clone's HEAD leaves through the door into the project's mirror, which is the only way an
 * agent's commits reach the host. The host forwards a push from the clone's outbox after the
 * commits arrive. A Codex agent's own tools reach the isolate the same way through
 * Codex's execution server, which runs in the VM behind a relay on the host's loopback. When its agent is done, or its channel is archived, the isolate is
 * torn down: its work leaves through the door as a snapshot, then nothing of it stays on disk.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { appendFile, lstat, mkdir, open, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Context } from "@earendil-works/chord";
import type { ConversationId, Session } from "@earendil-works/pi-durable";
import { err, type ExecutionEnv, ExecutionError, FileError } from "@earendil-works/pi-durable/env";
import { Effect } from "effect";
import { z } from "zod";

import type { Log } from "@ace/channel";
import { laneAt, pushBranch } from "@ace/channel/external-lanes";
import { quote, worktreeOperations, worktreeRefPrefixes, worktreeRootRefs } from "@ace/channel/git";
import { FileReadError, Link, PING, PING_INTERVAL, PONG, type Reply, STALE } from "@ace/channel/workspace";
import { resolveStoreLocation } from "@neuve/records-core/capture";
import { SharedWork } from "@neuve/records-core/shared-work";

import { agentRef, type DoorResult, receiveFromIsolate } from "./door";
import { type Container, hostedContainer, isolateRuntime, localContainer } from "./isolate-runtime";
import { missingStore, pendingGuest, StorageRefusal } from "./vm-disks";
import { git } from "./projects";
import { tail } from "./tail";
import { workerCloseTimeout } from "./worker-close";

import { MAX_LINE, MAX_NEUVE_LINE } from "./isolate-wire";
import { answerNeuve, NeuveCall, redactNeuveOutput, type NeuveHost } from "./isolate-neuve";
import { boundPushOutput, pushOutcomeLog } from "./push-outcomes";
import { isolateScript } from "./isolate-bundle" with { type: "macro" };
import recipe from "../guest/Containerfile" with { type: "text" };

const SERVER = isolateScript("isolate-server");
const SHIM = "#!/usr/bin/env bun\n" + isolateScript("isolate-shim");
/** Where every isolate sees its project's read-only mirror and the server script. */
const MIRROR = "/neuve/mirror";
const SERVER_DIR = "/neuve/server";
/** The first stage supplies every VM's tools. Only the pod builds the disk and kernel stages. */
const IMAGE = recipe.split("\nFROM ", 1)[0]!;
/** This repository's test suite needed 8 GiB inside a micro-VM; 4 GiB was killed for memory. */
const MEMORY = "8G";
/** A cold Bun process under nested KVM can take over twenty seconds to answer its first ping. */
const SERVER_START = 60_000;
/**
 * How long a server has to exit after its input closes, or to settle a call the person stopped.
 * pi's exec kills a stopped command's process group at once, so a working server answers in
 * milliseconds; two seconds leaves room for a loaded host.
 */
const STOP_WAIT = 2_000;
/** Bounds a held Codex exit through outbox forwarding, under unified exec's roughly ten-second default yield. */
const RECEIVE_WAIT = 2_000;
const PUSH_FAILED_AGAIN = "\nThe commit push failed again.\n";
const PUSH_REACHED = "\nYour commits reached the host.\n";

/** A line the server may send: an object naming the call it answers. */
const isReply = (line: unknown): line is Reply =>
	typeof line === "object" && line !== null && ["string", "number"].includes(typeof (line as { call?: unknown }).call);

const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

type AgentPlace = { descriptor?: number; release(): void | Promise<void> };
export type AdmitIsolate = (input: { chat: number; folder: string; command: string; signal: AbortSignal }) => Promise<AgentPlace | undefined>;

export type IsolateOptions = {
	/** The host directory that holds mirrors, the image recipe and the server. */
	root: string;
	channel: string;
	/** The project checkout whose objects each clone borrows through the mirror. */
	project: string;
	/**
	 * Where this channel's lanes live and what their branches are named under. A plan's lane there
	 * has no folder on the host, so its clone comes from its branch in the project's repository.
	 */
	lanes?: { lanes: string; name: string };
	/** Host folders every isolate sees read-only at the given path, such as installed skills. */
	shared?: { source: string; target: string }[];
	/** Reserve this chat's place before boot, sharing it with a native agent when present. */
	admit?: AdmitIsolate;
	/** Check the operator's current budget at cold starts, including a new disk before use. */
	checkStorage?: (created?: string) => Promise<void>;
	/** Recheck a remote command when it starts outside the folder Codex reported to its hook. */
	checkCommand?(chat: number, lane: string, command: string, folder: string, call: string, signal: AbortSignal): Promise<string | undefined>;
	/** The plan ref this chat may fetch, scoped to its lane when opening a clone. */
	planRef?(chat: number, cwd?: string): string | undefined;
	neuve?: NeuveHost;
	/** The native container command or a hosted workspace's VM selection. */
	container?: Container;
	/** How often the host pings an isolate's server, by default on Ace's workspace schedule. */
	ping?: number;
	/** Where a chat's commits go after each shell call. Without it, nothing leaves an isolate. */
	door?: {
		/** Called after each push that left the chat's ref in the mirror, so commits a failed call left behind arrive with the next. */
		arrived(push: Arrival): Promise<void>;
		/** Refuses old rewrites on resume. Forwards new pushes after the chat's commits reach the project. */
		outbox?(outbox: Outbox): Promise<string[]>;
	};
	log: Log;
};

/** Commits that arrived from a chat's clone of `cwd`: its ref in the mirror moved from `before` to `after`. */
export type Arrival = DoorResult & { chat: number; cwd: string; mirror: string; after: string };

/** The clone's outbox, with compare-and-swap updates that leave a newer push alone. */
export type Outbox = {
	chat: number;
	cwd: string;
	lines: string;
	/** Only refuse a previous worker's pending forced update, before the chat can issue a fresh push. */
	resuming?: boolean;
	/** Saves an outbox refusal before it is reported. */
	refused?(text: string): void | Promise<void>;
	/** Saves the tip on a local branch before rollback. */
	recover(tip: string, branch: string): Promise<void>;
	/** Records an unchecked live push before the host may make a decision about it. */
	hold(ref: string, tip: string): Promise<boolean>;
	move(ref: string, expected: string, next?: string): Promise<boolean>;
	/** Records this force attempt before the host reads its lease. A repeated or unreadable update cannot proceed. */
	beginForce(ref: string, tip: string): Promise<boolean>;
	/** A stopped writer's log boundary takes effect only after its work and refusal have been saved. */
	mark(ref: string, tip: string, lockedAt?: string): Promise<void>;
};

/** The name the door gives a chat's clone of `cwd`, unique across the project's channels. */
export function agentName(channel: string, chat: number, cwd: string): string {
	return `${digest(channel).slice(0, 12)}-${chat}-${digest(cwd).slice(0, 8)}`;
}

/** The micro-VM that holds a chat's isolate. */
export const isolateName = (channel: string, chat: number) => `neuve-${digest(channel).slice(0, 12)}-${chat}`;
/** A read-only project mirror exposes every object it has, including drafts. Hosted agents each get their own. */
export const mirrorOf = (root: string, project: string, container: Container, name: string) =>
	join(root, "mirrors", `${hostedContainer(container) ? name : digest(project)}.git`);
/** Where the host lists the folders it cloned into an isolate, NUL-separated, so any process can tear it down. */
const clonesOf = (root: string, isolate: string) => join(root, "clones", isolate);
const readClones = async (file: string) => new Set((await readFile(file, "utf8")).split("\0").filter(Boolean));
const refusalOf = (mirror: string, channel: string, chat: number, cwd: string) =>
	join(mirror, agentName(channel, chat, cwd) + ".refused");

/** Once the guest is gone, its outbox decisions must not apply to a new clone in the same lane. */
async function forgetClones(root: string, channel: string, chat: number, mirror: string, known?: Set<string>) {
	const file = clonesOf(root, isolateName(channel, chat));
	const folders = known ?? await readClones(file).catch((error: NodeJS.ErrnoException) => {
		if (error.code !== "ENOENT") throw error;
	});
	if (!folders) return;
	for (const cwd of folders) await rm(refusalOf(mirror, channel, chat, cwd), { force: true });
	await rm(file, { force: true });
}

/** Under the channel's claim, resume only an unpublished guest or the files left by a saved teardown. */
async function recoverGuest(runtime: ReturnType<typeof isolateRuntime>, root: string, name: string, state: string, signal?: AbortSignal) {
	if (state !== "unplaced" && state !== "residue") return state;
	const phase = runtime.store && !runtime.kvm && pendingGuest(runtime.store, name);
	if (!phase || (state === "unplaced" && phase !== "starting") || (phase === "starting" && existsSync(clonesOf(root, name)))) {
		throw new Error("Cannot verify that the interrupted guest is safe to remove.");
	}
	if (state === "unplaced") await must([...runtime.cli, ...runtime.remove(name)], undefined, signal);
	await runtime.discard(name);
	return "missing";
}
/** Where an isolate's work waits for the next isolate that clones the same place. */
const snapshotRef = (key: string) => `refs/neuve/snapshots/${key}`;
/** A draft the host couldn't reproduce stays visible to its chat without becoming an automatic restore. */
export const sentDraftRef = (channel: string, chat: number, cwd: string, draft: string) => snapshotRef(`${agentName(channel, chat, cwd)}-sent-${draft}`);
/** The lanes option of `isolates`: where a channel's lanes live and what their branches are named under. */
type Lanes = { lanes: string; name: string };
/**
 * What an isolate's saved work for `cwd` is kept under. A plan's lane is keyed by its branch, so
 * the lane's next isolate, in whichever chat, takes it up. Any other folder, a chat's own lane
 * included, is keyed by the chat's own name for it: its work never reaches another chat's clone,
 * and the host, which restores a chat lane's folder from the snapshot under its branch, leaves it
 * to the isolate.
 */
function snapshotKey(lanes: Lanes | undefined, channel: string, chat: number, cwd: string): string {
	const lane = laneAt(lanes, cwd);
	return lane?.name.startsWith("build-") ? lane.branch : agentName(channel, chat, cwd);
}

/**
 * Hosted lanes and a plan's lanes start from their branch in the assigned project. Only a
 * personal workspace takes a commit from another checkout on the host.
 */
async function source(project: string, lanes: Lanes | undefined, cwd: string, hosted: boolean) {
	if ((!hosted || cwd === project) && existsSync(join(cwd, ".git"))) {
		const commit = await must(["git", "-C", cwd, "rev-parse", "--verify", "HEAD^{commit}"]);
		const branch = (await run(["git", "-C", cwd, "symbolic-ref", "--short", "-q", "HEAD"])).stdout.trim();
		return { from: cwd, commit, branch, config: cwd };
	}
	const lane = laneAt(lanes, cwd);
	if (!lane) throw new Error(`${cwd} is neither a folder on the host nor one of this channel's lanes.`);
	const { branch } = lane;
	const commit = await must(["git", "-C", project, "rev-parse", "--verify", `refs/heads/${branch}^{commit}`]);
	return { from: project, commit, branch, config: project };
}

/** A submodule whose work an isolate saves and restores, with the host's repository and mirror for it. */
type Submodule = { name: string; path: string; repository: string; mirror: string };

/**
 * The submodules of `project` the host takes work from: those the person initialised in the
 * project's own config whose repository the project holds, at the path the `.gitmodules` of the
 * commit `at` gives, when that commit has a submodule there. `at` is read only when there is one.
 * Their mirrors sit under `mirror`'s `modules` folder, where Git's `submodule.alternateLocation`
 * looks, so every isolate of the project already sees them. `missing` is told of each one set up
 * whose repository the project lacks.
 */
async function submodules(project: string, mirror: string, at: () => Promise<string>, missing: (name: string) => void, signal?: AbortSignal): Promise<Submodule[]> {
	const keys = (await run(["git", "-C", project, "config", "--local", "--name-only", "--get-regexp", "^submodule\\..*\\.url$"], undefined, signal)).stdout;
	const names = keys.split("\n").filter(Boolean).map((key) => key.slice("submodule.".length, -".url".length));
	if (!names.length) return [];
	const commit = await at();
	const found: Submodule[] = [];
	for (const name of names) {
		const repository = (await run(["git", "-C", project, "rev-parse", "--path-format=absolute", "--git-path", `modules/${name}`], undefined, signal)).stdout.trim();
		if (!repository || !existsSync(join(repository, "HEAD"))) {
			missing(name);
			continue;
		}
		const path = (await run(["git", "-C", project, "config", "--blob", `${commit}:.gitmodules`, "--get", `submodule.${name}.path`], undefined, signal)).stdout.trim();
		if (!path || !(await run(["git", "-C", project, "--literal-pathspecs", "ls-tree", commit, "--", path], undefined, signal)).stdout.startsWith("160000 ")) continue;
		// A fresh checkout needs a URL for git submodule init, even though its objects come from the mirror.
		if (!(await run(["git", "-C", project, "config", "--blob", `${commit}:.gitmodules`, "--get", `submodule.${name}.url`], undefined, signal)).stdout.trim()) continue;
		found.push({ name, path, repository, mirror: join(mirror, "modules", name) });
	}
	return found;
}

/** Clones borrow objects from their read-only mirror, so it must never prune them. */
async function prepareMirror(mirror: string, signal?: AbortSignal) {
	if (!existsSync(join(mirror, "HEAD"))) {
		await must(["git", "init", "--bare", "--quiet", mirror], undefined, signal);
		await must(["git", "-C", mirror, "config", "gc.pruneExpire", "never"], undefined, signal);
	}
}

/** Hosted agents receive only the submodule commit or snapshot linked by their own clone. */
async function seed({ repository, mirror }: Submodule, hosted: boolean, signal?: AbortSignal): Promise<void> {
	await prepareMirror(mirror, signal);
	if (hosted) return;
	await must(["git", "-C", mirror, "-c", "core.hooksPath=/dev/null", "fetch", "--quiet", "--no-tags", repository,
		"+refs/heads/*:refs/heads/*", "+refs/remotes/*:refs/remotes/*"], undefined, signal);
}

export type Isolates = {
	/**
	 * The chat's environment for `cwd`. Every call first makes sure the chat's isolate is up; with
	 * `existingOnly` a call never makes a new one and fails with a 410 read error once it is gone.
	 */
	env(cwd: string, chat: number, existingOnly?: true): ExecutionEnv;
	/** Binds the channel history used to store and acknowledge remote push failures. */
	bindPushOutcomes(harness: Pick<Session, "commit" | "snapshot">): void;
	/** Pushes the ended turn's work and stops the isolate unless a call or a newer relay is active. */
	idle(chat: number): Promise<void>;
	/** Takes the completed failures selected by `take`. Successes stay for the next command. */
	untold(chat: number, take?: (failure: PushFailure) => boolean): PushFailure[];
	/** Waits for the chat's in-flight push acknowledgements to settle. */
	waitPushAcknowledgements(chat: number): Promise<void>;
	/** Stop every guest, allowing active idle saves part of the worker's remaining close budget. */
	close(remainingMs?: number): Promise<void>;
	/** The project's repository, where a chat's commits arrive and a plan's branch moves. */
	repository: string;
	/** Where the chat's commits from its clone of `cwd` arrive, in the mirror and in the project. */
	ref(chat: number, cwd: string): string;
	/** Where that clone's working tree arrives, as one commit on its HEAD, after each of its pushes. */
	work(chat: number, cwd: string): string;
	/** The branch whose pushes from this lane can reach the project's remote. */
	pushBranch(cwd: string): string | undefined;
	/** Passes the landed ref to the plan's hosted agents or the personal workspace's shared mirror. */
	landed(ref: string): Promise<void>;
	/** Tears the chat's isolate down, as `teardown` says, once its calls are cut off. */
	teardown(chat: number, cleanup?: TeardownOptions["cleanup"]): Promise<Teardown>;
	/** Stops the VMs of this channel that a host before this one left running. */
	recover(): Promise<void>;
	/**
	 * Where Codex's app server on the host reaches the execution server that runs the chat's commands
	 * and file edits in its clone of `cwd`: a loopback address that takes only `token`.
	 */
	executor(cwd: string, chat: number): Promise<Executor>;
};

export type PushFailure = { cwd: string; id: string; text: string };
type OutboxNotice = { text: string; outcomeId?: string };
type PushLine = OutboxNotice & { notify?: true };
type PushOutput = { say(text: string): boolean | void | Promise<boolean>; started?: number };
const NeuveDelivery = z.strictObject({ neuve: NeuveCall.shape.neuve, written: z.boolean() });

/** A Codex execution server's address, and the bearer token it takes. */
export type Executor = { url: string; token: string };

type Run = { stdout: string; stderr: string; code: number };
/** A relay connection: messages that came before the execution server started, and that server. */
type Relayed = {
	held: string[];
	closed: boolean;
	started: boolean;
	pipe?: { write(line: string): void; close(): void };
};

async function run(argv: string[], cwd?: string, signal?: AbortSignal): Promise<Run> {
	const child = Bun.spawn(argv, {
		...(cwd ? { cwd } : {}),
		...(signal ? { signal, killSignal: "SIGKILL" as const } : {}),
		env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
		stdin: "ignore", stdout: "pipe", stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([tail(child.stdout), tail(child.stderr), child.exited]);
	return { stdout, stderr, code };
}


async function must(argv: string[], cwd?: string, signal?: AbortSignal): Promise<string> {
	return checked(argv, await run(argv, cwd, signal));
}

function checked(argv: string[], result: Run): string {
	if (result.code !== 0) {
		throw new Error(`${argv.slice(0, 3).join(" ")} failed: ${result.stderr.trim() || `exit ${result.code}`}`);
	}
	return result.stdout.trim();
}

/** Only the KVM launcher inherits the agent grant. Its bounded boot owns cleanup even if the caller leaves. */
async function guestCall(runtime: ReturnType<typeof isolateRuntime>, args: string[], place?: AgentPlace, signal?: AbortSignal) {
	const command = [...runtime.cli, ...args];
	if (!runtime.kvm || args[0] !== "start") return must(command, undefined, signal);
	signal?.throwIfAborted();
	if (place?.descriptor === undefined) throw new Error("A hosted guest requires an agent grant.");
	const child = Bun.spawn([...command, String(process.pid)], { stdio: ["ignore", "ignore", "pipe", place.descriptor] });
	const [stderr, code] = await Promise.all([tail(child.stderr), child.exited]);
	if (code !== 0) {
		const message = `Guest launch failed: ${stderr.trim() || `exit ${code}`}`;
		throw code === 4 ? new ForcedStop(message) : new Error(message);
	}
	return "";
}

/** `work`, or its signal's reason as soon as `signal` aborts, whichever comes first. */
function until<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
	if (signal.aborted) return Promise.reject(signal.reason);
	return new Promise<T>((resolve, reject) => {
		const abort = () => reject(signal.reason);
		signal.addEventListener("abort", abort, { once: true });
		work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
	});
}

/**
 * The shell script that clones `mirror` into the folder `$1` at commit `$2`, on branch `$3` when
 * given, with `$4` and `$5` as the author, and with the files of the snapshot `$6` when given, which
 * it notes in `.git/neuve-restored`. Each further four arguments name a submodule, its path, the
 * commit it starts from and its own snapshot when there is one: it is cloned from its mirror under
 * the project mirror's `modules` folder, borrowing its objects, and its snapshot restored the same
 * way. The clone is made in a scratch folder of a name no one else holds, beside the folder, and moved into
 * place last, so a clone cut off part way leaves only its own scratch, which no call ever ran in. It
 * deletes nothing but that scratch; an empty folder in the way is replaced, and any other refused.
 * When given, the lane's published tip starts the outbox so Git can enforce fast-forward pushes.
 */
export function cloneScript(mirror: string, published?: { branch: string; tip: string }): string {
	return [
		"set -e",
		'mkdir -p "$(dirname "$1")"',
		'scratch="$(mktemp -d "$1.neuve-clone.XXXXXX")"',
		'trap \'rm -rf "$scratch"\' EXIT',
		`git clone --quiet --shared --no-checkout ${quote(mirror)} "$scratch"`,
		'cd "$scratch"',
		'if [ -n "$3" ]; then git checkout --quiet -B "$3" "$2"; else git checkout --quiet --detach "$2"; fi',
		'if [ -n "$4" ]; then git config user.name "$4"; fi',
		'if [ -n "$5" ]; then git config user.email "$5"; fi',
		'outbox=.git/neuve-outbox',
		'GIT_DEFAULT_REF_FORMAT=files git init --quiet --bare --object-format="$(git rev-parse --show-object-format)" "$outbox"',
		'git --git-dir="$outbox" config core.logAllRefUpdates always',
		'git --git-dir="$outbox" config core.hooksPath hooks',
		'printf "%s\\n" ../../objects > "$outbox/objects/info/alternates"',
		...(published ? [
			`git --git-dir="$outbox" update-ref ${quote(`refs/heads/${published.branch}`)} ${quote(published.tip)}`,
			`git update-ref ${quote(`refs/remotes/origin/${published.branch}`)} ${quote(published.tip)}`,
		] : []),
		`cat > "$outbox/hooks/pre-receive" <<'HOOK'`,
		"#!/bin/sh",
		'while read -r old new ref; do',
		'	case "$new" in *[!0]*) ;; *) echo "The outbox does not accept deletions."; exit 1 ;; esac',
		'done',
		'HOOK',
		'chmod +x "$outbox/hooks/pre-receive"',
		'git config remote.origin.pushurl "$1/$outbox"',
		'git config push.autoSetupRemote true',
		// The clone notes the snapshot it restored, so a teardown knows that snapshot is its own.
		'if [ -n "$6" ]; then',
		'	head_tree=$(git rev-parse "$2^{tree}")',
		'	saved_tree=$(git rev-parse "$6^{tree}")',
		'	printf "%s" "$6" > .git/neuve-restored',
		'fi',
		"submodules() {",
		"	[ $# -gt 6 ] || return 0",
		"	shift 6",
		"	while [ $# -ge 4 ]; do",
		'		if [ -n "$saved_tree" ]; then',
		'			entry="$(git --literal-pathspecs ls-tree "$saved_tree" -- "$2")"',
		'			case "$entry" in "160000 "*) ;; *) shift 4; continue ;; esac',
		'		fi',
		'		git submodule init --quiet -- "$2"',
		`		git clone --quiet --shared --no-checkout "${mirror}/modules/$1" "$2"`,
		'		git -C "$2" checkout --quiet --detach "$3"',
		'		if [ -n "$4" ]; then git -C "$2" restore --quiet --source="$4" --worktree -- .; printf "%s" "$4" > "$(git -C "$2" rev-parse --absolute-git-dir)/neuve-restored"; fi',
		'		git submodule absorbgitdirs -- "$2" > /dev/null',
		"		shift 4",
		"	done",
		"}",
		'submodules "$@"',
		// Initialize from the commit before a draft can remove or change its .gitmodules entries.
		'if [ "$head_tree" != "$saved_tree" ]; then',
		'	git restore --quiet --source="$6" --worktree -- .',
		// Only a directory needs the link out of the way for git add. Leave a deletion unstaged.
		'	changes="$(git diff-tree --raw --no-renames --ignore-submodules=none --diff-filter=AD -t "$head_tree" "$saved_tree")"',
		`	printf "%s\\n" "$changes" | LC_ALL=C awk -F '	' '/^:160000 / { links[$2]=1 } /^:000000 040000 / { dirs[$2]=1 } END { for (p in links) if (p in dirs) print p }' | git update-index --force-remove --stdin`,
		'fi',
		"cd /",
		// What `mv -T` does, which BSD mv lacks: an empty folder is replaced, any other refused.
		'if [ -e "$1" ]; then rmdir "$1"; fi',
		'mv "$scratch" "$1"',
	].join("\n");
}

// A failed shell test can mean EACCES, and Git can silently skip refs it cannot enumerate.
const CHECK_ABSENT = `bun --no-env-file -e 'if (require("fs").lstatSync(process.argv[1], { throwIfNoEntry: false })) process.exit(1)' --`;
const CHECK_DIRECTORIES = '-type d -exec sh -ec \'for d; do [ -r "$d" ] && [ -x "$d" ] || { echo "cannot inspect directory $d" >&2; exit 1; }; done\' sh {} +';

// Without a stable index, a sparse checkout cannot distinguish omitted files from deletions.
const CHECK_INDEX = [
	'index="$(git rev-parse --git-path index)"',
	'sparse="$(git config --bool core.sparseCheckout || :)"',
	'if [ "$sparse" = true ] && [ -f "$index" ]; then cp "$index" "$scratch/sparse"; fi',
].join("\n");
const SAME_INDEX = 'cmp -s "$index" "$scratch/sparse"';
const CHECK_SELECTION = `[ "$sparse" != true ] || { [ ! -e "$index.lock" ] && ${SAME_INDEX}; }`;
const endingRefs = ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"];
const endingOperations = [...endingRefs, "sequencer", "rebase-apply", "rebase-merge"];

// Git can skip an untracked directory or reuse a tracked blob on denied access. Check both scans before staging.
const CHECK_WORK_ACCESS = '{ git -c advice.sparseIndexExpanded=false ls-files --others --ignored --exclude-standard --directory && git -c advice.sparseIndexExpanded=false diff-files --name-only; } > /dev/null 2> "$scratch/error" && [ ! -s "$scratch/error" ] || { cat "$scratch/error" >&2; exit 1; }';

// A copied repository can become ordinary files. An empty index asks Git what it would add without the link.
// A registered submodule keeps the link. A conflicted .gitmodules can still identify it through HEAD.
const UNPACKED_REPOSITORIES = [
	'git -c advice.sparseIndexExpanded=false ls-files --stage -z > "$scratch/paths"',
	'LC_ALL=C grep -z "^160000 " "$scratch/paths" > "$scratch/links" || [ "$?" = 1 ]',
	`if [ -s "$scratch/links" ]; then
		xargs -0 -r sh -c 'scratch="$1"; index="$2"; shift 2
			marker="$(git rev-parse --git-path neuve-restored)" || exit 1
			restored=""
			if [ -f "$marker" ]; then read -r restored other < "$marker" || :; fi
			listed() { git config "$@" --fixed-value --get-regexp "^submodule[.].*[.]path$" "$path" > /dev/null 2>&1; }
			for entry; do
				path="\${entry#*	}"
				dir="./$path"
				if [ -d "$dir" ] && [ ! -L "$dir" ] && [ ! -e "$dir/.git" ]; then
					file="$(GIT_INDEX_FILE="$scratch/empty" git --literal-pathspecs ls-files --others --exclude-standard --directory --no-empty-directory -- "$dir")" || exit 1
					[ -n "$file" ] || continue
					# Restoring an ordinary folder clears its index link. A link reinstated since then is an undo.
					if [ -n "$restored" ] && change="$(git --literal-pathspecs diff-tree --no-renames --ignore-submodules=none --diff-filter=DT -r --end-of-options "$restored^" "$restored" -- "$path")"; then
						case "$change" in ":160000 "*)
							tree="$(git --literal-pathspecs ls-tree -d --end-of-options "$restored" -- "$path")" || exit 1
							indexed="$(GIT_INDEX_FILE="$index" git --literal-pathspecs ls-files --stage -- "$path")" || exit 1
							case "\${tree%% *}:\${indexed%% *}" in 040000:160000) ;; *) printf "%s\\0" "$path"; continue ;; esac
						esac
					fi
					if [ -f .gitmodules ]; then
						listed --file .gitmodules
						status=$?
						if [ "$status" = 0 ] || { [ "$status" != 1 ] && listed --blob HEAD:.gitmodules; }; then
							printf "%s\\n" "$path" >> "$scratch/unsaved-link" || exit 1
							continue
						fi
					fi
					printf "%s\\0" "$path"
				fi
			done' sh "$scratch" "$index" < "$scratch/links" > "$scratch/unpacked"
		if [ -s "$scratch/unpacked" ]; then git update-index --force-remove -z --stdin < "$scratch/unpacked"; fi
	fi`,
].join("\n");

// A sparse checkout can leave edited files outside the selected folders unstaged. Omitted files look deleted in the temporary index.
const CHECK_SNAPSHOT = 'git -c core.fsmonitor=false -c sparse.expectFilesOutsideOfPatterns=false diff --quiet --no-ext-diff --ignore-submodules=all --diff-filter=d -- || { echo "has changes outside the snapshot. Stop writing or check the sparse checkout before retrying" >&2; exit 3; }';

/**
 * The shell script that saves the clone at `$1`, whose host mirror is mounted at `$2`, as one commit
 * on top of its HEAD, as archiving a lane does: its tracked and untracked files, without ignored
 * ones, built in a scratch index. Each further pair of arguments names a submodule's path and the
 * commit the snapshot points it at, already saved on its own. Only a continuing chat needs to resume
 * a bisect or recover private refs. Ending checks branches, tags and the installed index. It
 * prints any omitted private ref names followed by the clone's branch (empty when detached), its HEAD,
 * the snapshot and the snapshot the clone was restored from (empty when none). No repository prints only `gone`. Its
 * commit's author and date are fixed, so saving the same work again gives the same commit. It exits
 * 3, saying why on its errors, when the clone holds what one commit on its HEAD can't carry: Git
 * state for an unfinished operation, a file staged at another version than the one on
 * disk or staged for removal while still on disk, a linked worktree, a stash, commits of another
 * branch or tag that no branch of the host's mirror holds, a repository inside an ignored folder,
 * or a submodule not given or another nested repository with its own files.
 */
export const snapshotScript = (keepChat: boolean) => [
	"set -e",
	'place="$1" mirror="$2"',
	"shift 2",
	'if [ ! -e "$place/.git" ]; then',
	`	${CHECK_ABSENT} "$place/.git" 2>/dev/null || { echo "cannot inspect the clone" >&2; exit 3; }`,
	'	echo gone; exit 0',
	'fi',
	'cd "$place"',
	'git_dir="$(git rev-parse --git-dir)"',
	// Git's worktree list can omit an unreadable registration. Only this checkout leaves in the snapshot.
	'worktrees="$(git rev-parse --git-path worktrees)"',
	'if [ -e "$worktrees" ] || [ -L "$worktrees" ]; then',
	'	empty="$(find "$worktrees" -maxdepth 0 -type d -empty -print)"',
	'	[ -n "$empty" ] || { echo "has a linked worktree that a snapshot cannot save" >&2; exit 3; }',
	'fi',
	`for state in ${(keepChat ? worktreeOperations.filter(name => name !== "locked") : endingOperations).join(" ")}; do`,
	'	if [ -e "$git_dir/$state" ]; then echo "has a Git operation in progress ($state). Finish or cancel it before retrying" >&2; exit 3; fi',
	"done",
	'scratch="$(mktemp -d)"',
	'trap \'rm -rf "$scratch"\' EXIT',
	// A pending ref can be the only pointer to a commit. Git’s root refs start with an uppercase letter or underscore.
	'lock=""',
	'for entry in "$git_dir/refs" "$git_dir/reftable" "$git_dir"/[[:upper:]_]*.lock; do',
	'	[ -e "$entry" ] || continue',
	// A loose ref lock holds a 40- or 64-digit object name and an optional newline. Only pass complete IDs to Git.
	`	find "$entry" ${keepChat ? "" : '-path "$git_dir/refs/remotes" -prune -o -path "$git_dir/refs/prefetch" -prune -o '}-name '*.lock' -type f -size -66c -exec awk '/^[0-9a-f]+$/ && (length == 40 || length == 64) { print ${keepChat ? "FILENAME" : "$0"} }' {} + -o ${CHECK_DIRECTORIES} >> "$scratch/pending"`,
	"done",
	keepChat ? 'if [ -s "$scratch/pending" ]; then read -r lock < "$scratch/pending"; fi' : "",
	keepChat ? 'if [ -s "$git_dir/reftable/tables.list.lock" ]; then lock=$git_dir/reftable/tables.list.lock; fi' : "",
	'if [ -n "$lock" ]; then echo "has a Git lock at $lock. Once Git is idle, save any pending work to the project before removing the lock and retrying cleanup" >&2; exit 3; fi',
	'if [ -d "$git_dir/reftable" ]; then',
	`	state="$(git for-each-ref --include-root-refs --count=1 --format='%(refname)' ${(keepChat ? worktreeRootRefs : endingRefs).join(" ")})"`,
	'	if [ -n "$state" ]; then echo "has a Git operation in progress ($state). Finish or cancel it before retrying" >&2; exit 3; fi',
	'fi',
	"export GIT_OPTIONAL_LOCKS=0",
	CHECK_INDEX,
	'if [ "$sparse" = true ] && [ ! -f "$scratch/sparse" ]; then echo "has a sparse checkout with no index. Recover its index from a backup or rebuild it with git reset --mixed HEAD before retrying" >&2; exit 3; fi',
	// Git can silently skip inaccessible directories and reuse old blobs. Check search as well as
	// read access. Prune Git metadata and keep nested markers.
	`find . -path ./.git -prune -o -name .git -prune -print0 -o ${CHECK_DIRECTORIES} > "$scratch/markers"`,
	// The live index knows which absent files are deletions and which are outside the sparse checkout.
	'git -c diff.autoRefreshIndex=false diff --no-renames --diff-filter=D --name-only -z -- > "$scratch/deleted"',
	// Removing a restored link from the index makes a new file at that path look like a staged deletion.
	'git diff --cached --ignore-submodules=none --no-renames --diff-filter=D --name-only -z > "$scratch/removed"',
	`xargs -0 -r sh -c 'for path; do
		if [ -L "$path" ] || { [ -e "$path" ] && [ ! -d "$path" ]; }; then
			[ -L "$path" ] || [ -f "$path" ] || exit 1
			case "$(git --literal-pathspecs ls-tree HEAD -- "$path")" in "160000 "*) ;; *) exit 1 ;; esac
			git check-ignore -q -- "./$path"
			[ "$?" -eq 1 ] || exit 1
			continue
		fi
		if [ -e "$path/.git" ] || [ -L "$path/.git" ]; then exit 1; fi
	done' sh < "$scratch/removed" || { echo "has a file staged for removal that is still on disk" >&2; exit 3; }`,
	// Only HEAD leaves through the door; a stash, and commits of a branch or tag that no branch of
	// the host's mirror holds, live in this repository alone. The mirror's other refs are the chat's
	// own, and teardown deletes them.
	'git show-ref --head --dereference > "$scratch/refs"',
	'if grep -q " refs/stash$" "$scratch/refs"; then echo "has a stash" >&2; exit 3; fi',
	keepChat ? `if grep -Eq ' (${worktreeRefPrefixes.join("|")})/' "$scratch/refs"; then echo "has refs that belong only to this checkout. Save their work on the lane branch or in the project before removing the refs" >&2; exit 3; fi` : "",
	// Private refs can be recovered in a continuing chat. An ended agent can no longer act on a refusal.
	`awk '$2 ~ /^refs\\// && $2 !~ /^refs\\/(heads|tags|remotes|prefetch|neuve)\\// { print $2 }' "$scratch/refs" > "$scratch/private"`,
	keepChat ? 'if [ -s "$scratch/private" ]; then read -r private < "$scratch/private"; echo "has a Git ref at $private outside the snapshot. Save it in the project before removing it" >&2; exit 3; fi' : "",
	`git --git-dir="$mirror" for-each-ref --format='^%(objectname)' refs/heads refs/remotes > "$scratch/tips"`,
	'if [ -s "$scratch/pending" ]; then cat "$scratch/pending" >> "$scratch/tips"; fi',
	// Git lists each annotated tag before its peeled target. A tag can also point directly to a tree or blob.
	keepChat ? String.raw`awk 'index($2,"refs/tags/")==1 { sub(/\^.*/, "", $2); tags[$2]=$1 } END { for (t in tags) print tags[t] }' "$scratch/refs" >> "$scratch/tips"` : "",
	// show-ref has verified the local tips. A shallow clone can lack some of the mirror's exclusions.
	`git rev-list -1 --ignore-missing ${keepChat ? "--objects --no-object-names" : "--tags"} --branches ^HEAD MERGE_AUTOSTASH --stdin -- < "$scratch/tips" > "$scratch/extra"`,
	'if [ -s "$scratch/extra" ]; then',
	// Only explicit cleanup lists the trees and blobs named directly by tags.
	keepChat ? [
		'	read -r first < "$scratch/extra"',
		'	if [ "$(git cat-file -t "$first")" != commit ]; then',
		String.raw`		sed -n 's/^\^//p' "$scratch/tips" > "$scratch/held"`,
		'		git rev-list --objects --no-object-names --ignore-missing HEAD --stdin -- < "$scratch/held" > "$scratch/objects"',
		`		awk 'NR==FNR { need[$1]=1; next } { delete need[$1] } END { for (oid in need) print oid }' "$scratch/extra" "$scratch/objects" > "$scratch/unique"`,
		'		if [ -s "$scratch/unique" ]; then echo "has work on a tag or private ref outside the snapshot. Save it in the project before removing the ref" >&2; exit 3; fi',
		'	else',
	].join("\n") : "",
	`		echo "has commits on another branch, tag or private ref that the host's repository does not hold" >&2; exit 3`,
	keepChat ? '	fi' : "",
	'fi',
	CHECK_WORK_ACCESS,
	// Git can omit a nested repository from the index if its .git is inaccessible, an ancestor
	// is ignored or the parent tracks files there. Only submodules already saved may leave.
	'if [ -s "$scratch/markers" ]; then',
	`	(cd "$scratch" && bun --no-env-file -e '
		const path = p => process.platform === "darwin" ? p.normalize("NFC") : p
		const saved = new Set()
		for (let i = 1; i < process.argv.length; i += 2) saved.add(path(process.argv[i] + "/.git"))
		const markers = new TextDecoder("utf-8", { fatal: true }).decode(require("fs").readFileSync(0))
		for (const marker of markers.split("\\0")) {
			if (!marker) continue
			const file = path(marker.slice(2))
			if (!saved.has(file)) { process.stdout.write(file); break }
		}
	' -- "$@" < markers > nested)`,
	'	if [ -s "$scratch/nested" ]; then',
	'		p="$(cat "$scratch/nested")"; p="${p%/.git}"',
	'		if git check-ignore -q -- "$p"; then echo "holds a repository in an ignored folder at $p" >&2; else echo "holds a submodule or nested repository with its own files at $p" >&2; fi',
	'		exit 3',
	'	fi',
	'fi',
	// Git may stop after writing a complete replacement index. A partial write is not an index.
	'locked=""',
	'if [ -s "$index.lock" ] && [ -f "$index.lock" ] && [ ! -L "$index.lock" ]; then',
	'	cp "$index.lock" "$scratch/locked"',
	'	if GIT_INDEX_FILE="$scratch/locked" git ls-files --stage >/dev/null 2>&1; then locked="$scratch/locked"; fi',
	'fi',
	'export GIT_INDEX_FILE="$scratch/index"',
	"git read-tree HEAD",
	UNPACKED_REPOSITORIES,
	keepChat ? 'if [ -s "$scratch/unsaved-link" ]; then echo "has files in submodule folder $(head -n 1 "$scratch/unsaved-link") without its Git repository. Move those files outside the submodule or restore its repository before retrying" >&2; exit 3; fi' : "",
	// Keep staged modes, sparse paths and forced additions on exit. Rebuild submodule links from the saved clones.
	// An added Git directory can now be an ordinary folder, so copying its old link would hide the files inside.
	keepChat ? "" : [
		// A pending index can name an ignored file, but only the installed index proves an omitted file should survive.
		'if [ -n "$locked" ]; then',
		'	GIT_INDEX_FILE="$locked" git -c index.sparse=false diff --cached --ita-visible-in-index --no-renames --diff-filter=A --name-only > "$scratch/added"',
		'	if [ -s "$scratch/added" ]; then',
		'		git -c advice.sparseIndexExpanded=false ls-files --others > "$scratch/others"',
		`		LC_ALL=C awk 'NR == FNR { seen[$0]=1; next } $0 in seen' "$scratch/added" "$scratch/others" > "$scratch/present"`,
		'		git update-index --add --replace --stdin < "$scratch/present"',
		'	fi',
		'fi',
		'GIT_INDEX_FILE="$index" git -c advice.sparseIndexExpanded=false ls-files --stage > "$scratch/entries"',
		"sed '/^160000 /d' \"$scratch/entries\" > \"$scratch/files\"",
		'git -c advice.sparseIndexExpanded=false update-index --index-info < "$scratch/files"',
		'GIT_INDEX_FILE="$index" git diff --cached --ignore-submodules=none --no-renames --diff-filter=D --name-only -z -- >> "$scratch/deleted"',
	].join("\n"),
	'if [ -s "$scratch/deleted" ]; then git update-index --force-remove -z --stdin < "$scratch/deleted"; fi',
	"git add -A",
	CHECK_SNAPSHOT,
	`[ "$sparse" != true ] || ${SAME_INDEX} || { echo "has a changing sparse checkout. Wait for Git to finish before retrying" >&2; exit 3; }`,
	// An ending draft can advance a submodule. Compare staged links to the checkout before installing its draft.
	'disk=""',
	keepChat ? "" : [
		'checkout_links() {',
		'	while [ "$#" -ge 2 ]; do',
		'		tip="$(git --git-dir="$1/.git" rev-parse --verify HEAD)"',
		'		git update-index --add --cacheinfo "160000,$tip,$1"',
		'		shift 2',
		'	done',
		'}',
		'if [ "$#" -gt 0 ]; then checkout_links "$@"; disk="$(git write-tree)"; fi',
	].join("\n"),
	// A removed or deinitialised submodule can leave its whole repository behind. Prune only
	// the Git directories of checkouts already saved, whose names can differ from their paths.
	'remaining=$#',
	'while [ "$remaining" -ge 2 ]; do',
	'	git update-index --add --cacheinfo "160000,$2,$1"',
	'	saved="$(git rev-parse --resolve-git-dir "$1/.git")"',
	'	shift 2; remaining=$((remaining - 2))',
	'	set -- "$@" -samefile "$saved" -prune -o',
	'done',
	'if [ -e "$git_dir/modules" ] || [ -L "$git_dir/modules" ]; then',
	'	find "$git_dir/modules" "$@" ! -type d -print -quit > "$scratch/unsaved"',
	'	[ ! -s "$scratch/unsaved" ] || { echo "has a submodule repository that a snapshot cannot save" >&2; exit 3; }',
	'fi',
	'tree="$(git write-tree)"',
	// Expand the index for comparisons with the draft. A file can replace an omitted directory with the same name.
	// Compare Git's quoted names without building a pattern for each staged file.
	`overlap() {
		LC_ALL=C awk 'NR == FNR { seen[$0]=1; next } $0 in seen { print }' "$1" "$2" > "$scratch/$3" || exit 1
		[ -s "$scratch/$3" ]
	}`,
	'check_index() {',
	'	git -c index.sparse=false diff --cached --ignore-submodules=none --ita-visible-in-index --no-renames --diff-filter=A --name-only "$tree" -- > "$scratch/missing"',
	'	if [ -s "$scratch/missing" ]; then',
	'		GIT_INDEX_FILE="$scratch/index" git -c advice.sparseIndexExpanded=false ls-files --others > "$scratch/others"',
	'		if overlap "$scratch/missing" "$scratch/others" match; then',
	'			if [ -n "$1" ]; then echo "has added files (git add -f or git add -N)$1. Once Git is idle, back up the lock and these files before removing the lock and retrying" >&2; exit 3; fi',
	'			echo "has added files (git add -f or git add -N) outside the snapshot. Check the ignore rules. Commit the files or back them up outside the sandbox before retrying" >&2; exit 3',
	'		fi',
	'	fi',
	'	git diff --cached --ignore-submodules=none --no-renames --name-only > "$scratch/staged"',
	'	[ -s "$scratch/staged" ] || return 0',
	'	git -c index.sparse=false diff --cached --ignore-submodules=none --no-renames --name-only "${disk:-$tree}" -- > "$scratch/changed"',
	'	overlap "$scratch/staged" "$scratch/changed" unmatched || return 0',
	// A new attribute can normalize a staged file during the final add. Trust the disk comparison only for paths Git checks.
	keepChat ? "" : [
		'	git -c diff.autoRefreshIndex=false diff --ignore-submodules=dirty --no-renames --name-only -- > "$scratch/disk"',
		'	git -c advice.sparseIndexExpanded=false ls-files -v > "$scratch/flags"',
		"	sed -n 's/^[Sa-z] //p' \"$scratch/flags\" >> \"$scratch/disk\"",
		'	overlap "$scratch/unmatched" "$scratch/disk" match || return 0',
	].join("\n"),
	'	if [ -n "$1" ]; then echo "has pending changes$1. Once Git is idle, back up that file before removing the lock and retrying" >&2; exit 3; fi',
	'	echo "has staged changes a snapshot would lose. Commit them or back them up outside the sandbox before unstaging and retrying" >&2',
	'	exit 3',
	'}',
	'(unset GIT_INDEX_FILE; check_index "")',
	// A hook can format files after Git prepares a replacement index. On exit save what is on disk, as Git would after aborting the commit.
	keepChat ? 'if [ -n "$locked" ]; then (export GIT_INDEX_FILE="$locked"; check_index " in $index.lock"); fi' : "",
	'head="$(git rev-parse --verify HEAD)"',
	"export GIT_AUTHOR_NAME=Neuve GIT_AUTHOR_EMAIL=neuve@localhost GIT_COMMITTER_NAME=Neuve GIT_COMMITTER_EMAIL=neuve@localhost",
	'export GIT_AUTHOR_DATE="@0 +0000" GIT_COMMITTER_DATE="@0 +0000"',
	'snapshot="$(git commit-tree "$tree" -p "$head" -m "Snapshot of $place before its isolate was torn down")"',
	'cat "$scratch/private"',
	'printf "%s\\n%s\\n%s\\n%s\\n" "$(git symbolic-ref --short -q HEAD || true)" "$head" "$snapshot" "$(cat "$git_dir/neuve-restored" 2>/dev/null || true)"',
].join("\n");

// A push can be followed by an amendment before delivery. Only the outbox ref identifies
// its tip reliably: the reflog can be torn and the clone's tracking ref can already point at it.
const QUEUED_PUSH = [
	"set -e",
	'outbox="$1/.git/neuve-outbox"',
	`if [ ! -e "$outbox" ]; then exec ${CHECK_ABSENT} "$outbox"; fi`,
	'[ ! -L "$outbox" ] || exit 1',
	`find "$outbox/refs" -type l -exec false {} + -o ${CHECK_DIRECTORIES}`,
	'git --no-replace-objects --git-dir="$outbox" for-each-ref --count=1 --no-merged="$2" --format="%(refname) %(objectname)" "$3"',
].join("\n");

/**
 * Prints one commit, on the clone's HEAD, of the working tree at "$1": its tracked and untracked
 * files, without ignored ones. It starts from a copy of the clone's index, so only changed files
 * are hashed and the clone's own index is never touched. Its author and dates are fixed, so the
 * same work makes the same commit. It prints nothing when the folder is not a clone with a HEAD.
 */
export const WORK_SCRIPT = [
	"set -e",
	'cd "$1" 2>/dev/null && [ -e .git ] || exit 0',
	'head="$(git rev-parse -q --verify HEAD)" || exit 0',
	'scratch="$(mktemp -d)"',
	'trap \'rm -rf "$scratch"\' EXIT',
	CHECK_INDEX,
	// Git replaces its index on write. The original copy stays available for comparison.
	'if [ -f "$scratch/sparse" ]; then ln "$scratch/sparse" "$scratch/index"; elif [ -f "$index" ]; then cp "$index" "$scratch/index"; fi',
	'export GIT_INDEX_FILE="$scratch/index"',
	'[ -f "$scratch/index" ] || git read-tree "$head"',
	CHECK_WORK_ACCESS,
	UNPACKED_REPOSITORIES,
	// The copied index marks omitted files. Capture edits outside the cone without rechecking a live writer.
	"stage() { git -c sparse.expectFilesOutsideOfPatterns=false add -A --sparse; }",
	// Changing a sparse selection can remove a file between Git's scan and read. Retry that scan once.
	'stage || { [ "$sparse" = true ] || exit 1; stage; }',
	// Only a stable index proves a deletion. Overlay captured edits on HEAD without rereading a changing checkout.
	`${CHECK_SELECTION} || {`,
	'	captured="$(git write-tree)"',
	'	export GIT_INDEX_FILE="$scratch/fallback"',
	'	git read-tree --no-sparse-checkout "$head"',
	'	[ "$captured" = "$(git hash-object -t tree --stdin </dev/null)" ] || git -c core.hooksPath=/dev/null restore --overlay --staged --source="$captured" --ignore-skip-worktree-bits -- .',
	"}",
	"export GIT_AUTHOR_NAME=Neuve GIT_AUTHOR_EMAIL=neuve@localhost GIT_COMMITTER_NAME=Neuve GIT_COMMITTER_EMAIL=neuve@localhost",
	'export GIT_AUTHOR_DATE="@0 +0000" GIT_COMMITTER_DATE="@0 +0000"',
	'git commit-tree "$(git write-tree)" -p "$head" -m "Work in $1"',
].join("\n");

// A new reflog entry may be joined to a torn line. Only trust bytes after this boundary.
const lockedOffset = 'size=0; [ ! -f "$log" ] || size=$(wc -c < "$log") || exit 1; offset=$((size + 1))';

/**
 * Prints each outbox ref, its tip, and its tip when the host last forwarded it (or, before that,
 * when the clone was made or first pushed), so every push since counts, not only the last. A ref
 * that moved during the read waits for the next call, as does a clone whose HEAD no longer matches
 * the commit sent through the door. An update the host already forwarded, marked by
 * MARK_OUTBOX_SCRIPT, is never printed again. Resume checks the lane in "$3" before any shell runs.
 * The controller supplies any push awaiting confirmation in "$4". A pending rewrite can exist only in the
 * guest, so check its ancestry there.
 * A torn or missing last update has no trustworthy base. Report it as incomplete.
 * A Git writer may still own the ref lock. Leave it alone and only relay a new log entry
 * after the lock clears, without granting force from the interrupted history.
 */
export const OUTBOX_SCRIPT = [
	"set -e",
	'cd "$1" && outbox=.git/neuve-outbox',
	'[ -d "$outbox" ] || exit 0',
	"refs=$(git --git-dir=\"$outbox\" for-each-ref --format='%(refname) %(objectname)')",
	'report_interruption() {',
	'	state=incomplete',
	'	if [ -f "$lock" ] && [ ! -L "$lock" ]; then',
	lockedOffset,
	'		state=locked-$offset',
	'	fi',
	'	printf "%s %s %s\\n" "$ref" "$tip" "$state"',
	'}',
	'entries=$(printf "%s\\n" "$refs" | while read -r ref tip; do',
	'	[ -n "$ref" ] || continue',
	'	[ -z "${3-}" ] || [ "$ref" = "$3" ] || continue',
	'	log="$outbox/logs/$ref"',
	'	lock="$outbox/$ref.lock"',
	'	if [ "${4-}" = "$ref $tip" ]; then',
	'		if [ -f "$lock" ] && [ ! -L "$lock" ]; then',
	'			[ -z "${3-}" ] || report_interruption',
	'		else',
	'			printf "%s %s refused\\n" "$ref" "$tip"',
	'		fi',
	'		continue',
	'	fi',
	'	mark=$(git --git-dir="$outbox" config --local --default "" --get "neuve.$ref.forwarded") || exit 1',
	'	offset=${mark#locked }',
	'	if [ -n "${3-}" ] || [ -s "$log" ] || [ "$offset" != "$mark" ]; then',
	'		if [ -f "$log" ] && [ ! -L "$log" ]; then',
	'			last=$(tail -n 1 "$log") || exit 1',
	'			end=$(tail -c 1 "$log") || exit 1',
	'		else',
	// A failed shell test cannot distinguish a missing log from a permission error.
	`			bun --no-env-file -e 'if (require("fs").lstatSync(process.argv[1], { throwIfNoEntry: false })) process.exit(1)' -- "$log" 2>/dev/null || exit 1`,
	'			last= end=',
	'		fi',
	'		if [ "$offset" != "$mark" ]; then',
	'			if [ -n "${3-}" ]; then',
	'				[ -e "$lock" ] || [ -L "$lock" ] || continue',
	'			else',
	'				[ ! -e "$lock" ] && [ ! -L "$lock" ] && [ -f "$log" ] || continue',
	'				last=$(tail -c "+$offset" "$log" | tail -n 1)',
	'			fi',
	'		fi',
	'		read -r old new rest <<EOF',
	'$last',
	'EOF',
	// Git can append a rollback to a torn line, then fail to save the confirmation in config.
	'		if [ -z "${3-}" ] || [ -z "$end" ]; then',
	'			if [ "${last##*\tneuve rollback }" = "$tip" ]; then continue; fi',
	'			if [ "$new" = "$tip" ]; then case "$mark" in ("$last"*) continue ;; esac; fi',
	'		fi',
	'		if [ -n "${3-}" ]; then',
	'			if [ "$new" != "$tip" ] || [ -n "$end" ] || [ "$offset" != "$mark" ]; then',
	'				report_interruption',
	'				continue',
	'			fi',
	'		fi',
	// A complete push can follow a torn entry on the same line. Save it and ask for a retry.
	'		if [ "$new" != "$tip" ] || [ -n "$end" ]; then',
	'			case "$last" in',
	'				(*" $tip "*"\tpush") [ -e "$lock" ] || [ -L "$lock" ] || printf "%s %s refused\\n" "$ref" "$tip" ;;',
	'			esac',
	'			continue',
	'		fi',
	'		if [ "$offset" != "$mark" ]; then',
	// The lock owner may just have finished writing the interrupted record.
	'			[ "${#old}" = "${#tip}" ] || continue',
	'			printf "%s %s %0*d\\n" "$ref" "$tip" "${#tip}" 0',
	'			continue',
	'		fi',
	// A rewrite needs an unbroken run of receive-pack's "push" entries from a known base.
	// An update-ref (including a torn rollback) is never itself a push.
	'		case "$last" in (*"\tpush") ;; (*) continue ;; esac',
	'		[ "$mark" != "tip $tip" ] || continue',
	`		old=$(LC_ALL=C MARK="$mark" TIP="$tip" awk '
			BEGIN { mark = ENVIRON["MARK"]; tip = ENVIRON["TIP"] }
			(mark != "" && $0 == mark) || (NR == 1 && mark == "" && $1 ~ /^0+$/) { known = 1; base = prev = $2 }
			known && length($NF) == length(tip) && /\tneuve rollback [0-9a-f]+$/ { base = prev = $NF; next }
			!known || NR == 1 || (mark != "" && $0 == mark) { next }
			$1 != prev || length($2) != length(tip) || !/^[^\t]*\tpush$/ { base = "" }
			{ prev = $2 }
			END { if (prev == tip) print base }
		' "$log") || exit 1`,
	'		[ -n "$old" ] || old=$(printf "%0*d" "${#tip}" 0)',
	'	else',
	'		old=$(printf "%0*d" "${#tip}" 0)',
	'	fi',
	'	if [ -n "${3-}" ]; then',
	'		[ -n "$(printf %s "$old" | tr -d 0)" ] || continue',
	'		git --no-replace-objects --git-dir="$outbox" merge-base --is-ancestor "$old" "$tip" && continue',
	'		[ "$?" = 1 ] || exit 1',
	'		if [ -f "$lock" ] && [ ! -L "$lock" ]; then report_interruption; continue; fi',
	'	fi',
	'	printf "%s %s %s\\n" "$ref" "$tip" "$old"',
	'done)',
	'[ -z "${2-}" ] || [ "$(git rev-parse --verify HEAD)" = "$2" ] || exit 0',
	'[ -z "$entries" ] || printf "%s\\n" "$entries"',
].join("\n");

const pendingForce = 'pending=$(git --git-dir="$outbox" config --local --default "" --get "neuve.$2.force")';
// Only consume the attempt we saw. Git exits 5 when the value has already changed or gone.
const clearForce = 'if [ -n "$pending" ]; then git --git-dir="$outbox" config --local --fixed-value --unset "neuve.$2.force" "$pending" || [ "$?" = 5 ]; fi';

/** Even HEAD can be amended after a refusal. Never replace an existing branch. */
export const RECOVER_OUTBOX_SCRIPT = [
	"set -e",
	'cd "$1"',
	'save="refs/heads/$3"',
	'git update-ref --no-deref "$save" "$2" "" || git --no-replace-objects merge-base --is-ancestor "$2" "$save"',
].join("\n");

/** Updates or deletes an unchanged outbox ref. Exit status 2 means the rollback commit is missing. */
export const MOVE_OUTBOX_SCRIPT = [
	'set -e',
	'cd "$1"',
	'outbox=.git/neuve-outbox',
	'[ -d "$outbox" ] || exit 1',
	pendingForce,
	'if [ -n "$4" ]; then',
	'	git --git-dir="$outbox" cat-file -e "$4^{commit}" 2>/dev/null || exit 2',
	'	git --git-dir="$outbox" update-ref --no-deref -m "neuve rollback $4" -- "$2" "$4" "$3"',
	'else',
	'	mark=$(git --git-dir="$outbox" config --local --default "" --get "neuve.$2.forwarded")',
	'	git --git-dir="$outbox" update-ref --no-deref -d -- "$2" "$3"',
	// Git deleted this ref's log. Its byte offset cannot apply to the next publication.
	'	if [ "${mark#locked }" != "$mark" ]; then',
	'		git --git-dir="$outbox" config --local --fixed-value --unset "neuve.$2.forwarded" "$mark" || [ "$?" = 5 ]',
	'	fi',
	'fi',
	clearForce,
].join("\n");

/**
 * Until a force attempt is accepted or rolled back, a plain push can extend it in the guest.
 * Neither that commit nor any descendant implies a new request to replace the remote's history.
 */
export const BEGIN_FORCE_SCRIPT = [
	'set -e',
	'cd "$1"',
	'outbox=.git/neuve-outbox',
	pendingForce,
	// Permission to coordinate can change after a refusal and before any force attempt was recorded.
	'for prior in "$pending" "${4#* }"; do',
	'	[ -n "$prior" ] || continue',
	'	case "$prior" in *[!0-9a-f]*) exit 1 ;; esac',
	'	[ "${#prior}" = "${#3}" ] || exit 1',
	'	git --no-replace-objects --git-dir="$outbox" merge-base --is-ancestor "$prior" "$3" && exit 1',
	'	[ "$?" = 1 ] || exit 1',
	'done',
	'current=$(git --git-dir="$outbox" show-ref --verify --hash "$2")',
	'[ "$current" = "$3" ] || exit 1',
	'git --git-dir="$outbox" config --local "neuve.$2.force" "$3"',
].join("\n");

/** Mark the handled tip even when a newer push arrived while the host was waiting for the remote. */
export const MARK_OUTBOX_SCRIPT = [
	'set -e',
	'cd "$1"',
	'outbox=.git/neuve-outbox',
	'if [ -n "${4-}" ]; then',
	'	git --git-dir="$outbox" config --local "neuve.$2.forwarded" "locked $4"',
	'	exit 0',
	'fi',
	'log="$outbox/logs/$2"',
	'last=$(grep -E "^[^ ]+ $3 |\tneuve rollback $3$" "$log" | tail -n 1)',
	'if [ -z "$last" ]; then',
	'	mark=$(git --git-dir="$outbox" config --local --get "neuve.$2.forwarded")',
	'	[ "${mark#locked }" != "$mark" ] && [ -f "$log" ] && [ ! -L "$log" ] || exit 1',
	lockedOffset,
	'	last="locked $offset"',
	'	[ "$(git --git-dir="$outbox" show-ref --verify --hash "$2")" = "$3" ] || exit 1',
	'fi',
	'git --git-dir="$outbox" config "neuve.$2.forwarded" "$last"',
	'pending=$3',
	clearForce,
].join("\n");

/** The file calls that can change what a clone's working tree holds. */
const CHANGES = new Set(["writeFile", "appendFile", "truncateFile", "renameFile", "remove"]);

/** Where the door keeps the working tree of a chat's clone of `cwd`, beside its commits. */
const workName = (channel: string, chat: number, cwd: string) => `${agentName(channel, chat, cwd)}-work`;

/** The refs, in the mirror and the project, where a chat's clone of `cwd` sends its commits and its working tree. */
export const chatRefs = (channel: string, chat: number, cwd: string) => ({
	head: agentRef(agentName(channel, chat, cwd)),
	work: agentRef(workName(channel, chat, cwd)),
});

/** Git pattern for a chat’s refs, or every chat of this channel at final teardown. */
export const chatRefsPattern = (channel: string, chat: number | "*") => `refs/neuve/agents/${digest(channel).slice(0, 12)}-${chat}-*`;

/** Drop only the refs we observed. A concurrent change aborts Git's transaction. */
async function forgetRefs(repository: string, patterns: string[], signal?: AbortSignal) {
	signal?.throwIfAborted();
	const listed = await git(repository, ["for-each-ref", "--format=delete %(refname) %(objectname)", ...patterns]);
	if (listed.status !== 0) throw new Error(listed.stderr.trim() || "Could not list the chat's Git refs.");
	if (!listed.stdout) return;
	signal?.throwIfAborted();
	const dropped = await git(repository, ["update-ref", "--no-deref", "--stdin"], [], undefined, undefined, listed.stdout);
	if (dropped.status !== 0) throw new Error(dropped.stderr.trim() || "Could not remove the chat's Git refs.");
}

/**
 * What a teardown did: nothing is left, or the isolate was kept for the reason given. With `saved`,
 * all its work the host holds is saved and its refs are gone, and only its VM waits for the runtime.
 */
export type Teardown = { kept?: string; saved?: true };

export type TeardownOptions = {
	root: string;
	/** Storage cleanup never interrupts running guests or removes a replacement for the one selected. */
	cleanup?: { action: "prune" | "purge"; unchanged(): Promise<boolean> };
	channel: string;
	project: string;
	chat: number;
	admit?: AdmitIsolate;
	lanes?: Lanes;
	container?: Container;
	/** The runtime can't be asked, so only what the host holds of the isolate is cleaned up. */
	absent?: boolean;
	/** With `absent`, as a delete asks: once every chat's work is saved, the VMs are left to the runtime's own tooling and the host's lists of their clones go. */
	abandon?: boolean;
	/** The channel left its isolates, so no isolate will take up a plan's lane: its snapshot waits under the chat's own name, as any other folder's does. */
	left?: boolean | "legacy";
	log: Log;
	signal?: AbortSignal;
};

/** How the message of a snapshot made from what a clone last sent starts. The VM's own snapshot, which holds all of that and anything later, replaces it. */
const SENT = "Work last sent from ";

/** Either side of an interrupted removal can still be the current recovery point. */
const recoveryPoints = (marker: string) => marker.split(" ", 2).filter(ref => /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(ref));

/** The snapshot waiting at `ref` when it was made from what a clone last sent, which only a teardown with the VM replaces. */
async function sentAt(repository: string, ref: string) {
	const [commit, made] = (await run(["git", "-C", repository, "log", "-1", "--format=%H%n%an %at %s", ref, "--"])).stdout.split("\n");
	return made?.startsWith(`Neuve 0 ${SENT}`) ? commit! : "";
}

/**
 * The snapshot of a chat's clone of `cwd` made from what it last sent to `project`, for when its VM
 * can't be asked: one commit of the sent working tree on the sent commits, as snapshotScript
 * shapes it. Without a working tree sent on the commits, `snapshot` is the head itself. Nothing
 * when the clone sent nothing, and `submodule` when its work holds one, whose own work only the VM
 * has. An unverified send still needs its mirror, even when the project holds an older copy.
 */
async function sentSnapshot(project: string, mirror: string, refs: ReturnType<typeof chatRefs>, cwd: string, saved: string[], left: TeardownOptions["left"], signal?: AbortSignal) {
	const git = ["env", "GIT_NO_LAZY_FETCH=1", "git", "-C", project, "--no-replace-objects"];
	const commit = async (revision: string) => (await run([...git, "rev-parse", "--verify", "--quiet", `${revision}^{commit}`], undefined, signal)).stdout.trim();
	const [head, work] = await Promise.all([commit(refs.head), commit(refs.work)]);
	const current = head && work && await commit(`${work}^`) === head;
	let earlier = "";
	let checkModules = !left || !!work;
	const makeSnapshot = (tree: string, parent: string, message: string) => must([
		"env", "GIT_AUTHOR_NAME=Neuve", "GIT_AUTHOR_EMAIL=neuve@localhost", "GIT_COMMITTER_NAME=Neuve", "GIT_COMMITTER_EMAIL=neuve@localhost",
		"GIT_AUTHOR_DATE=@0 +0000", "GIT_COMMITTER_DATE=@0 +0000",
		...git, "commit-tree", tree, "-p", parent, "-m", message,
	], undefined, signal);
	if (!await missingStore(mirror)) {
		// A send reaches the mirror first. A retry can find the project copy under a different name.
		const received = await run(["git", "-C", mirror, "--no-replace-objects", "for-each-ref", "--format=%(refname) %(objectname) %(tree) %(parent)", refs.head, refs.work], undefined, signal);
		if (received.code !== 0 || received.stderr.trim()) return "unverified" as const;
		const retained = async (commit: string) => {
			const held = await run([...git, "for-each-ref", "--count=1", `--contains=${commit}`, "refs/heads", "refs/remotes", "refs/tags", "refs/neuve/snapshots"], undefined, signal);
			return held.code === 0 && !!held.stdout.trim();
		};
		for (const line of received.stdout.trim().split("\n").filter(Boolean)) {
			const [name, tip, tree, parent, other] = line.split(" ");
			// A failed final send drops only the project’s work ref. Only an earlier lane move left a mirror copy on success.
			if (name === refs.work && left !== "legacy") checkModules = true;
			if (tip && (name === refs.head ? tip === head : current && tip === work)) continue;
			if (tip && await retained(tip)) continue;
			// A draft can have the same tree as a lane while undoing an unlanded commit in its parent.
			if (tree && parent && !other && (parent === head || await retained(parent))) {
				const copies = current && parent === head ? [refs.work, ...saved] : saved;
				const unchanged = tree === await must([...git, "rev-parse", `${parent}^{tree}`], undefined, signal);
				if (unchanged || (await must([...git, "for-each-ref", "--format=%(tree)", ...copies], undefined, signal)).split("\n").includes(tree)) {
					// Older guests put a deterministic teardown snapshot on the head ref. An empty user commit there still needs saving.
					if (name === refs.work || tip === await makeSnapshot(tree, parent, `Snapshot of ${cwd} before its isolate was torn down`)) continue;
				}
				// Earlier moves retired the project ref only. Preserve that draft separately if the user later changed the lane.
				if (left && !work && head === parent && name === refs.work && tip) {
					// Git can prune the unreferenced commit in the project while its mirror still holds it.
					if (await commit(tip) !== tip) {
						const fetched = await run([...git, "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", mirror, tip], undefined, signal);
						if (fetched.code !== 0 || await commit(tip) !== tip) return "unverified" as const;
					}
					earlier = tip;
					continue;
				}
			}
			return "unverified" as const;
		}
	}
	if (!head) return undefined;
	const draft = earlier || (current ? work : "");
	// An unmoved checkout or missing drive can still hold edits inside a submodule even when its link never changed.
	if (checkModules) {
		for (const revision of draft ? [head, draft] : [head]) {
			if (/^160000 /m.test(await must([...git, "ls-tree", "-r", revision], undefined, signal))) return "submodule" as const;
		}
	}
	const snapshot = draft ? await makeSnapshot(`${draft}^{tree}`, head, `${SENT}${cwd}, saved while its isolate could not be torn down`) : head;
	return { head, snapshot, current: !!current };
}

const controllerCleanups = new SharedWork<Teardown, unknown>();

/** A failed exit check keeps its place for the next cleanup of this guest. */
type ControllerPlace = { place: AgentPlace; waiting: boolean };
const controllerPlaces = new Map<string, ControllerPlace>();

async function releaseControllerPlace(key: string, held?: ControllerPlace) {
	if (!held || controllerPlaces.get(key) !== held) return;
	controllerPlaces.delete(key);
	await held.place.release();
}

/**
 * Tears down a chat's isolate. First the work of each folder cloned into it leaves through the door
 * as a snapshot commit on its HEAD, when it holds uncommitted work, a HEAD no branch in the project
 * holds, or a submodule whose HEAD no branch, remote-tracking ref or tag of its repository holds; once every folder is saved, each snapshot waits at `refs/neuve/snapshots/<key>` in the
 * project, keyed as `snapshotKey` says. Each submodule `submodules` gives leaves first, as its own
 * snapshot under the same name in its repository, and the folder's snapshot points at it. Then the VM,
 * the mirror refs and the list of clones are deleted. Prune and Purge keep the chat's project
 * refs until the channel ends so the next sandbox can resume. When a folder's work can't leave, or a folder holds
 * work while an earlier snapshot of the same place waits, the isolate is kept and stopped, nothing of
 * it is deleted, and no snapshot ref of this run stays. A VM whose folders the host never listed is kept, since its
 * work can't be found. The VM is stopped on every path that does not delete it. Running it again
 * after it stopped part way does what was left: the same work gives the same snapshot.
 *
 * With `absent`, the VM can't be asked or removed, so the isolate is kept with its list of clones
 * until a teardown with the runtime back, and marked `saved` when its VM is all that waits. What needs no container is still done: each
 * folder's snapshot is made from the commits and working tree it last sent, and the chat's refs are
 * deleted. The teardown with the container back replaces that snapshot with the VM's own. A folder whose unlanded commits came without their working tree, or whose work holds a
 * submodule, keeps the chat's refs too, since only the VM has the rest.
 */
export async function teardown(options: TeardownOptions): Promise<Teardown> {
	if (options.absent || !isolateRuntime(options.container).kvm) return teardownGuest(options);
	const { outcome } = await controllerCleanups.run({
		scope: options.root, key: isolateName(options.channel, options.chat),
		...(options.signal ? { signal: options.signal } : {}),
		run: async signal => ({ kind: "succeeded", value: await teardownGuest({ ...options, signal }) }),
	});
	if (outcome.kind === "failed") throw outcome.error;
	return outcome.value;
}

async function teardownGuest(
	{ root, channel, project, chat, lanes, admit, cleanup, container = localContainer, absent = false, left = false, log, signal }: TeardownOptions,
	worker?: { forced: Set<number>; retain(place: AgentPlace): void },
): Promise<Teardown> {
	const name = isolateName(channel, chat);
	const keepChat = cleanup !== undefined;
	const capture = snapshotScript(keepChat);
	// An external checkout can hold the only copy of a draft. A link back to the parent belongs to the parent snapshot.
	const captureSubmodule = `if [ -f "$1" ]; then echo gone; exit 0; fi
if [ -L "$1" ] && { [ ! -d "$1" ] || [ "$1" -ef "$3" ]; }; then echo gone; exit 0; fi
set -- "$1" "$2"
` + capture;
	const captured = (output: string, cwd: string) => {
		// The command runner retains the tail of long output. Keep the four result lines after any omitted refs.
		const refs = output.replace(/\n$/, "").split("\n");
		const [branch = "", head, snapshot, restored = ""] = refs.splice(-4);
		if (refs.length) log("warn", "isolate.snapshot.skipped", { chat, isolate: name, cwd, refs });
		return { branch, head, snapshot, restored };
	};
	const mirror = mirrorOf(root, project, container, name);
	let listed: Set<string> | undefined;
	/** The submodule mirrors this teardown saved into, whose chat refs go with the project's. */
	const touched = new Set<string>();
	const started = performance.now();
	const runtime = isolateRuntime(container);
	const { cli } = runtime;
	const inspect = () => runtime.state(name, channel, chat, argv => run(argv, undefined, signal));
	let state = absent ? undefined : await inspect();
	const key = join(root, name);
	const retained = !worker && runtime.kvm && !absent ? controllerPlaces.get(key) : undefined;
	if (state === "stopped" || state === "missing") await releaseControllerPlace(key, retained);
	if (state === "unplaced" || state === "residue") {
		if (cleanup && !await cleanup.unchanged()) return { kept: "The guest changed. Refresh storage and try again." };
		state = await recoverGuest(runtime, root, name, state, signal);
		cleanup = undefined;
	}
	if (cleanup && state !== "stopped" && state !== "exited") return { kept: "The guest is no longer stopped." };
	const place = state && state !== "missing" && state !== "running"
		? await admit?.({ chat, folder: project, command: `${runtime.name} start ${name}`, signal: signal ?? new AbortController().signal })
		: undefined;
	const { noteForced, forcedExit, stopGuest } = guestStops(runtime, channel, log, worker?.forced);
	let needsExitCheck = false;
	await using _place = { async [Symbol.asyncDispose]() {
		if (needsExitCheck) {
			const after = await inspect().catch(() => undefined);
			if (after !== "stopped" && after !== "missing") {
				log("warn", "isolate.stop.failed", { chat, isolate: name, message: "Could not confirm guest exit during teardown." });
				if (worker) return place && worker.retain(place);
				const held = place ? { place, waiting: false } : controllerPlaces.get(key);
				if (!held || held.waiting) return;
				// A direct cleanup has no worker to retry the stop. Wait for the pinned guest, even after cancellation.
				held.waiting = true;
				controllerPlaces.set(key, held);
				void run([...cli, "wait", name]).then(result => {
					if (result.code !== 0 && !runtime.missing(result.stderr)) throw new Error(result.stderr || "Guest exit unknown");
					return releaseControllerPlace(key, held);
				}).catch(error => {
					held.waiting = false;
					log("warn", "isolate.stop.wait.failed", { chat, isolate: name, message: String(error) });
				});
				return;
			}
		}
		await releaseControllerPlace(key, retained);
		await place?.release();
	} };
	// A stopped guest can disappear or be replaced while its snapshot waits for capacity.
	if (place) state = await inspect();
	if (cleanup && ((state !== "stopped" && state !== "exited") || !await cleanup.unchanged())) {
		return { kept: "The guest changed. Refresh storage and try again." };
	}
	if (state !== "missing") {
		needsExitCheck = runtime.kvm && !absent;
		if (!absent && state !== "running") {
			try {
				await guestCall(runtime, ["start", name], place, signal);
			} catch (error) {
				if (error instanceof ForcedStop) {
					noteForced(chat);
					needsExitCheck = false;
				}
				throw error;
			}
		}
		let stopAttempted = false;
		const stop = async () => {
			if (absent || stopAttempted) return;
			stopAttempted = true;
			await stopGuest(chat, signal);
			needsExitCheck = false;
		};
		const kept = async (reason: string) => {
			log("warn", "isolate.kept", { chat, isolate: name, reason, ms: Math.round(performance.now() - started) });
			await stop();
			return { kept: reason };
		};
		type Saved = { cwd: string; branch: string; ref: string; snapshot: string; restored: string; repository: string };
		const written: (Pick<Saved, "repository" | "ref" | "snapshot"> & { old: string })[] = [];
		const markers: string[] = [];
		const manual = new Set<Saved>();
		const current = async (repository: string, ref: string) =>
			(await run(["git", "-C", repository, "rev-parse", "--verify", "--quiet", ref], undefined, signal)).stdout.trim();
		const obsolete: Pick<Saved, "repository" | "ref" | "snapshot">[] = [];
		// Restore only refs still pointing at our write, including a prior copy made without the VM.
		const undo = async () => {
			for (const { repository, ref, snapshot, old } of written.splice(0).reverse()) {
				const result = await run(["git", "-C", repository, "update-ref", "--no-deref", ...(old ? [ref, old] : ["-d", ref]), snapshot]);
				if (result.code !== 0) log("warn", "isolate.snapshot.kept", { chat, ref, snapshot, reason: result.stderr.trim() });
			}
		};
		try {
			if (!absent) await runtime.verify(name, args => must([...cli, ...args], undefined, signal));
			listed = await readClones(clonesOf(root, name)).catch(() => undefined);
			if (listed === undefined) return await kept("The host has no list of the folders cloned into it, so their work can't be saved.");
			const saves: Saved[] = [];
			// A runtime can disappear with its drive. Moving the channel then proves nothing about unsent submodule work.
			const movedToHost = absent && left && !(typeof container === "object" && container.store && await missingStore(container.store));
			for (const cwd of listed) {
				const ref = snapshotRef(left ? agentName(channel, chat, cwd) : snapshotKey(lanes, channel, chat, cwd));
				// Each submodule leaves first, as its own snapshot, and the folder's snapshot points at it.
				const links: string[] = [];
				const inner: (Saved & { held: boolean })[] = [];
				const missing = (submodule: string) => log("warn", "isolate.submodule.skipped", { chat, isolate: name, cwd, submodule });
				if (absent) {
					const lane = left && laneAt(lanes, cwd);
					const saved = lane ? [ref, snapshotRef(lane.branch), `refs/heads/${lane.branch}`] : [ref];
					const move = movedToHost && lane && left === "legacy" ? "legacy" : movedToHost;
					const sent = await sentSnapshot(project, mirror, chatRefs(channel, chat, cwd), cwd, saved, move, signal);
					if (sent === "unverified") return await kept(`Work in its clone of ${cwd} reached the host but could not be verified in the project. Its Git mirror was kept. Check the project and sandbox storage. Reconnect any missing drive and restart the sandbox runtime if needed. Verify your work before retrying.`);
					if (sent === "submodule") return await kept(`Its clone of ${cwd} holds a submodule, whose work waits in its VM for ${runtime.name}.`);
					if (!sent) continue;
					const landed = await must(["git", "-C", project, "for-each-ref", "--count=1", "--contains", sent.head, "refs/heads"], undefined, signal);
					// A mirror alone can hold an older draft after a failed final send.
					if (!landed && !sent.current) return await kept(`Its clone of ${cwd} holds commits no branch holds, and its working tree waits in its VM for ${runtime.name}.`);
					const [tree, base] = await Promise.all([sent.snapshot, sent.head].map((commit) => must(["git", "-C", project, "rev-parse", `${commit}^{tree}`], undefined, signal)));
					if (landed && tree === base) continue;
					saves.push({ cwd, branch: "", ref, snapshot: sent.snapshot, restored: "", repository: project });
					continue;
				}
				for (const module of await submodules(project, mirror, async () => (await source(project, lanes, cwd, hostedContainer(container))).commit, missing, signal)) {
					const clone = `${cwd}/${module.path}`;
					await seed(module, hostedContainer(container), signal);
					touched.add(module.mirror);
					const saved = await run([...cli, "exec", name, "sh", "-c", captureSubmodule, "sh", clone, `${MIRROR}/modules/${module.name}`, cwd], undefined, signal);
					if (saved.code !== 0) return await kept(`Its clone of ${clone} ${saved.code === 3 ? saved.stderr.trim() : `could not be saved: ${saved.stderr.trim() || `exit ${saved.code}`}`}.`);
					const { branch, head, snapshot, restored } = captured(saved.stdout, clone);
					if (!head || !snapshot) {
						log("warn", "isolate.clone.gone", { chat, isolate: name, cwd: clone });
						continue;
					}
					const pushed = await receiveFromIsolate({
						isolate: name, clone, container, repository: module.mirror, chat: agentName(channel, chat, clone), revision: snapshot,
						...(signal ? { signal } : {}),
					});
					if (pushed.refused) return await kept(`The work in its clone of ${clone} could not leave through the door:\n${pushed.refused}`);
					await must(["git", "-C", module.repository, "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", module.mirror, pushed.ref], undefined, signal);
					const [tree, base] = await Promise.all([snapshot, head].map((commit) => must(["git", "-C", module.repository, "rev-parse", `${commit}^{tree}`], undefined, signal)));
					links.push(module.path, tree === base ? head! : snapshot);
					// A commit made in the isolate is held only by refs this teardown deletes, so it leaves with the folder's snapshot.
					const held = (await must(["git", "-C", module.repository, "for-each-ref", "--count=1", "--contains", head!, "refs/heads", "refs/remotes", "refs/tags"], undefined, signal)) !== "";
					inner.push({ cwd: clone, branch, ref, snapshot, restored, repository: module.repository, held });
				}
				const saved = await run([...cli, "exec", name, "sh", "-c", capture, "sh", cwd, MIRROR, ...links], undefined, signal);
				if (saved.code !== 0) return await kept(`Its clone of ${cwd} ${saved.code === 3 ? saved.stderr.trim() : `could not be saved: ${saved.stderr.trim() || `exit ${saved.code}`}`}.`);
				const { branch, head, snapshot, restored } = captured(saved.stdout, cwd);
				if (!head || !snapshot) {
					log("warn", "isolate.clone.gone", { chat, isolate: name, cwd });
					continue;
				}
				const push = pushBranch(lanes, cwd);
				if (push) {
					const lane = `refs/heads/${push}`;
					const queued = await run([...cli, "exec", name, "sh", "-c", QUEUED_PUSH, "sh", cwd, head, lane], undefined, signal);
					if (queued.code !== 0 || queued.stderr.trim()) return await kept(`Its clone of ${cwd} could not check its queued push.`);
					const [target, tip] = queued.stdout.trim().split(" ");
					// The controller can already hold a forwarded tip outside the guest's mirror.
					if (target === lane) {
						const held = tip && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(tip) && await run([
							"env", "GIT_NO_LAZY_FETCH=1", "git", "-C", project, "--no-replace-objects", "for-each-ref", "--count=1",
							`--contains=${tip}`, "refs/heads", "refs/remotes", "refs/tags",
						], undefined, signal);
						if (!held || held.code !== 0 || !held.stdout.trim()) return await kept(`Its clone of ${cwd} may hold the only copy of a queued push to ${push}.`);
					}
				}
				// A teardown sends a working tree. A skipped prune must leave the clone's actual commit ref untouched.
				const pushed = await receiveFromIsolate({
					isolate: name, clone: cwd, container, repository: mirror, chat: workName(channel, chat, cwd), revision: snapshot,
					...(signal ? { signal } : {}),
				});
				if (pushed.refused) return await kept(`The work in its clone of ${cwd} could not leave through the door:\n${pushed.refused}`);
				await must(["git", "-C", project, "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", mirror, pushed.ref], undefined, signal);
				// A restored guest initializes each checkout from its own commit, which can differ from the host branch.
				if (inner.length) {
					const modules = await submodules(project, mirror, async () => head, missing, signal);
					for (const saved of inner) {
						if (modules.some(item => item.repository === saved.repository && `${cwd}/${item.path}` === saved.cwd)) continue;
						if (keepChat) return await kept(`The latest commit cannot restore the submodule at ${saved.cwd}. Restore its registration and link in a commit. Otherwise, back up the checkout and its Git history outside the sandbox, including any data in .git/modules, before removing them.`);
						manual.add(saved);
					}
				}
				for (let index = 0; index < links.length; index += 2) {
					const linked = await run(["git", "-C", project, "rev-parse", `${snapshot}:${links[index]}`], undefined, signal);
					if (linked.stdout.trim() !== links[index + 1]) return await kept(`Its clone of ${cwd} gave a snapshot that does not point at the saved work of ${links[index]}.`);
				}
				const [tree, base] = await Promise.all([snapshot, head].map((commit) => must(["git", "-C", project, "rev-parse", `${commit}^{tree}`], undefined, signal)));
				const held = await must(["git", "-C", project, "for-each-ref", "--count=1", "--contains", head!, "refs/heads"], undefined, signal);
				// Once the channel left its isolates, archiving the lane's folder saves the work that moved there under its branch.
				const archived = left && laneAt(lanes, cwd);
				const lane = archived ? snapshotRef(archived.branch) : "";
				const moved = lane !== "" && (await run(["git", "-C", project, "rev-parse", "--quiet", `${lane}^`, `${lane}^{tree}`], undefined, signal)).stdout.trim() === `${head}\n${tree}`;
				if (!inner.some(each => manual.has(each)) && (moved || tree === base && held && inner.every((each) => each.held))) {
					// A clean clone supersedes its earlier drafts.
					for (const each of [{ restored, repository: project }, ...inner]) {
						const snapshot = await current(each.repository, ref);
						if (snapshot && (recoveryPoints(each.restored).includes(snapshot) || snapshot === await sentAt(each.repository, ref))) {
							obsolete.push({ repository: each.repository, ref, snapshot });
						}
					}
					continue;
				}
				// A submodule's ref is written before the lane's that points at it.
				saves.push(...inner, { cwd, branch, ref, snapshot, restored, repository: project });
			}
			if (cleanup?.action === "prune" && saves.length) return await kept("This guest has work that needs a snapshot.");
			// Publish only once every folder has been saved.
			for (const save of saves) {
				const now = await current(save.repository, save.ref);
				// A ref this clone was restored from is its own, left by a restore that stopped before deleting it.
				const old = now && (now === save.snapshot || recoveryPoints(save.restored).includes(now) || now === await sentAt(save.repository, save.ref)) ? now : "";
				if (now !== save.snapshot && (now !== old || (await run(["git", "-C", save.repository, "update-ref", "--no-deref", save.ref, save.snapshot, old], undefined, signal)).code !== 0)) {
					await undo();
					return await kept(`Its clone of ${save.cwd} holds work, and an earlier snapshot of ${save.branch || "it"} at ${save.ref} was never restored.`);
				}
				if (now !== save.snapshot) written.push({ ...save, old });
				markers.push(save.cwd, old && old !== save.snapshot ? `${save.snapshot} ${old}` : save.snapshot);
				log("info", "isolate.snapshot", { chat, isolate: name, cwd: save.cwd, branch: save.branch, repository: save.repository, ref: save.ref, snapshot: save.snapshot });
			}
			if (!absent) {
				// If the engine goes away during deletion, a surviving clone can still identify its own save.
				if (markers.length) await must([...cli, "exec", name, "sh", "-ec", [
					'while [ "$#" -gt 0 ]; do',
					'  dir=$(git -C "$1" rev-parse --absolute-git-dir)',
					'  file=$(mktemp "$dir/neuve-restored.XXXXXX")',
					'  printf %s "$2" > "$file"',
					'  test ! -d "$dir/neuve-restored" && mv -f "$file" "$dir/neuve-restored" || exit 1',
					'  shift 2',
					'done',
				].join("\n"), "sh", ...markers], undefined, signal);
				for (const { repository, ref, snapshot } of obsolete) {
					await must(["git", "-C", repository, "update-ref", "--no-deref", "-d", ref, snapshot], undefined, signal);
					written.push({ repository, ref, snapshot: "", old: snapshot });
				}
				await runtime.removing(name);
			}
		} catch (error) {
			await stop().catch(() => {});
			await undo();
			throw error;
		}
		const deleted = !absent ? await run([...cli, ...runtime.remove(name)], undefined, signal) : { code: 0, stderr: "" };
		const failed = deleted.code !== 0 && !runtime.missing(deleted.stderr);
		if (failed) {
			if (forcedExit(chat, deleted.code)) needsExitCheck = false;
			else await stop().catch(() => {});
			// A failed command can still have removed the guest. Keep the new snapshots if unsure.
			const retained = await inspect().catch(() => undefined);
			if (retained === "stopped" || retained === "exited" || retained === "running") {
				await undo();
				manual.clear();
			}
		}
		for (const { repository, ref, snapshot, cwd } of manual) {
			log("warn", "isolate.submodule.recovery", { chat, isolate: name, cwd, repository, ref, snapshot });
		}
		if (failed) throw new Error(`container delete failed: ${deleted.stderr.trim() || `exit ${deleted.code}`}`);
		needsExitCheck = false;
		if (!absent) await runtime.discard(name);
	}
	// A hosted mirror leaves as a whole. A retry can meet a partially removed bare repository.
	const shared = !absent && hostedContainer(container) ? [] : [mirror, ...touched].filter((each) => existsSync(each));
	// Storage cleanup leaves the chat live. Its Diff, forks and landing checks read the project refs.
	for (const repository of keepChat ? shared : [project, ...shared]) {
		// The VM's clones borrow what its own refs in the mirror hold, so those stay with it.
		await forgetRefs(repository, [chatRefsPattern(channel, chat), ...(absent ? [] : [`refs/neuve/isolates/${name}`, `refs/neuve/isolates/${name}-*`])], signal);
	}
	if (absent) return { kept: `Its VM can only be removed with ${runtime.name}, which isn't running.`, saved: true };
	if (hostedContainer(container)) await rm(mirror, { recursive: true, force: true });
	await forgetClones(root, channel, chat, mirror, listed);
	log("info", "isolate.torn.down", { chat, isolate: name, ms: Math.round(performance.now() - started) });
	return {};
}

/** A clone list pins the guest's storage even when the engine can no longer see that guest. */
export async function clonedChats(root: string, channel: string) {
	const prefix = isolateName(channel, 0).slice(0, -1);
	const names = await readdir(join(root, "clones")).catch((error: NodeJS.ErrnoException) => {
		if (error.code === "ENOENT") return [];
		throw error;
	});
	return names.filter(name => name.startsWith(prefix) && /^\d+$/.test(name.slice(prefix.length)))
		.map(name => Number(name.slice(prefix.length)));
}

/** Every folder a channel's chats cloned into their isolates, by chat, from the host's clone lists under `root`. */
export async function clonedFolders(root: string, channel: string): Promise<{ chat: number; cwd: string }[]> {
	const found: { chat: number; cwd: string }[] = [];
	for (const chat of await clonedChats(root, channel)) {
		const listed = await readClones(clonesOf(root, isolateName(channel, chat)));
		for (const cwd of listed) found.push({ chat, cwd });
	}
	return found;
}

/** A lane can restore and consume its snapshot between worker startup and its first shell call. */
export function planRecovery(project: string, lanes: Lanes | undefined, cwd: string) {
	const lane = laneAt(lanes, cwd);
	if (!lane?.name.startsWith("build-")) return;
	const ref = snapshotRef(lane.branch);
	return async () => {
		const saved = await run(["git", "-C", project, "show-ref", "--verify", "--quiet", ref]);
		if (saved.code === 0) return `\nWork saved for this lane remains in the project at ${ref}. Compare it with the current files before restoring it.\n`;
	};
}

/**
 * What each chat of a channel that left its isolates is told at its first shell call: where the
 * work of its isolates that was saved apart from its folders waits in the project's repository. That is the
 * chat's refs for commits or a draft that did not move, and every snapshot saved under the chat's
 * own name, which no isolate will restore; a snapshot's message names its folder.
 */
export async function leftBehind({ root, channel, project }: { root: string; channel: string; project: string }): Promise<Map<number, string>> {
	const waits = new Map<number, string[]>();
	const wait = (chat: number, line: string) => waits.set(chat, [...waits.get(chat) ?? [], line]);
	for (const { chat, cwd } of await clonedFolders(root, channel)) {
		const { head, work } = chatRefs(channel, chat, cwd);
		if ((await run(["git", "-C", project, "diff-tree", "--quiet", "--no-ext-diff", "--ignore-submodules=none", `${work}^`, work, "--"])).code === 1) {
			wait(chat, `${work} (edits last sent from ${cwd}. Compare with local files before restoring)`);
		}
		const sent = (await run(["git", "-C", project, "rev-parse", "--verify", "--quiet", `${head}^{commit}`])).stdout.trim();
		if (!sent) continue;
		const here = existsSync(join(cwd, ".git")) && (await run(["git", "-C", cwd, "merge-base", "--is-ancestor", sent, "HEAD"])).code === 0;
		if (!here) wait(chat, `${head} (the commits made in ${cwd})`);
	}
	const prefix = snapshotRef(`${digest(channel).slice(0, 12)}-`);
	const saved = await run(["git", "-C", project, "for-each-ref", "--format=%(refname)%00%(contents:subject)", `${prefix}*`]);
	for (const line of saved.stdout.split("\n").filter(Boolean)) {
		const [ref, subject] = line.split("\0");
		const chat = Number(ref!.slice(prefix.length).split("-")[0]);
		if (Number.isSafeInteger(chat)) wait(chat, `${ref} (${subject})`);
	}
	return new Map([...waits].map(([chat, lines]) => [chat, `\nWork this chat did in its isolate was saved apart from its folders when the channel left its isolates. It waits in the project's repository at:\n${lines.join("\n")}\n`]));
}

/**
 * Tears down every isolate of `channel`, as an archive or a delete does; returns those kept, by
 * chat. A chat whose VM is gone but whose clone list remains, as a teardown that failed part way
 * leaves it, is finished too. With `absent`, the chats are those with a clone list, and each is kept.
 * With `abandon` too, none is kept for its VM alone: when every chat's work is saved, the lists of
 * their clones go and each VM left behind is logged by name; when any chat's work could not be
 * saved, every list stays and only those chats are returned.
 */
export async function teardownChannel(options: Omit<TeardownOptions, "chat">): Promise<Map<number, string>> {
	const kept = new Map<number, string>();
	/** The chats whose work is saved, each kept only for its VM. */
	const waiting = new Map<number, string>();
	const listed = await clonedChats(options.root, options.channel);
	const container = options.container ?? localContainer;
	const runtime = isolateRuntime(container);
	const empty = !listed.length && runtime.kvm && runtime.store && await missingStore(runtime.store);
	const running = options.absent || empty ? [] : await channelChats(options.channel, container, false, options.signal);
	const pending = options.absent ? [] : await pendingChats(options.channel, runtime);
	for (const chat of new Set([...running, ...listed, ...pending])) {
		const { kept: reason, saved } = await teardown({ ...options, chat });
		if (reason) (saved ? waiting : kept).set(chat, reason);
	}
	// A pruned guest has neither a VM nor a clone list to enumerate when its channel ends.
	if (!kept.size && existsSync(join(options.project, ".git"))) {
		try {
			await forgetRefs(options.project, [chatRefsPattern(options.channel, "*")], options.signal);
		} catch (error) {
			options.signal?.throwIfAborted();
			// No unsaved clone depends on these refs. A linked checkout can outlive its repository.
			options.log("warn", "isolate.refs.kept", { channel: options.channel, reason: error instanceof Error ? error.message : String(error) });
		}
	}
	if (options.abandon && !kept.size) {
		for (const chat of waiting.keys()) {
			const isolate = isolateName(options.channel, chat);
			await rm(clonesOf(options.root, isolate), { force: true });
			options.log("warn", "isolate.abandoned", { chat, isolate });
		}
		return kept;
	}
	for (const [chat, reason] of waiting) options.log("warn", "isolate.kept", { chat, isolate: isolateName(options.channel, chat), reason });
	return options.abandon ? kept : new Map([...kept, ...waiting]);
}

async function pendingChats(channel: string, runtime: ReturnType<typeof isolateRuntime>) {
	const prefix = isolateName(channel, 0).slice(0, -1);
	return (await runtime.pending()).flatMap(name => {
		const chat = Number(name.slice(prefix.length));
		return Number.isSafeInteger(chat) && chat > 0 && name === isolateName(channel, chat) ? [chat] : [];
	});
}

/** The chats whose isolates `channel` has, by its VMs' labels; with `running`, only those running. */
async function channelChats(channel: string, container: Container, running: boolean, signal?: AbortSignal, log?: Log): Promise<number[]> {
	const runtime = isolateRuntime(container);
	const listed = await runtime.list(args => must([...runtime.cli, ...args], undefined, signal), channel);
	return listed.flatMap(({ configuration: { id, labels }, status }) => {
		const chat = labels["neuve.chat"];
		if (labels["neuve.channel"] !== channel || !chat || !/^[1-9]\d*$/.test(chat) || !Number.isSafeInteger(Number(chat))) return [];
		if (id !== isolateName(channel, Number(chat))) return [];
		if (runtime.kvm && status.state === "unavailable") {
			log?.("warn", "isolate.recover.unavailable", { chat: Number(chat), isolate: id });
		}
		if (running && status.state !== "running") return [];
		return [Number(chat)];
	});
}

class InvalidGuest extends Error {}
export class UnrecoveredPush extends Error {}
class ForcedStop extends Error {}

function guestStops(runtime: ReturnType<typeof isolateRuntime>, channel: string, log: Log, forced?: Set<number>) {
	function noteForced(chat: number) {
		forced?.add(chat);
		log("warn", "isolate.stop.forced", { chat, isolate: isolateName(channel, chat) });
	}

	/** KVM exit 4 confirms exit after escalation. Release its place but fail this worker's receipt. */
	function forcedExit(chat: number, code: number) {
		if (!runtime.kvm || code !== 4) return false;
		noteForced(chat);
		return true;
	}

	async function stopGuest(chat: number, signal?: AbortSignal, args = ["stop", "--time", "1", isolateName(channel, chat)]) {
		const command = [...runtime.cli, ...args];
		const result = await run(command, undefined, signal);
		if (forcedExit(chat, result.code)) return false;
		checked(command, result);
		return true;
	}

	return { noteForced, forcedExit, stopGuest };
}

export function isolates({ root, channel, project, lanes, shared = [], container = localContainer, ping = PING_INTERVAL, door, admit, checkCommand, checkStorage, planRef, neuve, log }: IsolateOptions): Isolates {
	const runtime = isolateRuntime(container);
	const { cli } = runtime;
	const forced = new Set<number>();
	const { noteForced, stopGuest } = guestStops(runtime, channel, log, forced);

	const hosted = hostedContainer(container);
	const unavailable = (error: unknown) => error instanceof StorageRefusal ? error.forChat
		: error instanceof UnrecoveredPush ? `Nothing ran. ${error.message}`
		: "This chat's isolate could not start, so nothing ran. " + (hosted
		? "Check the hosted VM runtime." : runtime.kata
		? "Check local Docker, Kata Containers and KVM."
		: "Apple's container has to be running: container system start");
	let pushLog: ReturnType<typeof pushOutcomeLog> | undefined;
	const image = `neuve-isolate:${digest(IMAGE)}`;
	const server = `${digest(SERVER + SHIM)}.js`;
	const mirrorFor = (name: string) => mirrorOf(root, project, container, name);
	const preparing = new SharedWork<void, unknown>();
	const tearing = new SharedWork<Teardown, unknown>();
	let fetching = Promise.resolve();
	/** Aborted when the host closes the isolates, which ends every start still in progress. */
	const closing = new AbortController();

	/**
	 * Makes the image, the server script and the mirror ready: one run shared by every start that
	 * needs it, which ends when the last start waiting on it leaves.
	 */
	const once = async (key: string, signal: AbortSignal, prepare: (shared: AbortSignal) => Promise<void>) => {
		const { outcome } = await preparing.run({ scope: "isolate", key, signal, run: async (shared) => {
			await prepare(shared);
			return { kind: "succeeded", value: undefined };
		} });
		if (outcome.kind === "failed") throw outcome.error;
	};
	const prepare = async (mirror: string, signal: AbortSignal) => {
		await once("image", signal, prepareOnce);
		await once(mirror, signal, shared => prepareMirror(mirror, shared));
	};
	const prepareOnce = async (signal: AbortSignal) => {
		const serverFile = join(root, "server", server);
		if (!existsSync(serverFile)) {
			await mkdir(join(root, "server"), { recursive: true });
			const temporary = `${serverFile}.${randomUUID()}.tmp`;
			await writeFile(temporary, SHIM, { mode: 0o755 });
			await rename(temporary, join(root, "server", "neuve"));
			await writeFile(temporary, SERVER);
			await rename(temporary, serverFile);
		}
		if (!runtime.kvm && (await run([...cli, "image", "inspect", image], undefined, signal)).code !== 0) {
			const recipe = join(root, "image", digest(IMAGE));
			await mkdir(recipe, { recursive: true });
			await writeFile(join(recipe, "Containerfile"), IMAGE);
			const started = performance.now();
			await must(runtime.build(image, recipe), undefined, signal);
			log("info", "isolate.image", { image, ms: Math.round(performance.now() - started) });
		}
	};

	/**
	 * Fetches `refspecs` from the host folder `from` into the mirror, one fetch at a time. Once
	 * `signal` aborts, its caller stops waiting and its fetch is killed or never starts.
	 */
	const fetchInto = (mirror: string, from: string, signal: AbortSignal, ...refspecs: string[]) => {
		const next = fetching.then(() => signal.aborted ? undefined : must([
			"git", "-C", mirror, "-c", "core.hooksPath=/dev/null", "fetch", "--quiet", "--no-tags", "--no-recurse-submodules", from, ...refspecs,
		], undefined, signal).then(() => undefined));
		fetching = next.catch(() => undefined);
		return until(next, signal);
	};

	/** The snapshot an earlier isolate left under `key`, and the commit it was saved on. */
	const saved = async (key: string) => {
		const ref = snapshotRef(key);
		const snapshot = (await run(["git", "-C", project, "rev-parse", "--verify", "--quiet", `${ref}^{commit}`])).stdout.trim();
		if (!snapshot) return undefined;
		const head = await must(["git", "-C", project, "rev-parse", "--verify", `${snapshot}^1`]);
		return { ref, snapshot, head };
	};

	/**
	 * A chat's micro-VM and the host's end of it, which owns how every call into it ends.
	 *
	 * A call first waits for the VM to come up. That wait ends when the VM is ready, when a step of
	 * starting it fails, when the host closes the isolates, or when the host cuts the isolate off.
	 * Until the server runs, only a stop cuts it off: a call the person stopped that is still
	 * unsettled two seconds later. A cut-off or a close kills the start's commands, and leaves the
	 * shared image build to the other starts still waiting on it, or kills it when none is. A start
	 * that hangs while no one stops a call waits on until the host closes.
	 *
	 * Once the server runs, a call ends when its reply arrives or when the link to the server ends,
	 * which fails every call in flight in the chat. The link ends when the server exits, or when the
	 * host cuts the isolate off: when the server's output or error output can't be read, when a line
	 * it sends is neither a pong nor a reply naming a call, when it misses the first minute of
	 * pings or three pings after its first pong, or when a call
	 * the person stopped is still unsettled two seconds later. A cut-off also kills the chat's
	 * container commands in flight. The next call starts a new server.
	 */
	class Isolate {
		readonly link = new Link(randomUUID());
		readonly name: string;
		readonly mirror: string;
		calls = 0;
		#server?: Bun.Subprocess<"pipe", "pipe", "pipe">;
		#clones = new Set<string>();
		#unheld = new Set<string>();
		#queue: Promise<unknown> = Promise.resolve();
		#stopping = false;
		#place: AgentPlace | undefined;
		#cut = new AbortController();

		constructor(readonly chat: ConversationId) {
			this.name = isolateName(channel, chat);
			this.mirror = mirrorFor(this.name);
		}

		/** Aborted when the isolate is cut off. */
		get cut(): AbortSignal {
			return this.#cut.signal;
		}

		/** Whether the workspace serving a call is still connected at delivery. */
		connected(): () => boolean {
			const child = this.#server;
			const cut = this.cut;
			return () => this.#server === child && child?.exitCode === null && !cut.aborted && this.link.attached;
		}

		/** Cuts the isolate off, as the class says. A `child` that is no longer the server is left alone. */
		cutOff(reason: string, child = this.#server): void {
			if (child !== this.#server) return;
			log("warn", "isolate.cut", { chat: this.chat, isolate: this.name, reason });
			this.#cut.abort();
			this.#cut = new AbortController();
			this.disconnectRelays();
			// `container exec` passes a plain kill on to the server, which a frozen server never acts on.
			child?.kill("SIGKILL");
			this.link.detach();
		}

		teardown(signal: AbortSignal, cleanup?: TeardownOptions["cleanup"]) {
			return this.#serial(async () => {
				const result = await teardownGuest({
					root, channel, project, chat: this.chat, ...(admit ? { admit } : {}), ...(lanes ? { lanes } : {}),
					...(cleanup ? { cleanup } : {}), container, log, signal,
				}, { forced, retain: place => { this.#place = place; } });
				if (!result.kept) await this.forget();
				return result;
			});
		}

		#serial<T>(work: () => Promise<T>): Promise<T> {
			const next = this.#queue.then(work, work);
			this.#queue = next.catch(() => undefined);
			return next;
		}

		ready(cwd: string, existingOnly?: true): Promise<void> {
			if (!existingOnly && !this.#stopping && this.link.attached && this.#clones.has(cwd)) return Promise.resolve();
			return this.#serial(async () => {
				if (!existingOnly && this.link.attached && this.#clones.has(cwd)) return;
				if (hosted && !existingOnly) {
					// The service owns the checkout. A restored chat can only select a lane it holds there.
					if (await realpath(project) !== project || !(await lstat(join(project, ".git"))).isDirectory())
						throw new Error("The hosted project must be its own checkout.");
					if (cwd !== project) {
						const lane = laneAt(lanes, cwd);
						if (!lane || resolve(cwd) !== cwd || (existsSync(cwd) && await realpath(cwd) !== cwd)
							|| (await neuve?.lane(this.chat, cwd))?.branch !== lane.branch)
							throw new Error("The hosted chat does not hold this work lane.");
					}
				}
				const started = performance.now();
				const signal = AbortSignal.any([this.#cut.signal, closing.signal]);
				const place = this.#place ?? await admit?.({ chat: this.chat, folder: project, command: `${runtime.name} exec ${this.name}`, signal });
				let state: string | undefined;
				try {
					signal.throwIfAborted();
					state = await this.#state(signal);
					if (state === "missing" && existingOnly) throw new FileReadError(410, "The chat's isolate is gone");
					if (state !== "running") await checkStorage?.();
					// A refused guest can still be running if removal failed. Recheck before attaching, never during an active connection.
					else if (!this.link.attached) await checkStorage?.(this.name);
					if (state === "missing") await this.#create(signal, place);
					else if (state !== "running") await guestCall(runtime, ["start", this.name], place, signal);
					this.#place = place;
				} catch (error) {
					if (error instanceof ForcedStop) {
						noteForced(this.chat);
						this.#place = undefined;
					} else if (runtime.kvm && state === "stopped") {
						// A failed boot may leave QEMU running if its cleanup could not confirm exit.
						const after = await this.#state(signal).catch(() => undefined);
						this.#place = after === "missing" || after === "stopped" ? undefined : place;
					}
					// A later inspection failure does not release a VM still serving another call.
					if (!this.#place) await place?.release();
					throw error;
				}
				if (!this.link.attached) {
					try {
						if (state !== "missing") await runtime.verify(this.name, args => must([...cli, ...args], undefined, signal));
					} catch (error) {
						await stopGuest(this.chat, signal).then(() => this.#release(), failure => {
							log("warn", "isolate.stop.failed", { chat: this.chat, isolate: this.name, message: String(failure) });
						});
						throw error;
					}
					// A VM made by an earlier build lacks this build's server script.
					await prepare(this.mirror, signal);
					this.#open();
				}
				if (existingOnly) return;
				// Listed before cloning, so a teardown never deletes a clone it can't find.
				if (!this.#clones.has(cwd)) await this.#remember(cwd);
				const cloned = !this.#clones.has(cwd) && await this.#clone(cwd, signal);
				this.#clones.add(cwd);
				log("info", "isolate.ready", {
					chat: this.chat, isolate: this.name, runtime: runtime.name, was: state, cloned, ms: Math.round(performance.now() - started),
				});
			});
		}

		async #state(signal: AbortSignal): Promise<string> {
			const state = await runtime.state(this.name, channel, this.chat, async argv => {
				const result = await run(argv, undefined, signal);
				// The KVM launcher reserves exit 3 for a retained guest whose identity cannot be verified.
				if (runtime.kvm && result.code === 3) throw new InvalidGuest(result.stderr.trim());
				return result;
			});
			return recoverGuest(runtime, root, this.name, state, signal);
		}

		async #create(signal: AbortSignal, place?: AgentPlace): Promise<void> {
			await prepare(this.mirror, signal);
			// The engine confirmed absence. An old clone list cannot belong to this unpublished replacement.
			if (runtime.store && !runtime.kvm) {
				await forgetClones(root, channel, this.chat, this.mirror);
				this.#clones.clear();
			}
			const mounts = [
				{ source: this.mirror, target: MIRROR },
				{ source: join(root, "server"), target: SERVER_DIR },
				...shared.filter(({ source }) => existsSync(source)),
			];
			// A refused or failed creation keeps its place until removal confirms the new guest exited.
			const remove = async (args: string[], cleanup?: AbortSignal) => {
				if (!runtime.kvm) return guestCall(runtime, args, place, cleanup);
				this.#place = place;
				await stopGuest(this.chat, cleanup, args);
				this.#place = undefined;
				return "";
			};
			await runtime.create(root, { name: this.name, memory: MEMORY, channel, chat: this.chat, image, mounts,
				...(runtime.kata && runtime.store ? { project } : {}),
				...(runtime.kata && lanes ? { lanes: lanes.lanes } : {}) },
				(args, cleanup) => cleanup ? remove(args, cleanup) : guestCall(runtime, args, place, signal), signal);
			try {
				await checkStorage?.(this.name);
			} catch (error) {
				// No command or clone has run in this new guest.
				try {
					await runtime.removing(this.name);
					await remove(runtime.remove(this.name));
					await runtime.discard(this.name);
				} catch (failure) {
					log("warn", "isolate.kept", { chat: this.chat, isolate: this.name, reason: String(failure) });
					await this.#remember().catch(reason => log("warn", "isolate.kept", { chat: this.chat, isolate: this.name, reason: String(reason) }));
				}
				throw error;
			}
			log("info", "isolate.create", { chat: this.chat, isolate: this.name, image, runtime: runtime.name });
		}

		#open(): void {
			const child = Bun.spawn([...cli, "exec", "--interactive", this.name, "bun", `${SERVER_DIR}/${server}`, "/usr/local/bin/neuve"], {
				env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
			});
			this.#server = child;
			const send = (message: unknown) => {
				const write = child.stdin.write(`${JSON.stringify(message)}\n`);
				return [write, child.stdin.flush()] as const;
			};
			this.link.attach(send);
			const active = new AbortController();
			void child.exited.then(() => active.abort());
			const signal = AbortSignal.any([this.cut, closing.signal, active.signal]);
			let answering: { id: number; sent: boolean; delivery: PromiseWithResolvers<boolean> } | undefined;
			const delivered = (written: boolean) => {
				answering?.delivery.resolve(written);
				answering = undefined;
			};
			signal.addEventListener("abort", () => delivered(false), { once: true });
			const answer = async ({ neuve: id, request }: NeuveCall) => {
				if (signal.aborted) return;
				const pending = { id, sent: false, delivery: Promise.withResolvers<boolean>() };
				const started = performance.now();
				answering = pending;
				const cwd = resolve(request.cwd);
				const clone = [...this.#clones].find(path => cwd === path || cwd.startsWith(path + "/"));
				const reply = await answerNeuve(request, {
					chat: this.chat, channel, project, clone, host: neuve, log, signal,
					files: this.link.env(`isolate:${this.name}`, clone ?? project),
					guest: [...cli, "exec", this.name],
					run: argv => run(argv, undefined, signal),
					push: (path, say) => this.push(path, { started, say(text) {
						say(text);
						return pending.delivery.promise;
					} }),
				});
				if (signal.aborted) return;
				pending.sent = true;
				const [bytes, flushed] = await Promise.all(send({ neuve: id, reply }));
				if (bytes <= 0 && flushed <= 0) throw new Error("The isolate server's input is closed.");
			};
			// A frozen server keeps its pipe open, so only its answers to pings show it is alive.
			let remaining = SERVER_START / PING_INTERVAL;
			const pinger = setInterval(() => {
				if (remaining-- <= 0) {
					clearInterval(pinger);
					return this.cutOff("it stopped answering pings", child);
				}
				try {
					child.stdin.write(`${PING}\n`);
					void child.stdin.flush();
				} catch {}
			}, ping);
			void child.exited.then(() => clearInterval(pinger));
			const tooLong = () => this.cutOff("a reply line too long to be one", child);
			void (async () => {
				// Only a new chunk is searched for a line's end, so a long line is never rescanned.
				let held: string[] = [];
				let length = 0;
				const workspace = '{"call":';
				let prefix = "";
				const fits = (part: string) => {
					length += Buffer.byteLength(part);
					if (prefix.length < workspace.length) prefix += part.slice(0, workspace.length - prefix.length);
					return length <= (prefix === workspace ? MAX_LINE : MAX_NEUVE_LINE);
				};
				for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
					const lines = chunk.split("\n");
					const rest = lines.pop()!;
					for (const part of lines) {
						if (!fits(part)) return tooLong();
						const line = held.join("") + part;
						held = [];
						const bytes = length;
						length = 0;
						prefix = "";
						if (!line) continue;
						if (line === PONG) {
							remaining = STALE / PING_INTERVAL;
							continue;
						}
						try {
							const reply: unknown = JSON.parse(line);
							if (typeof reply === "object" && reply && "neuve" in reply) {
								if ("written" in reply) {
									const receipt = NeuveDelivery.safeParse(reply);
									if (!receipt.success || !answering?.sent || receipt.data.neuve !== answering.id)
										return this.cutOff("invalid neuve delivery report", child);
									delivered(receipt.data.written);
									continue;
								}
								if (answering) return this.cutOff("a second neuve request before the first reply", child);
								if (bytes > MAX_NEUVE_LINE) return tooLong();
								const call = NeuveCall.safeParse(reply);
								if (!call.success) return this.cutOff("invalid neuve request", child);
								void answer(call.data).catch(() => {
									delivered(false);
									this.cutOff("could not answer neuve", child);
								});
							} else if (isReply(reply)) this.link.receive(reply);
							else return this.cutOff("a line that names no call", child);
						} catch (error) {
							return this.cutOff(`a reply that isn't one: ${String(error)}`, child);
						}
					}
					if (!fits(rest)) return tooLong();
					if (rest) held.push(rest);
				}
			})().catch((error: unknown) => this.cutOff(`its output could not be read: ${String(error)}`, child));
			void (async () => {
				const stderr = (await tail(child.stderr, 2000).catch((error: unknown) => {
					this.cutOff(`its error output could not be read: ${String(error)}`, child);
					return "";
				})).trim();
				const code = await child.exited;
				if (this.#server !== child) return;
				this.#server = undefined;
				this.link.detach();
				this.#clones.clear();
				log(this.#stopping ? "info" : "warn", "isolate.server.exit", {
					chat: this.chat, isolate: this.name, code, ...(stderr ? { stderr } : {}),
				});
			})();
		}

		/** A refused new guest has an empty list. A missing list cannot prove that teardown is safe. */
		async #remember(cwd?: string): Promise<void> {
			const file = clonesOf(root, this.name);
			if (cwd && (await readClones(file).catch(() => undefined))?.has(cwd)) return;
			await mkdir(join(root, "clones"), { recursive: true });
			await appendFile(file, cwd ? `${cwd}\0` : "");
		}

		/**
		 * Clones `cwd` into the isolate from its source's commit unless it is already there. A snapshot
		 * an earlier isolate left for the place is restored into the clone, then deleted; one left
		 * behind by newer commits stays, and the first shell call in the folder each time the isolate
		 * starts says where, since a clone already there is checked too. A snapshot is
		 * left behind when it was saved on a commit the clone's starting commit is not an ancestor of,
		 * since restoring it would undo the newer commits; archiving a lane leaves it the same way.
		 */
		async #clone(cwd: string, signal: AbortSignal): Promise<boolean> {
			const there = (await run([...cli, "exec", this.name, "test", "-e", `${cwd}/.git`], undefined, signal)).code === 0;
			const plan = hosted && cwd !== project && planRef?.(this.chat, cwd);
			if (there && plan) await fetchInto(this.mirror, project, signal, `+${plan}:${plan}`);
			const push = pushBranch(lanes, cwd);
			const forward = door?.outbox;
			if (there && push && forward) {
				const output: PushLine[] = [];
				await this.#queuePush(cwd, () => this.#forwardOutbox(cwd, { resume: push }, output, forward));
				this.#keepPushText(cwd, output);
				signal.throwIfAborted();
			}
			const found = await saved(snapshotKey(lanes, channel, this.chat, cwd));
			if (there && !found) return false;
			// A clone restored from that snapshot holds its work, so the snapshot is not left behind.
			if (there && recoveryPoints((await run([...cli, "exec", this.name, "cat", `${cwd}/.git/neuve-restored`], undefined, signal)).stdout).includes(found!.snapshot)) return false;
			const { from, commit: base, branch, config } = await source(project, lanes, cwd, hosted);
			// A plan landing advances the plan, leaving its agent's branch at the original base.
			const sent = !found && from === project && cwd !== project
				? (await run(["git", "-C", project, "rev-parse", "--verify", "--quiet", `${chatRefs(channel, this.chat, cwd).head}^{commit}`], undefined, signal)).stdout.trim() : "";
			const commit = sent && sent !== base && (await run(["git", "-C", project, "merge-base", "--is-ancestor", base, sent], undefined, signal)).code === 0 ? sent : base;
			const behind = found && (await run(["git", "-C", project, "merge-base", "--is-ancestor", commit, found.head])).code !== 0;
			if (found && behind) {
				log("warn", "isolate.snapshot.behind", { ref: found.ref, snapshot: found.snapshot, commit });
				this.#notices.set(cwd, `\nThe work saved when an isolate of this folder was last torn down was not restored here, because ${branch || "the commit this folder starts from"} has moved on since. It waits at ${found.ref} in the project's repository.\n`);
			}
			if (there) return false;
			const restore = found && !behind ? found : undefined;
			const author = await Promise.all(["user.name", "user.email"].map(async (key) =>
				(await run(["git", "-C", config, "config", "--get", key])).stdout.trim()));
			const { mirror } = this;
			await prepare(mirror, signal);
			const heads = hosted ? [] : ["+refs/heads/*:refs/heads/*"];
			if (plan) heads.push(`+${plan}:${plan}`);
			if (hosted && branch && plan !== `refs/heads/${branch}`) heads.push(`+${commit}:refs/heads/${branch}`);
			await fetchInto(mirror, from, signal, `+${hosted || commit !== base ? commit : "HEAD"}:refs/neuve/isolates/${this.name}`, ...heads);
			let published: Parameters<typeof cloneScript>[1];
			if (push) {
				const tracking = `refs/remotes/origin/${push}`;
				const { stdout } = await run(["git", "-C", project, "rev-parse", "--verify", "--quiet", `${tracking}^{commit}`], undefined, signal);
				const tip = stdout.trim();
				if (tip) {
					await fetchInto(mirror, project, signal, `+${tip}:${tracking}`);
					published = { branch: push, tip };
				}
			}
			// The isolate's own ref keeps the snapshot in the mirror while the clone borrows it.
			if (restore) await fetchInto(mirror, project, signal, `+${restore.ref}:refs/neuve/isolates/${this.name}`);
			// Each submodule the person set up is cloned from its mirror, at the commit the folder's
			// commit names, or with the snapshot saved beside the folder's; one the person's repository
			// lacks the commit of is left uncloned.
			const start = restore?.head ?? commit;
			const inner: (Submodule & { start: string; snapshot: string })[] = [];
			const missing = (submodule: string) => log("warn", "isolate.submodule.skipped", { chat: this.chat, isolate: this.name, cwd, submodule });
			for (const module of await submodules(project, mirror, async () => start, missing, signal)) {
				await seed(module, hosted, signal);
				const snapshot = restore ? (await run(["git", "-C", module.repository, "rev-parse", "--verify", "--quiet", `${restore.ref}^{commit}`], undefined, signal)).stdout.trim() : "";
				const linked = snapshot ? `${snapshot}^1` : (await must(["git", "-C", project, "rev-parse", `${start}:${module.path}`], undefined, signal));
				// The isolate's own ref keeps that commit in the mirror while the clone borrows it.
				const held = `refs/neuve/isolates/${this.name}-${digest(`${cwd}\0${module.path}`).slice(0, 8)}`;
				const fetched = await run(["git", "-C", module.mirror, "-c", "core.hooksPath=/dev/null", "fetch", "--quiet", "--no-tags",
					module.repository, `+${snapshot ? restore!.ref : linked}:${held}`], undefined, signal);
				if (fetched.code !== 0) {
					log("warn", "isolate.submodule.skipped", { chat: this.chat, isolate: this.name, cwd, submodule: module.name, commit: snapshot || linked });
					continue;
				}
				inner.push({ ...module, start: linked, snapshot });
			}
			await must([
				...cli, "exec", this.name, "sh", "-c", cloneScript(MIRROR, published), "sh", cwd, restore?.head ?? commit, branch, ...author, restore?.snapshot ?? "",
				...inner.flatMap(({ name, path, start, snapshot }) => [name, path, start, snapshot]),
			], undefined, signal);
			if (restore) await must(["git", "-C", project, "update-ref", "-d", restore.ref, restore.snapshot]);
			for (const module of inner) if (module.snapshot) await must(["git", "-C", module.repository, "update-ref", "-d", restore!.ref, module.snapshot]);
			log("info", "isolate.clone", { chat: this.chat, isolate: this.name, cwd, commit: restore?.head ?? commit, branch, ...(restore ? { restored: restore.snapshot } : {}) });
			return true;
		}

		#pushing = new Map<string, Promise<void>>();
		#delivering = new Map<string, Promise<void>>();
		#pushAcknowledgements = new Set<Promise<void>>();
		#loadedPushOutcomes?: Promise<void>;
		#pushRepeats = new Map<string, number>();
		#notices = new Map<string, string>();
		#pushFailures = new Map<string, { reported: string | undefined; pending: string | undefined; toldAt: number | undefined; noted?: boolean }>();
		#untoldPushes = new Map<string, { lines: (OutboxNotice & { id?: string })[]; failed: boolean }>();

		/** What the chat has yet to be told about its clone of `cwd`; taking it clears it until the isolate next starts. */
		notice(cwd: string): string | undefined {
			const text = this.#notices.get(cwd);
			this.#notices.delete(cwd);
			return text;
		}

		/** Ends once the pushes and deliveries begun so far have settled. */
		async settled(): Promise<void> {
			await Promise.allSettled([...this.#pushing.values(), ...this.#delivering.values()]);
		}

		/** Forgets the clones of a VM that no longer exists, so the next call makes them again. */
		async forget(): Promise<void> {
			await this.waitPushAcknowledgements();
			this.#clones.clear();
			this.#pushing.clear();
			this.closeRelays();
		}

		#relays = new Map<string, { executor: Executor; server: Bun.Server<Relayed> }>();
		#sockets = new Set<Bun.ServerWebSocket<Relayed>>();

		/**
		 * The relay for the clone of `cwd`. Each connection that brings the token waits for the isolate
		 * to be up, then runs Codex's execution server in the VM over `container exec`, one message per
		 * line. A command's end sends the clone's HEAD through the door, as a shell call's does.
		 */
		executor(cwd: string): Executor {
			const found = this.#relays.get(cwd);
			if (found) return found.executor;
			const token = randomBytes(32).toString("hex");
			const sequence = z.number().int().nonnegative();
			const requestId = z.union([z.number(), z.string()]);
			const startRequest = z.object({
				method: z.enum(["process/start", "process/terminate"]),
				id: requestId,
				params: z.looseObject({ processId: z.string() }),
			});
			const shellCommand = z.object({
				argv: z.tuple([z.string().regex(/(?:^|\/)(?:bash|sh|dash|zsh|ksh)$/), z.enum(["-lc", "-c"]), z.string().min(1)]),
				metadata: z.object({ toolCallId: z.string().min(1) }),
			});
			const readRequest = z.looseObject({
				method: z.literal("process/read"), id: requestId,
				params: z.looseObject({ processId: z.string(), afterSeq: sequence.nullish() }),
			});
			const readReply = z.looseObject({
				id: requestId, method: z.undefined().optional(),
				result: z.looseObject({
					chunks: z.array(z.looseObject({ seq: sequence })), nextSeq: sequence,
					exited: z.boolean(), failure: z.string().nullish(),
				}).optional(),
			});
			const processEvent = z.looseObject({
				method: z.enum(["process/output", "process/exited", "process/closed"]),
				params: z.looseObject({ processId: z.string(), seq: sequence }),
			});
			const exitIdentity = z.object({ params: z.object({ processId: z.string() }) });
			const parse = (line: string): unknown => {
				try {
					return JSON.parse(line);
				} catch {
					return undefined;
				}
			};
			const relay = (ws: Bun.ServerWebSocket<Relayed>, child: Bun.Subprocess<"pipe", "pipe", "pipe">) => {
				type Notice = { seq: number; stream: "stdout"; chunk: string };
				type Process = {
					/** Before exit, a gap may be the exit's sequence number. Only contiguous output is safe to send. */
					next: number | "pushing" | "sent";
					events: Map<number, () => void>;
					replies: Array<() => void>;
					started?: number;
					checking?: AbortController;
					terminated?: true;
					notice?: Notice;
				};
				const processes = new Map<string, Process>();
				let missingExitIdentity = false;
				const reads = new Map<string | number, { processId: string; afterSeq: number }>();
				const processFor = (id: string) => {
					let process = processes.get(id);
					if (!process) processes.set(id, process = { next: 1, events: new Map(), replies: [] });
					return process;
				};
				const readFailed = (error: unknown) => {
					log("warn", "isolate.executor.read", { chat: this.chat, isolate: this.name, cwd, message: String(error) });
					ws.close();
				};
				let heldBytes = 0;
				const hold = (line: string, send: () => void) => {
					const bytes = Buffer.byteLength(line);
					heldBytes += bytes;
					return () => {
						heldBytes -= bytes;
						send();
					};
				};
				const releaseExit = (process: Process) => {
					process.next = "sent";
					for (const release of process.events.values()) release();
					process.events.clear();
					for (const release of process.replies.splice(0)) release();
				};
				const send = (line: string) => {
					child.stdin.write(`${line}\n`);
					void child.stdin.flush();
				};
				/** The remote hook knows the session folder. Only the execution server sees the requested folder. */
				const startProcess = async (line: string, { id, params }: z.infer<typeof startRequest>) => {
					const process = processFor(params.processId);
					const refuse = (reason = "Run from the assigned work lane and put any change of folder in the command.") => {
						if (!ws.data.closed) ws.send(JSON.stringify({ id, error: { code: -32602, message: reason } }));
					};
					if (checkCommand) {
						if (process.checking || process.terminated || typeof params.cwd !== "string") return refuse();
						try {
							const folder = fileURLToPath(params.cwd);
							if (folder !== cwd) {
								const shell = shellCommand.safeParse(params);
								if (!shell.success) return refuse();
								const check = process.checking = new AbortController();
								const reason = await checkCommand(this.chat, cwd, shell.data.argv[2], folder, shell.data.metadata.toolCallId, check.signal);
								if (ws.data.closed) return;
								if (reason || check.signal.aborted) return refuse(reason);
							}
						} catch {
							return refuse();
						} finally {
							delete process.checking;
						}
					}
					process.started = performance.now();
					send(line);
				};
				const write = (line: string) => {
					const message = parse(line);
					const method = message && typeof message === "object" && "method" in message && message.method;
					if (method === "process/start" || method === "process/terminate") {
						const request = startRequest.safeParse(message);
						if (request.success) {
							if (method === "process/start") return void startProcess(line, request.data).catch(readFailed);
							const process = processFor(request.data.params.processId);
							process.terminated = true;
							process.checking?.abort();
						} else if (checkCommand && method === "process/start") {
							return ws.close(1008, "Invalid command request");
						}
					} else if (door && method === "process/read") {
						const request = readRequest.safeParse(message);
						if (request.success) {
							const { id, params } = request.data;
							const afterSeq = params.afterSeq ?? 0;
							reads.set(id, { processId: params.processId, afterSeq });
							const notice = processes.get(params.processId)?.notice;
							if (notice && afterSeq >= notice.seq) {
								line = JSON.stringify({ ...request.data, params: { ...params, afterSeq: afterSeq - 1 } });
							}
						}
					}
					send(line);
				};
				ws.data.pipe = { write, close() {
					for (const process of processes.values()) process.checking?.abort();
					child.kill("SIGKILL");
				} };
				for (const message of ws.data.held.splice(0)) write(message);

				const forward = (line: string) => {
					if (!door) return ws.send(line);
					if (/"process\/(output|exited|closed)"/.test(line)) {
						const message = parse(line);
						const event = processEvent.safeParse(message);
						if (!event.success) {
							ws.send(line);
							if (/"method"\s*:\s*"process\/exited"/.test(line)) {
								const identity = exitIdentity.safeParse(message);
								log("warn", "isolate.executor.exit.unreadable", { chat: this.chat, isolate: this.name, cwd, message: event.error.message });
								if (identity.success) releaseExit(processFor(identity.data.params.processId));
								else {
									missingExitIdentity = true;
									for (const process of processes.values()) {
										for (const release of process.replies.splice(0)) release();
									}
								}
								this.#pushToRelay(cwd);
							}
							return;
						}
						const { method, params } = event.data;
						const { processId, seq } = params;
						const process = processFor(processId);
						const send = () => {
							const notice = process.notice;
							return ws.send(notice && seq >= notice.seq
								? JSON.stringify({ ...event.data, params: { ...params, seq: seq + 1 } })
								: line);
						};
						if (process.next === "sent") return send();
						if (method === "process/exited") {
							if (process.next === "pushing") return;
							process.next = "pushing";
							this.#pushToRelay(cwd, (output) => {
								let delivered = false;
								try {
									if (ws.data.closed) return false;
									if (process.terminated) output = "";
									if (output) {
										const notice: Notice = { seq, stream: "stdout", chunk: Buffer.from(output).toString("base64") };
										process.notice = notice;
										if (ws.send(JSON.stringify({ method: "process/output", params: { processId, ...notice } })) === 0) {
											ws.close();
											return false;
										}
									}
									if (send() === 0) {
										ws.close();
										return false;
									}
									delivered = !process.terminated;
									releaseExit(process);
								} catch (error) {
									readFailed(error);
								}
								return delivered;
							}, process.started);
						} else if (process.next === "pushing" || seq > process.next) {
							if (!process.events.has(seq)) process.events.set(seq, hold(line, send));
						} else {
							send();
							if (seq === process.next) {
								process.next++;
								for (let release = process.events.get(process.next); release; release = process.events.get(process.next)) {
									process.events.delete(process.next++);
									release();
								}
							}
						}
						return;
					}

					const reply = reads.size && /"(result|error)"\s*:/.test(line) ? readReply.safeParse(parse(line)) : undefined;
					if (!reply?.success) return ws.send(line);
					const { id, result } = reply.data;
					const read = reads.get(id);
					if (!read) return ws.send(line);
					reads.delete(id);
					if (!result) return ws.send(line);
					const process = processFor(read.processId);
					const send = () => {
						const { notice } = process;
						const { chunks, nextSeq } = result;
						if (!notice || nextSeq < notice.seq) return void ws.send(line);
						const shifted = chunks.map((chunk) => chunk.seq < notice.seq ? chunk : { ...chunk, seq: chunk.seq + 1 });
						if (read.afterSeq < notice.seq) {
							const index = shifted.findIndex((chunk) => chunk.seq > notice.seq);
							shifted.splice(index < 0 ? shifted.length : index, 0, notice);
						}
						ws.send(JSON.stringify({ ...reply.data, result: { ...result, chunks: shifted, nextSeq: nextSeq + 1 } }));
					};
					if (result.exited && !result.failure && process.next !== "sent" && !missingExitIdentity) process.replies.push(hold(line, send));
					else send();
				};

				void (async () => {
					let held = "";
					for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
						if (ws.data.closed) return;
						const lines = (held + chunk).split("\n");
						held = lines.pop()!;
						if (held.length > MAX_LINE) return ws.close(1009, "a line too long to be one message");
						for (const line of lines) {
							if (line) forward(line);
							if (heldBytes > MAX_LINE) return ws.close(1009, "too much pending process output");
						}
					}
				})().then(() => ws.close(), readFailed);
				void (async () => {
					const stderr = (await tail(child.stderr, 2000).catch(() => "")).trim();
					const code = await child.exited;
					if (code !== 0 && !ws.data.closed) log("warn", "isolate.executor.exit", { chat: this.chat, isolate: this.name, cwd, code, ...(stderr ? { stderr } : {}) });
				})();
			};
			const start = async (ws: Bun.ServerWebSocket<Relayed>) => {
				try {
					await this.ready(cwd);
					// Codex bypasses the workspace pipe. Its first shell needs the server's socket and shim.
					const ready = await this.link.env(`isolate:${this.name}`, cwd).exists(cwd, BACKGROUND_CONTEXT);
					if (!ready.ok) throw ready.error;
					if (!ready.value) throw new Error("The isolate has no clone for this chat.");
				} catch (error) {
					log("error", "isolate.unavailable", { chat: this.chat, isolate: this.name, method: "executor", message: String(error) });
					return ws.close(1011, unavailable(error));
				}
				if (ws.data.closed) return;
				const child = Bun.spawn([...cli, "exec", "--interactive", this.name, "codex", "exec-server", "--listen", "stdio"], {
					env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
				});
				relay(ws, child);
			};
			/**
			 * Each connection gets a server of its own, so no session outlives its connection. A
			 * reconnect that asks to resume one is told it is unknown, as that server would say, without
			 * starting a VM the turn's end stopped; Codex then connects afresh when it next has work.
			 */
			const resumed = (text: string) => {
				try {
					const message = JSON.parse(text) as { id?: unknown; method?: unknown; params?: { resumeSessionId?: unknown } };
					const session = message.params?.resumeSessionId;
					return message.method === "initialize" && typeof session === "string"
						? JSON.stringify({ id: message.id, error: { code: -32600, message: `unknown session id ${session}` } })
						: undefined;
				} catch {
					return undefined;
				}
			};
			const server = Bun.serve<Relayed>({
				hostname: "127.0.0.1",
				port: 0,
				fetch: (request, server) => {
					if (request.headers.get("authorization") !== `Bearer ${token}`) return new Response(null, { status: 401 });
					return server.upgrade(request, { data: { held: [], closed: false, started: false } }) ? undefined : new Response(null, { status: 400 });
				},
				websocket: {
					open: (ws) => { this.#sockets.add(ws); },
					message: (ws, message) => {
						const text = String(message);
						if (!ws.data.started) {
							const refusal = resumed(text);
							if (refusal) return void ws.send(refusal);
							ws.data.started = true;
							void start(ws);
						}
						const pipe = ws.data.pipe;
						if (!pipe) return void ws.data.held.push(text);
						pipe.write(text);
					},
					close: (ws) => {
						this.#sockets.delete(ws);
						ws.data.closed = true;
						ws.data.pipe?.close();
					},
				},
			});
			const executor = { url: `ws://127.0.0.1:${server.port}`, token };
			this.#relays.set(cwd, { executor, server });
			log("info", "isolate.executor", { chat: this.chat, isolate: this.name, cwd, url: executor.url });
			return executor;
		}

		/** Disconnects active relays while keeping their addresses available for the next turn. */
		disconnectRelays(): void {
			for (const ws of this.#sockets) {
				ws.data.closed = true;
				ws.close(1001);
			}
		}

		/** Closes every relay and the connections through it. */
		closeRelays(): void {
			for (const { server } of this.#relays.values()) void server.stop(true);
			this.#relays.clear();
		}

		/**
		 * Serializes a clone's push. Tells the chat the first failure and shortens repeats. An idle
		 * failure that recovers is silent. The relay holds exit through the outbox for up to RECEIVE_WAIT.
		 */
		push(cwd: string, carrier?: PushOutput, defer?: true, received?: (failure: string | undefined, output: PushLine[]) => void): Promise<void> {
			if (!door) return Promise.resolve();
			const signal = this.#cut.signal;
			return this.#queuePush(cwd, async () => {
				if (carrier && !defer) await this.#delivering.get(cwd);
				if (!signal.aborted) await this.#pushOnce(cwd, carrier, door, signal, defer, received);
			});
		}

		#queuePush(cwd: string, work: () => Promise<void>): Promise<void> {
			const next = (this.#pushing.get(cwd) ?? Promise.resolve()).catch(() => {})
				.then(work).finally(() => {
					if (this.#pushing.get(cwd) === next) this.#pushing.delete(cwd);
				});
			this.#pushing.set(cwd, next);
			return next;
		}

		async #loadPushOutcomes(): Promise<void> {
			if (!pushLog) return;
			await this.waitPushAcknowledgements();
			await (this.#loadedPushOutcomes ??= pushLog.owed(this.chat).then(outcomes => {
				for (const { cwd, id, text } of outcomes) this.#keepPushText(cwd, [{ text, outcomeId: id }]);
			}).catch((error: unknown) => {
				this.#loadedPushOutcomes = undefined;
				log("warn", "isolate.push.outcomes.unread", { chat: this.chat, message: String(error) });
			}));
		}

		#markTold(lines: OutboxNotice[]): void {
			const ids = lines.flatMap(({ outcomeId }) => outcomeId === undefined ? [] : [outcomeId]);
			if (!pushLog || !ids.length) return;
			const done = pushLog.told(this.chat, ids).catch((error: unknown) => {
				log("warn", "isolate.push.outcomes.unacknowledged", { chat: this.chat, message: String(error) });
			}).finally(() => { this.#pushAcknowledgements.delete(done); });
			this.#pushAcknowledgements.add(done);
		}

		async waitPushAcknowledgements(cwd?: string): Promise<void> {
			if (cwd !== undefined) await this.#delivering.get(cwd);
			while (this.#pushAcknowledgements.size) await Promise.all(this.#pushAcknowledgements);
		}

		#afterDelivery(cwd: string, report: () => void): void {
			const pending = this.#delivering.get(cwd);
			if (pending) void pending.then(report);
			else report();
		}

		#pushToRelay(cwd: string, send?: (text: string) => boolean, started = Infinity): void {
			let timer = send && setTimeout(() => {
				timer = undefined;
				const pending = this.#delivering.has(cwd);
				const kept = pending ? [] : this.#untoldPushes.get(cwd)?.lines ?? [];
				const untold = this.#pushTexts(cwd, kept, started);
				if (send([...untold].join("") + "\nYour commits are still being sent to the host.\n") && !pending) {
					this.#markTold(kept.filter(line => untold.has(line.text)));
					const repeated = untold.has(PUSH_FAILED_AGAIN);
					if (repeated) this.#pushRepeats.set(cwd, performance.now());
					this.#untoldPushes.set(cwd, { lines: [], failed: false });
					const failures = this.#pushFailures.get(cwd);
					if (failures?.reported !== undefined) {
						if (untold.has(failures.reported)) failures.toldAt = performance.now();
						else if (!failures.noted && !repeated && Math.max(failures.toldAt ?? -Infinity, this.#pushRepeats.get(cwd) ?? -Infinity) < started)
							failures.reported = undefined;
					}
				}
			}, RECEIVE_WAIT);
			let reported = false;
			const received = (failure: string | undefined, output: PushLine[]) => {
				reported = true;
				this.#afterDelivery(cwd, () => {
					const carrier = timer && send ? { say: send, started } : undefined;
					clearTimeout(timer);
					timer = undefined;
					this.#reportPush(cwd, failure, output, carrier, send && !carrier ? "late" : undefined);
				});
			};
			void this.push(cwd, undefined, undefined, received).catch((error: unknown) => {
				log("warn", "isolate.push.failed", { chat: this.chat, isolate: this.name, cwd, message: String(error) });
			}).finally(() => { if (!reported) clearTimeout(timer); });
		}

		#keepPushText(cwd: string, lines: PushLine[], failed?: boolean): void {
			if (!lines.length) return;
			const kept = this.#untoldPushes.get(cwd);
			const distinct = new Map(kept?.lines.map((line) => [line.outcomeId ?? line.text, line]));
			for (const { text, notify, outcomeId } of lines) {
				const prior = distinct.get(text);
				if (outcomeId !== undefined) distinct.set(outcomeId, { text, outcomeId, id: outcomeId });
				else if (!prior || (notify && prior.id === undefined)) distinct.set(text, notify ? { text, id: randomUUID() } : { text });
			}
			this.#untoldPushes.set(cwd, { lines: [...distinct.values()], failed: failed ?? kept?.failed ?? false });
		}

		untold(take: (failure: PushFailure) => boolean = () => true): PushFailure[] {
			const failures: PushFailure[] = [];
			const told: OutboxNotice[] = [];
			for (const [cwd, kept] of this.#untoldPushes) {
				if (this.#delivering.has(cwd)) continue;
				const remaining = kept.lines.filter(line => {
					const { text, id } = line;
					if (id === undefined) return true;
					const failure = { cwd, id, text };
					failures.push(failure);
					if (!take(failure)) return true;
					told.push(line);
					const reported = this.#pushFailures.get(cwd);
					if (reported?.reported === text) reported.noted = true;
					return false;
				});
				if (remaining.length === kept.lines.length) continue;
				if (remaining.length) this.#untoldPushes.set(cwd, { ...kept, lines: remaining });
				else this.#untoldPushes.delete(cwd);
			}
			this.#markTold(told);
			return failures;
		}

		#pushTexts(cwd: string, lines: PushLine[], started = Infinity): Set<string> {
			const texts = new Set(lines.map(({ text }) => text));
			if ((this.#pushRepeats.get(cwd) ?? -Infinity) >= started) texts.delete(PUSH_FAILED_AGAIN);
			return texts;
		}

		#reportPush(cwd: string, failure: string | undefined, output: PushLine[], carrier?: PushOutput, deferred?: "idle" | "late"): void {
			const { reported, pending, toldAt, noted } = this.#pushFailures.get(cwd) ?? {};
			const kept = this.#untoldPushes.get(cwd);
			const reason = failure ?? output.find(({ outcomeId }) => outcomeId !== undefined)?.text;
			const tell = (text: string, previous: string | undefined): PushLine =>
				text === previous ? { text: PUSH_FAILED_AGAIN } : { text, notify: true };
			const remember = (told: boolean) => {
				if (reason === undefined) this.#pushFailures.delete(cwd);
				else this.#pushFailures.set(cwd, {
					reported: reason, pending: undefined,
					toldAt: told ? performance.now() : reason === reported ? toldAt : undefined,
					noted: reason === reported && noted,
				});
			};
			if (failure !== undefined && kept) kept.lines = kept.lines.filter(({ text }) => text !== PUSH_REACHED);
			if (deferred === "idle") {
				if (failure === undefined) remember(false);
				else this.#pushFailures.set(cwd, { reported, pending: failure, toldAt, noted });
				this.#keepPushText(cwd, output);
				if (output.length) carrier?.say(output.map(({ text }) => text).join(""));
				return;
			}
			const earlier = kept || pending === failure ? undefined : pending;
			const lines: PushLine[] = [];
			if (failure !== undefined) {
				if (earlier !== undefined) lines.push({ text: tell(earlier, reported).text });
				lines.push(tell(failure, earlier ?? reported));
			}
			lines.push(...output);
			const reached = failure === undefined && (carrier ? kept?.failed || kept?.lines.length === 0 : deferred === "late" && (!output.length || kept?.failed));
			if (reached) lines.push({ text: PUSH_REACHED });
			const notices = [...(kept?.lines ?? []), ...lines];
			const texts = this.#pushTexts(cwd, notices, carrier?.started);
			const finish = (delivered: boolean) => {
				if (delivered) {
					this.#markTold(notices.filter(line => texts.has(line.text)));
					if (texts.has(PUSH_FAILED_AGAIN)) this.#pushRepeats.set(cwd, performance.now());
					this.#untoldPushes.delete(cwd);
				} else this.#keepPushText(cwd, lines, failure !== undefined || (!reached && kept?.failed === true));
				if (delivered || !carrier) remember(delivered && reason !== undefined && texts.has(reason));
			};
			try {
				const delivery = carrier?.say([...texts].join(""));
				if (delivery instanceof Promise) {
					this.#delivering.set(cwd, delivery.then(delivered => {
						this.#delivering.delete(cwd);
						finish(delivered);
					}));
				} else finish(carrier !== undefined && delivery !== false);
			} catch (error) {
				finish(false);
				throw error;
			}
		}

		/** A file call changed the clone, so the project's copy of its working tree is dropped until the next push. */
		changed(cwd: string): Promise<void> {
			if (!door) return Promise.resolve();
			const ref = chatRefs(channel, this.chat, cwd).work;
			return this.#queuePush(cwd, async () => {
				await must(["git", "-C", project, "update-ref", "-d", ref]);
			});
		}

		/** Sends the clone's commits, then its working tree; any failure drops the project's copy of the working tree, so no stale work is read. */
		async #pushOnce(cwd: string, carrier: PushOutput | undefined, door: NonNullable<IsolateOptions["door"]>, signal: AbortSignal, defer: true | undefined, received: ((failure: string | undefined, output: PushLine[]) => void) | undefined): Promise<void> {
			const output: PushLine[] = [];
			const report = (failure: string | undefined) => {
				if (signal.aborted) this.#afterDelivery(cwd, () => this.#keepPushText(cwd, output));
				else if (received) received(failure, output);
				else this.#afterDelivery(cwd, () => this.#reportPush(cwd, failure, output, carrier && {
					...carrier, say: (text) => text ? carrier.say(text) : undefined,
				}, defer ? "idle" : undefined));
			};
			let stage: "receive" | "arrival" | "outbox" | "work" = "receive";
			let refusal: string | undefined;
			try {
				await this.#loadPushOutcomes();
				const started = performance.now();
				const { mirror } = this;
				const result = await receiveFromIsolate({
					isolate: this.name, clone: cwd, container, repository: mirror,
					chat: agentName(channel, this.chat, cwd),
					signal,
				});
				const { before, after, refused } = result;
				log(refused ? "warn" : "info", "isolate.push", {
					chat: this.chat, isolate: this.name, cwd, before, after, ms: Math.round(performance.now() - started),
					...(refused ? { refused } : {}),
				});
				refusal = refused && `\nYour commits did not reach the host:\n${refused}\n`;
				stage = "arrival";
				if (after !== undefined) await door.arrived({ ...result, chat: this.chat, cwd, mirror, after });
				stage = "outbox";
				signal.throwIfAborted();
				if (after !== undefined && door.outbox) await this.#forwardOutbox(cwd, { head: after }, output, door.outbox);
				signal.throwIfAborted();
				stage = "work";
				report(refusal);
				await this.#pushWork(cwd);
			} catch (error) {
				if (stage === "receive" || stage === "arrival") {
					const reason = error instanceof Error ? error.message : String(error);
					report(refusal ?? (stage === "receive"
						? `\nYour commits did not reach the host:\n${reason}\n`
						: `\nYour commits reached the door but were not brought into the host's project:\n${reason}\n`));
				} else if (stage === "outbox") {
					if (error instanceof UnrecoveredPush) output.push({ text: `\nThe push is still queued. ${error.message}\n`, notify: true });
					report(refusal);
				}
				await this.#dropWork(cwd);
				throw error;
			}
		}

		async #forwardOutbox(cwd: string, scan: { head: string } | { resume: string }, output: PushLine[], forward: (outbox: Outbox) => Promise<string[]>) {
			// Recheck pending rewrites as on restart. The live scan still has to handle fast-forwards.
			if ("head" in scan && this.#unheld.has(cwd)) {
				const branch = pushBranch(lanes, cwd);
				if (!branch) throw new Error("Could not check the pending push before resuming the lane.");
				await this.#forwardOutbox(cwd, { resume: branch }, output, forward);
				this.#unheld.delete(cwd);
			}
			const signal = this.#cut.signal;
			const resuming = "resume" in scan;
			const args = resuming ? ["", `refs/heads/${scan.resume}`] : [scan.head, ""];
			// A clone's pushes are serialized. Its mirror survives the worker and is read-only to the guest.
			const marker = refusalOf(this.mirror, channel, this.chat, cwd);
			let refused = await readFile(marker, "utf8").catch((error: NodeJS.ErrnoException) => {
				if (error.code !== "ENOENT") throw error;
				return "";
			});
			const clearRefusal = async (ref: string) => {
				if (!refused.startsWith(ref + " ")) return;
				await rm(marker, { force: true });
				refused = "";
			};
			const result = await run([...cli, "exec", this.name, "sh", "-c", OUTBOX_SCRIPT, "sh", cwd, ...args, refused], undefined, signal);
			if (result.code !== 0) {
				log("warn", "isolate.outbox.unread", { chat: this.chat, cwd, stderr: result.stderr.trim() });
				if (resuming) throw new UnrecoveredPush("Could not read the push outbox. Ask the operator to check it.");
				output.push({ text: "\nCould not read the push outbox.\n" });
				return;
			}
			if (!result.stdout.trim()) return;
			const previousRefusal = refused;
			const store = await Effect.runPromise(resolveStoreLocation(project)).catch(() => undefined);
			const refusals = new Map<string, PushLine>();
			const mark = async (ref: string, tip: string, lockedAt?: string) => {
				const marked = await run([...cli, "exec", this.name, "sh", "-c", MARK_OUTBOX_SCRIPT, "sh", cwd, ref, tip, lockedAt ?? ""], undefined, signal);
				if (marked.code !== 0) {
					log("warn", "isolate.outbox.unmarked", { chat: this.chat, cwd, ref, stderr: marked.stderr.trim() });
					if (resuming) throw new Error("Could not mark a pending force push as handled before resuming the lane.");
				} else if (!lockedAt) await clearRefusal(ref);
			};
			const lines = await forward({
				cwd,
				chat: this.chat,
				lines: result.stdout,
				resuming,
				hold: async (ref, tip) => {
					if (refused === `${ref} ${tip}`) return true;
					try {
						await writeFile(marker + ".tmp", `${ref} ${tip}`, { mode: 0o600, flush: true });
						await rename(marker + ".tmp", marker);
						await using directory = await open(this.mirror, "r");
						await directory.sync();
						refused = `${ref} ${tip}`;
						return true;
					} catch (error) {
						this.#unheld.add(cwd);
						log("warn", "isolate.outbox.unheld", { chat: this.chat, cwd, ref, message: String(error) });
						return false;
					}
				},
				refused: async (reason) => {
					if (refusals.has(reason)) return;
					const text = `\n${boundPushOutput(redactNeuveOutput(reason, store ? [store.directory] : []), "", 1998)}\n`;
					const outcomeId = randomUUID();
					refusals.set(reason, { text, outcomeId });
					try {
						await pushLog?.failed(this.chat, outcomeId, { cwd, text });
					} catch (error) {
						log("warn", "isolate.push.outcomes.unsaved", { chat: this.chat, cwd, message: String(error) });
					}
				},
				recover: async (tip, branch) => {
					const saved = await run([...cli, "exec", this.name, "sh", "-c", RECOVER_OUTBOX_SCRIPT, "sh", cwd, tip, branch], undefined, signal);
					if (saved.code !== 0) throw new UnrecoveredPush(`Ask the operator to check ${branch}.`);
				},
				move: async (ref, expected, next) => {
					const command = [...cli, "exec", this.name, "sh", "-c", MOVE_OUTBOX_SCRIPT, "sh", cwd, ref, expected, next ?? ""];
					let moved = await run(command);
					// The host can learn a teammate's commit while the guest is stopped. Fetch only
					// the lane's tracking ref, never an object named by the guest.
					if (moved.code === 2 && next) {
						const tracking = `refs/remotes/origin/${resuming ? scan.resume : ref.slice("refs/heads/".length)}`;
						try {
							await fetchInto(this.mirror, project, closing.signal, `+${tracking}:${tracking}`);
							moved = await run(command);
						} catch (error) {
							log("warn", "isolate.outbox.reset.failed", { chat: this.chat, cwd, ref, message: String(error) });
						}
					}
					if (moved.code !== 0) log("debug", "isolate.outbox.not-moved", { cwd, ref, stderr: moved.stderr.trim() });
					if (resuming && moved.code !== 0) throw new Error("Could not roll back a pending push before resuming the lane.");
					if (moved.code === 0) await clearRefusal(ref);
					return moved.code === 0;
				},
				beginForce: async (ref, tip) =>
					(await run([...cli, "exec", this.name, "sh", "-c", BEGIN_FORCE_SCRIPT, "sh", cwd, ref, tip, previousRefusal], undefined, signal)).code === 0,
				mark,
			}).catch((error: unknown) => {
				output.push(...refusals.values());
				throw error;
			});
			lines.forEach((text, i) => output.push(refusals.get(text) ?? { text: `${i === 0 ? "\n" : ""}${text}\n` }));
		}

		/** Drops the project's copy of the clone's working tree, logging when it stays. */
		async #dropWork(cwd: string): Promise<void> {
			const dropped = await run(["git", "-C", project, "update-ref", "-d", chatRefs(channel, this.chat, cwd).work]);
			if (dropped.code !== 0) log("warn", "isolate.work.stale", { chat: this.chat, isolate: this.name, cwd, stderr: dropped.stderr.trim() });
		}

		/**
		 * Sends the clone's working tree through the door as one commit and copies it to the same ref
		 * in the project, where the host reads a chat's uncommitted work. It is never recorded as the
		 * chat's commit. When it can't be made or sent, the project's copy goes, so no stale work is read.
		 */
		async #pushWork(cwd: string): Promise<void> {
			const { mirror } = this;
			const signal = this.#cut.signal;
			const ref = chatRefs(channel, this.chat, cwd).work;
			const made = await run([...cli, "exec", this.name, "sh", "-c", WORK_SCRIPT, "sh", cwd], undefined, signal);
			const commit = made.stdout.trim();
			const pushed = made.code === 0 && /^[0-9a-f]{40}([0-9a-f]{24})?$/.test(commit)
				? await receiveFromIsolate({
					isolate: this.name, clone: cwd, container, repository: mirror, chat: workName(channel, this.chat, cwd), revision: commit, signal,
				})
				: undefined;
			if (!pushed?.after || pushed.refused) {
				log("warn", "isolate.work.unsent", { chat: this.chat, isolate: this.name, cwd, ...(made.code ? { stderr: made.stderr.trim() } : {}), ...(pushed?.refused ? { refused: pushed.refused } : {}) });
				return this.#dropWork(cwd);
			}
			const held = (await run(["git", "-C", project, "rev-parse", "-q", "--verify", ref])).stdout.trim();
			if (held !== pushed.after) await must(["git", "-C", project, "fetch", "--quiet", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", mirror, `+${ref}:${ref}`], undefined, signal);
		}

		/** The latest idle save includes earlier ones through each clone's push queue. */
		saving?: Promise<void[]>;

		/** Sends every clone's commits and working tree through the door, while the VM still runs. */
		async pushAll(): Promise<void> {
			if (!this.link.attached) return;
			const saving = this.saving = Promise.all([...this.#clones].map((cwd) => this.push(cwd, {
				say: (text) => log("info", "isolate.push.output", { chat: this.chat, isolate: this.name, cwd, text: text.trim() }),
			}, true)
				.catch((error: unknown) => log("warn", "isolate.push.failed", { chat: this.chat, isolate: this.name, cwd, message: String(error) }))));
			await saving;
			if (this.saving === saving) this.saving = undefined;
		}

		async #release() {
			const place = this.#place;
			this.#place = undefined;
			await place?.release();
		}

		stop(force = false): Promise<void> {
			return this.#serial(async () => {
				if (!force && (this.calls || this.#pushing.size || [...this.#sockets].some((ws) => !ws.data.closed))) return this.waitPushAcknowledgements();
				this.disconnectRelays();
				this.#stopping = true;
				const started = performance.now();
				try {
					const child = this.#server;
					if (child) {
						child.stdin.end();
						// The VM is the server's to answer for, so a server that won't exit is cut off.
						if (await Promise.race([child.exited.then(() => true), Bun.sleep(STOP_WAIT).then(() => false)]) === false) child.kill();
					}
					// A server that died leaves its VM running, so the VM's own state decides.
					if (await this.#state(this.#cut.signal) === "running" && await stopGuest(this.chat, this.#cut.signal)) {
						log("info", "isolate.stop", { chat: this.chat, isolate: this.name, ms: Math.round(performance.now() - started) });
					}
					await this.#release();
				} finally {
					this.#stopping = false;
					await this.waitPushAcknowledgements();
				}
			});
		}
	}

	const chats = new Map<number, Isolate>();
	const isolate = (chat: number) => {
		let found = chats.get(chat);
		if (!found) chats.set(chat, found = new Isolate(chat as ConversationId));
		return found;
	};

	/** Runs `work` in `target` once it is up; an isolate that can't come up runs nothing anywhere. */
	const within = async <T>(target: Isolate, cwd: string, method: string, work: () => Promise<T>, refused: (message: string) => T, signal?: AbortSignal, existingOnly?: true) => {
		target.calls++;
		// A stop must end the call even when the VM never answers the cancel.
		let late: ReturnType<typeof setTimeout> | undefined;
		const stopped = () => late = setTimeout(() => target.cutOff("a stopped call went unsettled"), STOP_WAIT);
		if (signal?.aborted) stopped();
		else signal?.addEventListener("abort", stopped, { once: true });
		try {
			try {
				// The image build and the mirror's fetch are shared, so a cut-off ends the wait, not them.
				const cut = target.cut;
				let severed = () => {};
				await Promise.race([
					target.ready(cwd, existingOnly),
					new Promise<never>((_, reject) => {
						severed = () => reject(new Error("it was cut off while starting"));
						cut.addEventListener("abort", severed, { once: true });
					}),
				]).finally(() => cut.removeEventListener("abort", severed));
			} catch (error) {
				if (error instanceof FileReadError) throw error;
				log("error", "isolate.unavailable", { chat: target.chat, isolate: target.name, method, message: error instanceof Error ? error.message : String(error) });
				return refused(error instanceof InvalidGuest
					? "This chat’s guest could not be verified, so nothing ran. Its disk was kept. Ask the workspace operator to recover it."
					: unavailable(error));
			}
			return await work();
		} finally {
			signal?.removeEventListener("abort", stopped);
			clearTimeout(late);
			target.calls--;
		}
	};

	return {
		env(cwd, chat, existingOnly) {
			const target = isolate(chat);
			const inner = target.link.env(`isolate:${target.name}`, cwd);
			const call = (method: string) => (...args: unknown[]) => {
				let complete: ((returned: boolean) => Promise<void>) | undefined;
				return within(
					target, cwd, method,
					async () => {
						const connected = target.connected();
						const started = performance.now();
						const result = await (inner[method as keyof ExecutionEnv] as (...a: unknown[]) => Promise<unknown>)(...args);
						if (CHANGES.has(method)) await target.changed(cwd).catch((error: unknown) => {
							log("warn", "isolate.work.stale", { chat, isolate: target.name, cwd, message: String(error) });
						});
						if (method === "exec") {
							const [, options, context] = args as Parameters<ExecutionEnv["exec"]>;
							const notice = target.notice(cwd);
							if (notice) options?.onOutput?.(notice, context);
							const delivery = Promise.withResolvers<boolean>();
							const active = () => !context.abortSignal?.aborted && connected();
							await target.push(cwd, { started, say(text) {
								if (!options?.onOutput || !active()) return false;
								options.onOutput(text, context);
								complete = returned => {
									delivery.resolve(returned && active());
									return target.waitPushAcknowledgements(cwd);
								};
								return delivery.promise;
							} }).catch((error: unknown) => {
								log("warn", "isolate.push.failed", { chat, isolate: target.name, cwd, message: String(error) });
							});
						}
						return result;
					},
					(message) => err(method === "exec" ? new ExecutionError("unknown", message) : new FileError("unknown", message)),
					(args.at(-1) as Context | undefined)?.abortSignal,
					existingOnly,
				).then(async result => {
					await complete?.(true);
					return result;
				}, async (error: unknown) => {
					await complete?.(false);
					throw error;
				});
			};
			const env = new Proxy(inner, {
				get(object, property) {
					const value: unknown = Reflect.get(object, property);
					if (typeof value !== "function" || property === "cleanup" || typeof property !== "string") return value;
					return call(property);
				},
			});
			return env;
		},
		bindPushOutcomes(harness) { pushLog = pushOutcomeLog(harness); },
		async idle(chat) {
			const target = chats.get(chat);
			target?.disconnectRelays();
			// File edits make no shell call, so the turn's last working tree leaves before the VM stops.
			if (target && !target.calls) await target.pushAll();
			await target?.stop();
		},
		untold: (chat, take) => chats.get(chat)?.untold(take) ?? [],
		async waitPushAcknowledgements(chat) { await chats.get(chat)?.waitPushAcknowledgements(); },
		async executor(cwd, chat) {
			return isolate(chat).executor(cwd);
		},
		async close(remainingMs = workerCloseTimeout()) {
			closing.abort(new Error("the isolates were closed"));
			for (const each of chats.values()) each.closeRelays();
			// Guests stop in parallel. Reserve the other half for server exit, VM shutdown and the close receipt.
			const wait = Math.max(0, Math.floor(remainingMs / 2));
			const saveBy = AbortSignal.timeout(wait);
			const stopBy = AbortSignal.timeout(Math.min(wait, STOP_WAIT));
			const closeBy = runtime.kvm ? AbortSignal.timeout(Math.max(0, Math.floor(remainingMs))) : undefined;
			const failures: string[] = [];
			await Promise.all([...chats.values()].map(async (each) => {
				const { saving } = each;
				const pending = saving ? until(saving, saveBy) : until(each.settled(), stopBy);
				await pending.catch(() => {
					if (!saving) return each.cutOff("its final push stalled during shutdown");
					const message = `Timed out saving the draft for chat ${each.chat}. Keep the guest disk and reopen the chat to retry the save.`;
					failures.push(message);
					each.cutOff(message);
				});
				try {
					closeBy?.throwIfAborted();
					const stopped = each.stop(true);
					await (closeBy ? until(stopped, closeBy) : stopped);
				} catch (error) {
					if (closeBy?.aborted) each.cutOff("its guest did not stop in time");
					log("warn", "isolate.stop.failed", { chat: each.chat, isolate: each.name, message: String(error) });
					if (runtime.kvm) failures.push(`Could not confirm a clean stop for chat ${each.chat}. Keep the guest disk and verify its drafts.`);
				}
			}));
			for (const chat of forced) failures.push(`Forced stop for chat ${chat}. Keep the guest disk and verify its drafts.`);
			if (failures.length) throw new Error(failures.join(" "));
		},
		repository: project,
		ref: (chat, cwd) => chatRefs(channel, chat, cwd).head,
		work: (chat, cwd) => chatRefs(channel, chat, cwd).work,
		pushBranch: cwd => pushBranch(lanes, cwd),
		async teardown(chat, cleanup) {
			if (!door) throw new Error("An isolate is torn down only through the door, which this host has not set.");
			const { outcome } = await tearing.run({ scope: "isolate", key: `${cleanup?.action ?? "teardown"}:${chat}`, signal: closing.signal, run: async (shared) => {
				const target = isolate(chat);
				if (!cleanup) await target.stop(true);
				// A push still running finishes first, so its commits arrive before the VM goes.
				await target.settled();
				const value = await target.teardown(shared, cleanup);
				return { kind: "succeeded", value };
			} });
			if (outcome.kind === "failed") throw outcome.error;
			return outcome.value;
		},
		async recover() {
			for (const chat of await channelChats(channel, container, true, closing.signal, log)) {
				if (await stopGuest(chat, closing.signal)) log("info", "isolate.recovered", { chat, isolate: isolateName(channel, chat) });
			}
			for (const chat of await pendingChats(channel, runtime)) {
				const name = isolateName(channel, chat);
				const state = await runtime.state(name, channel, chat, argv => run(argv, undefined, closing.signal));
				await recoverGuest(runtime, root, name, state, closing.signal);
			}
		},
		async landed(ref) {
			const targets = hosted ? (await channelChats(channel, container, false, closing.signal))
				.filter(chat => planRef?.(chat) === ref).map(chat => isolateName(channel, chat)) : [""];
			for (const name of targets) {
				const mirror = mirrorFor(name);
				await prepare(mirror, closing.signal);
				await fetchInto(mirror, project, closing.signal, `+${ref}:${ref}`);
			}
		},
	};
}
