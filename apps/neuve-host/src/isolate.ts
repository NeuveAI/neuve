/**
 * Each chat's file and shell calls run in an isolate of its own: a micro-VM made by Apple's
 * `container` tool, holding its own clone of each folder the chat works in, at the same path as on
 * the host. Calls cross by Ace's workspace protocol over `container exec`'s stdin and stdout, to
 * the server in isolate-server.ts. The isolate starts at the chat's first call, stops when a turn
 * ends with no call running, and boots again on the next call with its disk as it was. A call
 * never runs on the host: when the isolate can't be reached, the call fails.
 */
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { err, type ExecutionEnv, ExecutionError, FileError } from "@earendil-works/pi-durable/env";

import type { Log } from "@ace/channel";
import type { Images } from "@ace/channel/images";
import { Link, type Reply } from "@ace/channel/workspace";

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
/** How long a stopping server has to exit after its input closes. */
const STOP_WAIT = 2_000;

const digest = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

export type IsolateOptions = {
	/** A directory on the system-mounted APFS image that holds mirrors, the image recipe and the server. */
	root: string;
	channel: string;
	/** The project checkout whose objects each clone borrows through the mirror. */
	project: string;
	/** Host folders every isolate sees read-only at the given path, such as installed skills. */
	shared?: { source: string; target: string }[];
	/** The `container` command. */
	container?: string;
	log: Log;
};

export type Isolates = {
	/** The chat's environment for `cwd`. Every call first makes sure the chat's isolate is up. */
	env(cwd: string, chat: number): ExecutionEnv;
	/** Reads an image inside the isolate behind `env`, one of this set's envs. */
	image: Images;
	/** A turn ended: stop the chat's isolate unless a call is still running. */
	idle(chat: number): Promise<void>;
	/** Stop every isolate this host started. */
	close(): Promise<void>;
};

type Run = { stdout: string; stderr: string; code: number };

async function run(argv: string[], cwd?: string): Promise<Run> {
	const child = Bun.spawn(argv, {
		...(cwd ? { cwd } : {}),
		env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
		stdin: "ignore", stdout: "pipe", stderr: "pipe",
	});
	const [stdout, stderr, code] = await Promise.all([
		new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited,
	]);
	return { stdout, stderr, code };
}

async function must(argv: string[], cwd?: string): Promise<string> {
	const result = await run(argv, cwd);
	if (result.code !== 0) {
		throw new Error(`${argv.slice(0, 3).join(" ")} failed: ${result.stderr.trim() || `exit ${result.code}`}`);
	}
	return result.stdout.trim();
}

/** One promise at a time per key, so concurrent callers share the work in flight. */
function once<T>(cache: Map<string, Promise<T>>, key: string, work: () => Promise<T>): Promise<T> {
	let found = cache.get(key);
	if (!found) {
		cache.set(key, found = work());
		found.catch(() => cache.delete(key));
	}
	return found;
}

export function isolates({ root, channel, project, shared = [], container = "container", log }: IsolateOptions): Isolates {
	const image = `neuve-isolate:${digest(IMAGE)}`;
	const server = `${digest(SERVER)}.js`;
	const mirror = join(root, "mirrors", `${digest(project)}.git`);
	const prepared = new Map<string, Promise<void>>();
	let fetching = Promise.resolve();

	const prepare = () => once(prepared, "", async () => {
		const serverFile = join(root, "server", server);
		if (!existsSync(serverFile)) {
			await mkdir(join(root, "server"), { recursive: true });
			const temporary = `${serverFile}.${process.pid}.tmp`;
			await writeFile(temporary, SERVER);
			await rename(temporary, serverFile);
		}
		if ((await run([container, "image", "inspect", image])).code !== 0) {
			const recipe = join(root, "image", digest(IMAGE));
			await mkdir(recipe, { recursive: true });
			await writeFile(join(recipe, "Containerfile"), IMAGE);
			const started = performance.now();
			await must([container, "build", "-t", image, recipe]);
			log("info", "isolate.image", { image, ms: Math.round(performance.now() - started) });
		}
		if (!existsSync(mirror)) {
			await mkdir(join(root, "mirrors"), { recursive: true });
			await must(["git", "init", "--bare", "--quiet", mirror]);
			// Clones borrow the mirror's objects, so it must never drop one.
			await must(["git", "-C", mirror, "config", "gc.pruneExpire", "never"]);
		}
	});

	/** Brings `folder`'s commit and the project's branches into the mirror, one fetch at a time. */
	const fetch = (folder: string, name: string) => {
		const next = fetching.then(() => must([
			"git", "-C", mirror, "-c", "core.hooksPath=/dev/null", "fetch", "--quiet", "--no-tags", folder,
			`+HEAD:refs/neuve/isolates/${name}`, "+refs/heads/*:refs/heads/*",
		]).then(() => undefined));
		fetching = next.catch(() => undefined);
		return next;
	};

	class Isolate {
		readonly link = new Link(randomUUID());
		readonly name: string;
		calls = 0;
		#server?: Bun.Subprocess<"pipe", "pipe", "pipe">;
		#clones = new Set<string>();
		#queue: Promise<unknown> = Promise.resolve();
		#stopping = false;

		constructor(readonly chat: number) {
			this.name = `neuve-${digest(channel).slice(0, 12)}-${chat}`;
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
				const state = await this.#state();
				if (state === "missing") await this.#create();
				else if (state !== "running") await must([container, "start", this.name]);
				if (!this.link.attached) this.#open();
				const cloned = !this.#clones.has(cwd) && await this.#clone(cwd);
				this.#clones.add(cwd);
				log("info", "isolate.ready", {
					chat: this.chat, isolate: this.name, was: state, cloned, ms: Math.round(performance.now() - started),
				});
			});
		}

		async #state(): Promise<string> {
			const found = await run([container, "inspect", this.name]);
			if (found.code !== 0) {
				if (/not found/i.test(found.stderr)) return "missing";
				throw new Error(`container inspect failed: ${found.stderr.trim() || `exit ${found.code}`}`);
			}
			return (JSON.parse(found.stdout) as { status: { state: string } }[])[0]!.status.state;
		}

		async #create(): Promise<void> {
			await prepare();
			const mounts = [
				{ source: mirror, target: MIRROR },
				{ source: join(root, "server"), target: SERVER_DIR },
				...shared.filter(({ source }) => existsSync(source)),
			].flatMap(({ source, target }) => ["-v", `${source}:${target}:ro`]);
			await must([
				container, "run", "--detach", "--name", this.name, "--memory", MEMORY,
				"--label", `neuve.channel=${channel}`, "--label", `neuve.chat=${this.chat}`,
				...mounts, image, "sleep", "infinity",
			]);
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
			void (async () => {
				let buffer = "";
				for await (const chunk of child.stdout.pipeThrough(new TextDecoderStream())) {
					buffer += chunk;
					for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
						const line = buffer.slice(0, end);
						buffer = buffer.slice(end + 1);
						if (!line) continue;
						try {
							this.link.receive(JSON.parse(line) as Reply);
						} catch (error) {
							log("warn", "isolate.server.garbled", { chat: this.chat, isolate: this.name, message: String(error) });
							child.kill();
							return;
						}
					}
				}
			})();
			void (async () => {
				const stderr = (await new Response(child.stderr).text()).trim();
				const code = await child.exited;
				if (this.#server !== child) return;
				this.#server = undefined;
				this.link.detach();
				this.#clones.clear();
				log(this.#stopping ? "info" : "warn", "isolate.server.exit", {
					chat: this.chat, isolate: this.name, code, ...(stderr ? { stderr: stderr.slice(-2000) } : {}),
				});
			})();
		}

		/** Clones `cwd` into the isolate from the host folder's commit unless it is already there. */
		async #clone(cwd: string): Promise<boolean> {
			if ((await run([container, "exec", this.name, "test", "-e", `${cwd}/.git`])).code === 0) return false;
			const commit = await must(["git", "-C", cwd, "rev-parse", "--verify", "HEAD^{commit}"]);
			const branch = (await run(["git", "-C", cwd, "symbolic-ref", "--short", "-q", "HEAD"])).stdout.trim();
			const author = await Promise.all(["user.name", "user.email"].map(async (key) =>
				(await run(["git", "-C", cwd, "config", "--get", key])).stdout.trim()));
			await prepare();
			await fetch(cwd, this.name);
			await must([
				container, "exec", this.name, "sh", "-c",
				[
					"set -e",
					`git clone --quiet --shared --no-checkout ${MIRROR} "$1"`,
					'cd "$1"',
					'if [ -n "$3" ]; then git checkout --quiet -B "$3" "$2"; else git checkout --quiet --detach "$2"; fi',
					'if [ -n "$4" ]; then git config user.name "$4"; fi',
					'if [ -n "$5" ]; then git config user.email "$5"; fi',
				].join("\n"),
				"sh", cwd, commit, branch, ...author,
			]);
			log("info", "isolate.clone", { chat: this.chat, isolate: this.name, cwd, commit, branch });
			return true;
		}

		stop(force = false): Promise<void> {
			return this.#serial(async () => {
				if (!this.#server || (this.calls && !force)) return;
				this.#stopping = true;
				const started = performance.now();
				try {
					const child = this.#server;
					child.stdin.end();
					// The VM is the server's to answer for, so a server that won't exit is cut off.
					if (await Promise.race([child.exited.then(() => true), Bun.sleep(STOP_WAIT).then(() => false)]) === false) child.kill();
					await must([container, "stop", "--time", "1", this.name]);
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

	/** The isolate and folder behind each env this set hands out, so an image read finds its VM. */
	const owners = new WeakMap<ExecutionEnv, { target: Isolate; cwd: string }>();

	/** Runs `work` in `target` once it is up; an isolate that can't come up runs nothing anywhere. */
	const within = async <T>(target: Isolate, cwd: string, method: string, work: () => Promise<T>, refused: (message: string) => T) => {
		target.calls++;
		try {
			try {
				await target.ready(cwd);
			} catch (error) {
				const message = `This chat's isolate is unavailable, so nothing ran: ${error instanceof Error ? error.message : String(error)}`;
				log("error", "isolate.unavailable", { chat: target.chat, isolate: target.name, method, message });
				return refused(message);
			}
			return await work();
		} finally {
			target.calls--;
		}
	};

	return {
		env(cwd, chat) {
			const target = isolate(chat);
			const inner = target.link.env(`isolate:${target.name}`, cwd);
			const call = (method: string) => (...args: unknown[]) => within(
				target, cwd, method,
				() => (inner[method as keyof ExecutionEnv] as (...a: unknown[]) => Promise<unknown>)(...args),
				(message) => err(method === "exec" ? new ExecutionError("unknown", message) : new FileError("unknown", message)),
			);
			const env = new Proxy(inner, {
				get(object, property) {
					const value: unknown = Reflect.get(object, property);
					if (typeof value !== "function" || property === "cleanup" || typeof property !== "string") return value;
					return call(property);
				},
			});
			owners.set(env, { target, cwd });
			return env;
		},
		async image(path, context, env) {
			const owner = env && owners.get(env);
			if (!owner) throw new Error("Only an isolated chat's images can be read here");
			return await within(owner.target, owner.cwd, "image", () => owner.target.link.image(path, context), (message) => {
				throw new Error(message);
			});
		},
		async idle(chat) {
			await chats.get(chat)?.stop();
		},
		async close() {
			await Promise.all([...chats.values()].map((each) => each.stop(true).catch((error: unknown) => {
				log("warn", "isolate.stop.failed", { chat: each.chat, isolate: each.name, message: String(error) });
			})));
		},
	};
}
