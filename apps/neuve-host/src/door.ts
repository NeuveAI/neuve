import { constants } from "node:fs";
import { access, chmod, mkdir, rename, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

import preReceive from "./door-hooks/pre-receive" with { type: "text" };
import { type Container, containerCommand, localContainer } from "./isolate-runtime";
import { tail } from "./tail";

/** The ends of a byte stream to the pushing Git, as a spawned process's stdout and stdin give them. */
export type PushStream = {
	output: ReadableStream<Uint8Array>;
	input: { write(chunk: Uint8Array): unknown; flush?(): unknown; end(): unknown };
};

export type DoorPush = {
	/** The host's bare repository. It is created when missing and never borrows objects from a clone. */
	repository: string;
	/** The chat the stream belongs to, as the host knows it, never as the pushing side names it. */
	chat: string;
	stream: PushStream;
	/**
	 * Stops waiting on the push. It does not stop the receiving Git, which would leave the pushed
	 * objects in quarantine: the caller ends the sending side, and the receiving Git, reading the
	 * end of its input, drops what it received.
	 */
	signal?: AbortSignal;
};

/** The agent's ref before and after the push. Equal values mean nothing landed. */
export type DoorResult = { ref: string; before: string | undefined; after: string | undefined };

const chatName = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** Where the door keeps an agent's commits in the host's repository. */
export function agentRef(chat: string): string {
	if (!chatName.test(chat)) throw new Error("A chat id must be letters, digits, '-' or '_'.");
	return `refs/neuve/agents/${chat}`;
}

/**
 * What an isolate runs, in its clone, to push `revision` (its HEAD by default) through the door. Its stdin and stdout are
 * the stream the host opened: Git's ext transport hands them to a relay that ends when the host's
 * end closes, so the push ends by itself once the host's receive-pack has answered. It forces the
 * ref, so a commit the agent amended or reset arrives too, and runs none of the clone's hooks.
 */
export function pushCommand(chat: string, revision = "HEAD"): string[] {
	if (!/^(HEAD|[0-9a-f]{40}|[0-9a-f]{64})$/.test(revision)) throw new Error("The door pushes HEAD or a commit id.");
	const relay = "exec 5<&0; cat <&5 >&4 & exec cat <&3";
	const transport = `ext::sh -c ${relay.replaceAll("%", "%%").replaceAll(" ", "% ")}`;
	return [
		"sh", "-c",
		`exec 3<&0 4>&1; git -c protocol.ext.allow=always -c core.hooksPath=/dev/null push "$1" "+$3:$2" 0</dev/null 1>&2`,
		"sh", transport, agentRef(chat), revision,
	];
}

/**
 * Receives one push over `stream` into the host's repository. Only the chat's own ref may change.
 * Git keeps the pushed objects in quarantine until fsck and the door's pre-receive hook
 * accept them (only that exact ref, no deletion), so a refused push leaves no objects or ref behind.
 */
export async function receivePush({ repository, chat, stream, signal }: DoorPush): Promise<DoorResult> {
	const ref = agentRef(chat);
	await ensureBare(repository, signal);
	const hooks = join(resolve(repository), "door-hooks");
	const hook = join(hooks, "pre-receive");
	try {
		await mkdir(hooks, { recursive: true });
		const temporary = `${hook}.${crypto.randomUUID()}.tmp`;
		await writeFile(temporary, preReceive);
		await chmod(temporary, 0o755);
		await rename(temporary, hook);
		await access(hook, constants.X_OK);
	} catch (cause) {
		throw new Error("The door's checks are missing, so it takes no push.", { cause });
	}
	const before = await resolveRef(repository, ref, signal);
	const child = Bun.spawn([
		"git",
		"-c", "core.fsmonitor=false",
		"-c", `core.hooksPath=${hooks}`,
		"-c", "receive.fsckObjects=true",
		"receive-pack", repository,
	], {
		env: { ...gitEnv(), NEUVE_DOOR_REF: ref },
		stdin: stream.output, stdout: "pipe", stderr: "ignore",
	});
	try {
		for await (const chunk of child.stdout) {
			stream.input.write(chunk);
			await stream.input.flush?.();
		}
	} finally {
		await stream.input.end();
		await child.exited;
	}
	signal?.throwIfAborted();
	return { ref, before, after: await resolveRef(repository, ref, signal) };
}

/** A push from an isolate as received, with what the pushing Git said when it did not succeed. */
export type IsolatePush = DoorResult & { refused?: string };

/**
 * Runs the push of `revision` in `isolate`'s clone at `clone` through the local runtime and
 * receives it. When receiving fails, the pushing process is killed and reaped before the error is
 * thrown. A stop kills the pushing process, so the receiving Git ends and keeps none of its objects.
 */
export async function receiveFromIsolate(
	{ isolate, clone, container = localContainer, revision, ...push }: Omit<DoorPush, "stream"> & { isolate: string; clone: string; container?: Container; revision?: string },
): Promise<IsolatePush> {
	const pusher = Bun.spawn([...containerCommand(container), "exec", "-i", "-w", clone, isolate, ...pushCommand(push.chat, revision)], {
		stdin: "pipe", stdout: "pipe", stderr: "pipe",
		...(push.signal ? { signal: push.signal, killSignal: "SIGKILL" as const } : {}),
	});
	const said = tail(pusher.stderr, 4096).catch(() => "");
	try {
		const result = await receivePush({ ...push, stream: { output: pusher.stdout, input: pusher.stdin } });
		if (await pusher.exited === 0) return result;
		return { ...result, refused: (await said).trim() || "The push was refused." };
	} catch (error) {
		pusher.kill("SIGKILL");
		throw error;
	} finally {
		await pusher.exited;
	}
}

function gitEnv() {
	return {
		PATH: process.env.PATH,
		HOME: process.env.HOME,
		XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
		GIT_NO_LAZY_FETCH: "1",
		GIT_ALLOW_PROTOCOL: "",
		GIT_TERMINAL_PROMPT: "0",
	};
}

async function run(args: string[], signal: AbortSignal | undefined, accepted = [0]) {
	const child = Bun.spawn(["git", "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args], {
		env: gitEnv(), stdin: "ignore", stdout: "pipe", stderr: "ignore",
		...(signal ? { signal } : {}),
	});
	const [text, status] = await Promise.all([new Response(child.stdout).text(), child.exited]);
	signal?.throwIfAborted();
	if (!accepted.includes(status)) throw new Error(`Git failed with exit status ${status}.`);
	return { text, status };
}

async function ensureBare(repository: string, signal: AbortSignal | undefined) {
	if (await stat(repository).then(() => true, () => false)) {
		const { text } = await run(["-C", repository, "rev-parse", "--is-bare-repository"], signal);
		if (text.trim() !== "true") throw new Error("The door's repository must be a bare repository.");
		return;
	}
	await mkdir(repository, { recursive: true });
	await run(["init", "--quiet", "--bare", repository], signal);
}

async function resolveRef(repository: string, ref: string, signal: AbortSignal | undefined) {
	const { text, status } = await run(["-C", repository, "rev-parse", "--verify", "--quiet", ref], signal, [0, 1]);
	return status === 0 ? text.trim() : undefined;
}
