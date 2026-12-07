/**
 * Each chat's file and shell calls run in an isolate of its own: a micro-VM made by Apple's
 * `container` tool, holding its own clone of each folder the chat works in, at the same path as on
 * the host. Calls cross by Ace's workspace protocol over `container exec`'s stdin and stdout, to
 * the server in isolate-server.ts. The isolate starts at the chat's first call, stops when a turn
 * ends with no call running, and boots again on the next call with its disk as it was. A call
 * never runs on the host: when the isolate can't be reached, the call fails. After each shell call,
 * the clone's HEAD leaves through the door into the project's mirror, which is the only way an
 * agent's commits reach the host.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type { Context } from "@earendil-works/chord";
import { err, type ExecutionEnv, ExecutionError, FileError } from "@earendil-works/pi-durable/env";

import type { Log } from "@ace/channel";
import { lanePlace } from "@ace/channel/external-lanes";
import { Link, PING, PING_INTERVAL, PONG, type Reply, STALE } from "@ace/channel/workspace";
import { SharedWork } from "@neuve/records-core/shared-work";

import { agentRef, type DoorResult, receiveFromIsolate } from "./door";
import { tail } from "./tail";

import { isolateServer } from "./isolate-bundle" with { type: "macro" };

const SERVER = isolateServer();
const IMAGE = [
	"FROM oven/bun:1.4.4",
	"RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*",
	"",
].join("\n");
/** This repository's test suite needed 8 GiB inside a micro-VM; 4 GiB was killed for memory. */
const MEMORY = "8G";
/** Where every isolate sees its project's read-only mirror and the server script. */
const MIRROR = "/neuve/mirror";
const SERVER_DIR = "/neuve/server";
/**
 * The longest reply line the host reads from an isolate, which bounds what a VM can make the
 * channel's worker hold. It fits the largest image the host reads (32 MB) as base64.
 */
const MAX_LINE = 64 * 1024 * 1024;
/**
 * How long a server has to exit after its input closes, or to settle a call the person stopped.
 * pi's exec kills a stopped command's process group at once, so a working server answers in
 * milliseconds; two seconds leaves room for a loaded host.
 */
const STOP_WAIT = 2_000;

/** A line the server may send: an object naming the call it answers. */
const isReply = (line: unknown): line is Reply =>
	typeof line === "object" && line !== null && ["string", "number"].includes(typeof (line as { call?: unknown }).call);

const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

export type IsolateOptions = {
	/** A directory on the system-mounted APFS image that holds mirrors, the image recipe and the server. */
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
	/** The `container` command. */
	container?: string;
	/** How often the host pings an isolate's server: by default Ace's workspace schedule, cut off after three misses. */
	ping?: number;
	/** Where a chat's commits go after each shell call. Without it, nothing leaves an isolate. */
	door?: {
		/** Most bytes one push may bring, uncompressed. */
		limit: number;
		/** Called after each push that left the chat's ref in the mirror, so commits a failed call left behind arrive with the next. */
		arrived(push: Arrival): Promise<void>;
	};
	log: Log;
};

/** Commits that arrived from a chat's clone of `cwd`: its ref in the mirror moved from `before` to `after`. */
export type Arrival = DoorResult & { chat: number; cwd: string; mirror: string; after: string };

/** The name the door gives a chat's clone of `cwd`, unique across the project's channels. */
export function agentName(channel: string, chat: number, cwd: string): string {
	return `${digest(channel).slice(0, 12)}-${chat}-${digest(cwd).slice(0, 8)}`;
}

export type Isolates = {
	/** The chat's environment for `cwd`. Every call first makes sure the chat's isolate is up. */
	env(cwd: string, chat: number): ExecutionEnv;
	/** A turn ended: stop the chat's isolate unless a call is still running. */
	idle(chat: number): Promise<void>;
	/** Stop every isolate this host started. */
	close(): Promise<void>;
	/** The project's repository, where a chat's commits arrive and a plan's branch moves. */
	repository: string;
	/** Where the chat's commits from its clone of `cwd` arrive, in the mirror and in the project. */
	ref(chat: number, cwd: string): string;
	/** Passes a ref the host moved in the project on to the mirror, so every clone can fetch it. */
	landed(ref: string): Promise<void>;
};

type Run = { stdout: string; stderr: string; code: number };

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
	const result = await run(argv, cwd, signal);
	if (result.code !== 0) {
		throw new Error(`${argv.slice(0, 3).join(" ")} failed: ${result.stderr.trim() || `exit ${result.code}`}`);
	}
	return result.stdout.trim();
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
 * given, with `$4` and `$5` as the author. The clone is made in a scratch folder of a name no one
 * else holds, beside the folder, and moved into place last, so a clone cut off part way leaves only
 * its own scratch, which no call ever ran in. It deletes nothing but that scratch; an empty folder
 * in the way is replaced, and any other refused.
 */
export function cloneScript(mirror: string): string {
	return [
		"set -e",
		'mkdir -p "$(dirname "$1")"',
		'scratch="$(mktemp -d "$1.neuve-clone.XXXXXX")"',
		'trap \'rm -rf "$scratch"\' EXIT',
		`git clone --quiet --shared --no-checkout ${mirror} "$scratch"`,
		'cd "$scratch"',
		'if [ -n "$3" ]; then git checkout --quiet -B "$3" "$2"; else git checkout --quiet --detach "$2"; fi',
		'if [ -n "$4" ]; then git config user.name "$4"; fi',
		'if [ -n "$5" ]; then git config user.email "$5"; fi',
		"cd /",
		// What `mv -T` does, which BSD mv lacks: an empty folder is replaced, any other refused.
		'if [ -e "$1" ]; then rmdir "$1"; fi',
		'mv "$scratch" "$1"',
	].join("\n");
}

export function isolates({ root, channel, project, lanes, shared = [], container = "container", ping = PING_INTERVAL, door, log }: IsolateOptions): Isolates {
	const image = `neuve-isolate:${digest(IMAGE)}`;
	const server = `${digest(SERVER)}.js`;
	const mirror = join(root, "mirrors", `${digest(project)}.git`);
	const preparing = new SharedWork<void, unknown>();
	let fetching = Promise.resolve();
	/** Aborted when the host closes the isolates, which ends every start still in progress. */
	const closing = new AbortController();

	/**
	 * Makes the image, the server script and the mirror ready: one run shared by every start that
	 * needs it, which ends when the last start waiting on it leaves.
	 */
	const prepare = async (signal: AbortSignal) => {
		const { outcome } = await preparing.run({ scope: "isolate", key: "prepare", signal, run: async (shared) => {
			await prepareOnce(shared);
			return { kind: "succeeded", value: undefined };
		} });
		if (outcome.kind === "failed") throw outcome.error;
	};
	const prepareOnce = async (signal: AbortSignal) => {
		const serverFile = join(root, "server", server);
		if (!existsSync(serverFile)) {
			await mkdir(join(root, "server"), { recursive: true });
			const temporary = `${serverFile}.${process.pid}.tmp`;
			await writeFile(temporary, SERVER);
			await rename(temporary, serverFile);
		}
		if ((await run([container, "image", "inspect", image], undefined, signal)).code !== 0) {
			const recipe = join(root, "image", digest(IMAGE));
			await mkdir(recipe, { recursive: true });
			await writeFile(join(recipe, "Containerfile"), IMAGE);
			const started = performance.now();
			await must([container, "build", "-t", image, recipe], undefined, signal);
			log("info", "isolate.image", { image, ms: Math.round(performance.now() - started) });
		}
		if (!existsSync(mirror)) {
			await mkdir(join(root, "mirrors"), { recursive: true });
			await must(["git", "init", "--bare", "--quiet", mirror], undefined, signal);
			// Clones borrow the mirror's objects, so it must never drop one.
			await must(["git", "-C", mirror, "config", "gc.pruneExpire", "never"], undefined, signal);
		}
	};

	/**
	 * Fetches `refspecs` from the host folder `from` into the mirror, one fetch at a time. Once
	 * `signal` aborts, its caller stops waiting and its fetch is killed or never starts.
	 */
	const fetchInto = (from: string, signal: AbortSignal, ...refspecs: string[]) => {
		const next = fetching.then(() => signal.aborted ? undefined : must([
			"git", "-C", mirror, "-c", "core.hooksPath=/dev/null", "fetch", "--quiet", "--no-tags", from, ...refspecs,
		], undefined, signal).then(() => undefined));
		fetching = next.catch(() => undefined);
		return until(next, signal);
	};
	/** Brings `folder`'s commit and the project's branches into the mirror. */
	const fetch = (folder: string, name: string, signal: AbortSignal) =>
		fetchInto(folder, signal, `+HEAD:refs/neuve/isolates/${name}`, "+refs/heads/*:refs/heads/*");

	/**
	 * What a clone of `cwd` starts from. A folder on the host gives its own commit; a plan's lane,
	 * which has none, gives its branch's commit in the project's repository, read by object id.
	 */
	const source = async (cwd: string) => {
		if (existsSync(join(cwd, ".git"))) {
			const commit = await must(["git", "-C", cwd, "rev-parse", "--verify", "HEAD^{commit}"]);
			const branch = (await run(["git", "-C", cwd, "symbolic-ref", "--short", "-q", "HEAD"])).stdout.trim();
			return { from: cwd, commit, branch, config: cwd };
		}
		const name = cwd.slice(`${lanes?.lanes}/`.length);
		if (!lanes || !cwd.startsWith(`${lanes.lanes}/`) || !name || name.includes("/")) {
			throw new Error(`${cwd} is neither a folder on the host nor one of this channel's lanes.`);
		}
		const { branch } = lanePlace(lanes, name);
		const commit = await must(["git", "-C", project, "rev-parse", "--verify", `refs/heads/${branch}^{commit}`]);
		return { from: project, commit, branch, config: project };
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
	 * it sends is neither a pong nor a reply naming a call, when it misses three pings, or when a call
	 * the person stopped is still unsettled two seconds later. A cut-off also kills the chat's
	 * container commands in flight. The next call starts a new server.
	 */
	class Isolate {
		readonly link = new Link(randomUUID());
		readonly name: string;
		calls = 0;
		#server?: Bun.Subprocess<"pipe", "pipe", "pipe">;
		#clones = new Set<string>();
		#queue: Promise<unknown> = Promise.resolve();
		#stopping = false;
		#cut = new AbortController();

		constructor(readonly chat: number) {
			this.name = `neuve-${digest(channel).slice(0, 12)}-${chat}`;
		}

		/** Aborted when the isolate is cut off. */
		get cut(): AbortSignal {
			return this.#cut.signal;
		}

		/** Cuts the isolate off, as the class says. A `child` that is no longer the server is left alone. */
		cutOff(reason: string, child = this.#server): void {
			if (child !== this.#server) return;
			log("warn", "isolate.cut", { chat: this.chat, isolate: this.name, reason });
			this.#cut.abort();
			this.#cut = new AbortController();
			// `container exec` passes a plain kill on to the server, which a frozen server never acts on.
			child?.kill("SIGKILL");
			this.link.detach();
		}

		#serial<T>(work: () => Promise<T>): Promise<T> {
			const next = this.#queue.then(work, work);
			this.#queue = next.catch(() => undefined);
			return next;
		}

		ready(cwd: string): Promise<void> {
			if (!this.#stopping && this.link.attached && this.#clones.has(cwd)) return Promise.resolve();
			return this.#serial(async () => {
				if (this.link.attached && this.#clones.has(cwd)) return;
				const started = performance.now();
				const signal = AbortSignal.any([this.#cut.signal, closing.signal]);
				const state = await this.#state(signal);
				if (state === "missing") await this.#create(signal);
				else if (state !== "running") await must([container, "start", this.name], undefined, signal);
				if (!this.link.attached) {
					// A VM made by an earlier build lacks this build's server script.
					await prepare(signal);
					this.#open();
				}
				const cloned = !this.#clones.has(cwd) && await this.#clone(cwd, signal);
				this.#clones.add(cwd);
				log("info", "isolate.ready", {
					chat: this.chat, isolate: this.name, was: state, cloned, ms: Math.round(performance.now() - started),
				});
			});
		}

		async #state(signal: AbortSignal): Promise<string> {
			const found = await run([container, "inspect", this.name], undefined, signal);
			if (found.code !== 0) {
				if (/not found/i.test(found.stderr)) return "missing";
				throw new Error(`container inspect failed: ${found.stderr.trim() || `exit ${found.code}`}`);
			}
			return (JSON.parse(found.stdout) as { status: { state: string } }[])[0]!.status.state;
		}

		async #create(signal: AbortSignal): Promise<void> {
			await prepare(signal);
			const mounts = [
				{ source: mirror, target: MIRROR },
				{ source: join(root, "server"), target: SERVER_DIR },
				...shared.filter(({ source }) => existsSync(source)),
			].flatMap(({ source, target }) => ["-v", `${source}:${target}:ro`]);
			await must([
				container, "run", "--detach", "--name", this.name, "--memory", MEMORY,
				"--label", `neuve.channel=${channel}`, "--label", `neuve.chat=${this.chat}`,
				...mounts, image, "sleep", "infinity",
			], undefined, signal);
			log("info", "isolate.create", { chat: this.chat, isolate: this.name, image });
		}

		#open(): void {
			const child = Bun.spawn([container, "exec", "--interactive", this.name, "bun", `${SERVER_DIR}/${server}`], {
				env: process.env, stdin: "pipe", stdout: "pipe", stderr: "pipe",
			});
			this.#server = child;
			this.link.attach((call) => {
				child.stdin.write(`${JSON.stringify(call)}\n`);
				void child.stdin.flush();
			});
			// A frozen server keeps its pipe open, so only its answers to pings show it is alive.
			let missed = 0;
			const pinger = setInterval(() => {
				if (missed++ >= STALE / PING_INTERVAL) {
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
				for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
					const lines = chunk.split("\n");
					const rest = lines.pop()!;
					for (const part of lines) {
						if (length + part.length > MAX_LINE) return tooLong();
						const line = held.join("") + part;
						held = [];
						length = 0;
						if (!line) continue;
						if (line === PONG) {
							missed = 0;
							continue;
						}
						try {
							const reply: unknown = JSON.parse(line);
							// A reply to a call the link no longer holds is dropped by the link: the server sends those after a cancel.
							if (!isReply(reply)) return this.cutOff("a line that names no call", child);
							this.link.receive(reply);
						} catch (error) {
							return this.cutOff(`a reply that isn't one: ${String(error)}`, child);
						}
					}
					held.push(rest);
					length += rest.length;
					if (length > MAX_LINE) return tooLong();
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

		/** Clones `cwd` into the isolate from its source's commit unless it is already there. */
		async #clone(cwd: string, signal: AbortSignal): Promise<boolean> {
			if ((await run([container, "exec", this.name, "test", "-e", `${cwd}/.git`], undefined, signal)).code === 0) return false;
			const { from, commit, branch, config } = await source(cwd);
			const author = await Promise.all(["user.name", "user.email"].map(async (key) =>
				(await run(["git", "-C", config, "config", "--get", key])).stdout.trim()));
			await prepare(signal);
			await fetch(from, this.name, signal);
			await must([
				container, "exec", this.name, "sh", "-c", cloneScript(MIRROR), "sh", cwd, commit, branch, ...author,
			], undefined, signal);
			log("info", "isolate.clone", { chat: this.chat, isolate: this.name, cwd, commit, branch });
			return true;
		}

		#pushing = new Map<string, Promise<void>>();

		/**
		 * Sends the HEAD of the clone at `cwd` through the door, then brings it in. It runs within the
		 * shell call that preceded it, so it ends by that call's rule; a push the door refuses is said
		 * in `say`. Shell calls run side by side, so each folder's pushes and arrivals run one at a time.
		 */
		push(cwd: string, say: (text: string) => void): Promise<void> {
			if (!door) return Promise.resolve();
			const next = (this.#pushing.get(cwd) ?? Promise.resolve()).catch(() => {}).then(() => this.#pushOnce(cwd, say, door));
			this.#pushing.set(cwd, next);
			return next;
		}

		async #pushOnce(cwd: string, say: (text: string) => void, door: NonNullable<IsolateOptions["door"]>): Promise<void> {
			const started = performance.now();
			const result = await receiveFromIsolate({
				isolate: this.name, clone: cwd, container, repository: mirror,
				chat: agentName(channel, this.chat, cwd), limit: door.limit,
				signal: this.#cut.signal,
			});
			const { before, after, refused } = result;
			log(refused ? "warn" : "info", "isolate.push", {
				chat: this.chat, isolate: this.name, cwd, before, after, ms: Math.round(performance.now() - started),
				...(refused ? { refused } : {}),
			});
			if (refused) say(`\nYour commits did not reach the host:\n${refused}\n`);
			if (after !== undefined) await door.arrived({ ...result, chat: this.chat, cwd, mirror, after });
		}

		stop(force = false): Promise<void> {
			return this.#serial(async () => {
				if (this.calls && !force) return;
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
					if (await this.#state(this.#cut.signal) !== "running") return;
					await must([container, "stop", "--time", "1", this.name], undefined, this.#cut.signal);
					log("info", "isolate.stop", { chat: this.chat, isolate: this.name, ms: Math.round(performance.now() - started) });
				} finally {
					this.#stopping = false;
				}
			});
		}
	}

	const chats = new Map<number, Isolate>();
	const isolate = (chat: number) => {
		let found = chats.get(chat);
		if (!found) chats.set(chat, found = new Isolate(chat));
		return found;
	};

	/** Runs `work` in `target` once it is up; an isolate that can't come up runs nothing anywhere. */
	const within = async <T>(target: Isolate, cwd: string, method: string, work: () => Promise<T>, refused: (message: string) => T, signal?: AbortSignal) => {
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
					target.ready(cwd),
					new Promise<never>((_, reject) => {
						severed = () => reject(new Error("it was cut off while starting"));
						cut.addEventListener("abort", severed, { once: true });
					}),
				]).finally(() => cut.removeEventListener("abort", severed));
			} catch (error) {
				const message = `This chat's isolate is unavailable, so nothing ran: ${error instanceof Error ? error.message : String(error)}`;
				log("error", "isolate.unavailable", { chat: target.chat, isolate: target.name, method, message });
				return refused(message);
			}
			return await work();
		} finally {
			signal?.removeEventListener("abort", stopped);
			clearTimeout(late);
			target.calls--;
		}
	};

	return {
		env(cwd, chat) {
			const target = isolate(chat);
			const inner = target.link.env(`isolate:${target.name}`, cwd);
			const call = (method: string) => (...args: unknown[]) => within(
				target, cwd, method,
				async () => {
					const result = await (inner[method as keyof ExecutionEnv] as (...a: unknown[]) => Promise<unknown>)(...args);
					if (method === "exec") {
						const [, options, context] = args as Parameters<ExecutionEnv["exec"]>;
						await target.push(cwd, (text) => options?.onOutput?.(text, context)).catch((error: unknown) => {
							log("warn", "isolate.push.failed", { chat, isolate: target.name, cwd, message: String(error) });
						});
					}
					return result;
				},
				(message) => err(method === "exec" ? new ExecutionError("unknown", message) : new FileError("unknown", message)),
				(args.at(-1) as Context | undefined)?.abortSignal,
			);
			const env = new Proxy(inner, {
				get(object, property) {
					const value: unknown = Reflect.get(object, property);
					if (typeof value !== "function" || property === "cleanup" || typeof property !== "string") return value;
					return call(property);
				},
			});
			return env;
		},
		async idle(chat) {
			await chats.get(chat)?.stop();
		},
		async close() {
			closing.abort(new Error("the isolates were closed"));
			await Promise.all([...chats.values()].map((each) => each.stop(true).catch((error: unknown) => {
				log("warn", "isolate.stop.failed", { chat: each.chat, isolate: each.name, message: String(error) });
			})));
		},
		repository: project,
		ref: (chat, cwd) => agentRef(agentName(channel, chat, cwd)),
		async landed(ref) {
			await prepare(closing.signal);
			await fetchInto(project, closing.signal, `+${ref}:${ref}`);
		},
	};
}
