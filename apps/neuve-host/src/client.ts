import { frameError, parseFrame } from "@ace/channel/frame";
import { spawn } from "node:child_process";
import { closeSync, existsSync, openSync } from "node:fs";
import { connect as dial, type Socket } from "node:net";
import { setTimeout as delay } from "node:timers/promises";

import type { Frame, Request as NativeRequest } from "@ace/channel/protocol";
import type { ExtensionRequest } from "@ace/channel/operations-protocol";
type Request = NativeRequest | ExtensionRequest | import("./native-source-protocol").NativeSourceRequest;
import { credential } from "@ace/directory/credential";

import * as catalog from "./catalog";
import { config } from "./config";
import { config as host, ensureDefaultLanes, requireHostedIsolation, settleIsolates } from "./host-config";
import type { Watch } from "./gateway-client";
import { key, workerEnv } from "./keys";
import { lines } from "./lines";
import { failure, log } from "./log";
import { CHANNEL_CLOSED, type People, type WorkerRequest } from "./protocol";
import * as tailnet from "./tailnet";

function start(id: string): void {
	ensureDefaultLanes();
	if (catalog.read(id).isolated) settleIsolates();
	// Output the worker didn't log itself, such as a crash before its log opens.
	const out = openSync(catalog.paths(id).log, "a");
	const [executable, ...args] = config.worker;
	try {
		const child = spawn(executable, [...args, id], {
			cwd: catalog.dir(id),
			detached: true,
			stdio: ["ignore", out, out],
			env: workerEnv(),
		});
		child.on(
			"error",
			(error) => log("error", "worker.spawn.failed", { channel: id, ...failure(error) }),
		);
		child.unref();
		log("info", "worker.spawn", { channel: id, pid: child.pid });
	} finally {
		closeSync(out);
	}
}

const WORKER_CONNECT_MS = 10_000;

function attempt(path: string, signal?: AbortSignal): Promise<Socket> {
	return new Promise((resolve, reject) => {
		const socket = dial({ path, signal });
		socket.once("connect", () => resolve(socket));
		socket.once("error", reject);
	});
}

type Transport = {
	/** Only the private worker connection accepts the host's people and approval metadata. */
	worker?: true;
	write(text: string): void;
	end(): void;
	closed: Promise<void>;
};

function local(socket: Socket, receive: (text: string) => void): Transport {
	lines(socket, receive);
	return {
		worker: true,
		write: (text) => socket.write(`${text}\n`),
		end: () => socket.end(),
		closed: new Promise((resolve) => socket.once("close", () => resolve())),
	};
}

/** A shared workspace owns its channels and cannot transfer them to a legacy service. */
export function requireDelegation(): void {
	if (host.hosted) throw new Error("This workspace cannot delegate a channel to another service");
}

/** Hosts hold the team's secret for its services: hosted channels and the directory. */
export async function hostedAuth(): Promise<Record<string, string>> {
	requireDelegation();
	const secret = await key("ACE_SECRET");
	if (!secret) {
		throw new Error(
			"The team's services need ACE_SECRET. Add it in Settings → Team, or with ace key set ACE_SECRET",
		);
	}
	return serviceAuth(secret);
}

/**
 * A directory a host serves names callers by Tailscale and needs no secret; a deployed one does.
 * Without a saved secret, a deployed directory's refusal says what's missing.
 */
export async function directoryAuth(): Promise<Record<string, string>> {
	const secret = await key("ACE_SECRET");
	return secret ? serviceAuth(secret) : {};
}

/** The team's services serve one tailnet, so the credential combines the secret with this Mac's. */
export async function serviceAuth(secret: string): Promise<Record<string, string>> {
	const domain = await tailnet.domain();
	if (!domain) throw new Error("The team's services need Tailscale running on this Mac.");
	return { authorization: `Bearer ${await credential(secret, domain)}` };
}

export async function hostedSocket(base: string, path: string): Promise<WebSocket> {
	const socket = new WebSocket(`${base.replace(/^http/, "ws")}${path}`, {
		headers: await hostedAuth(),
	} as unknown as string[]);
	await new Promise((resolve, reject) => {
		socket.addEventListener("open", resolve, { once: true });
		socket.addEventListener("error", () => {
			log("warn", "hosted.unreachable", { base, path });
			reject(new Error(`Cannot reach ${base}`));
		}, { once: true });
	});
	return socket;
}

async function hosted(
	base: string,
	id: string,
	receive: (text: string) => void,
): Promise<Transport> {
	const socket = await hostedSocket(base, `/channels/${id}`);
	socket.addEventListener("message", ({ data }) => receive(String(data)));
	return {
		write: (text) => socket.send(text),
		end: () => socket.close(),
		closed: new Promise((resolve) => socket.addEventListener("close", () => resolve())),
	};
}

/** A connection to a channel: its local worker, started if dormant, or its hosting service. */
export class Connection {
	#transport!: Transport;
	#next = 1;
	#pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
	#watchers = new Map<number, Watch | undefined>();
	#released = false;
	closed!: Promise<void>;

	private constructor() {}

	static async #connect(open: (receive: (text: string) => void) => Promise<Transport>) {
		const connection = new Connection();
		connection.#transport = await open((text) => {
			try { connection.#receive(parseFrame(text)); }
			catch (error) { log("warn", "worker.frame.refused", failure(error)); connection.#transport?.end(); }
		});
		connection.closed = connection.#transport.closed;
		connection.closed.then(() => {
			const error = CHANNEL_CLOSED;
			for (const [id, watch] of connection.#watchers) {
				if (connection.#pending.has(id)) continue;
				watch?.closed?.(error);
			}
			connection.#watchers.clear();
			for (const { reject } of connection.#pending.values()) reject(new Error(error));
			connection.#pending.clear();
		});
		return connection;
	}

	/** A hosted channel, which need not be in this host's catalog. */
	static hosted(base: string, id: string): Promise<Connection> {
		return Connection.#connect((receive) => hosted(base, id, receive));
	}

	/** Shutdown must never start a dormant worker. */
	static async running(id: string): Promise<Connection | undefined> {
		try {
			const socket = await attempt(catalog.paths(id).socket);
			return Connection.#connect(async (receive) => local(socket, receive));
		} catch (error) {
			const code = (error as NodeJS.ErrnoException).code;
			if (code !== "ENOENT" && code !== "ECONNREFUSED") throw error;
		}
	}

	static async open(id: string, workerSignal?: AbortSignal): Promise<Connection> {
		const record = catalog.read(id);
		requireHostedIsolation(record);
		if (record.moving) throw new Error("The channel is moving");
		if (record.hosted) return Connection.hosted(record.hosted, id);
		const { socket } = catalog.paths(id);
		let started = false;
		for (let wait = 50; wait < WORKER_CONNECT_MS; wait *= 1.5) {
			try {
				const connected = await attempt(socket, workerSignal);
				return Connection.#connect(async (receive) => local(connected, receive));
			} catch {
				workerSignal?.throwIfAborted();
				// A delete holds the worker lock until the record is gone; nothing is left to start.
				if (!existsSync(catalog.paths(id).record)) throw new Error("The channel was deleted");
				if (!started) start(id);
				started = true;
				await delay(wait, undefined, { signal: workerSignal });
			}
		}
		log("error", "worker.unreachable", { channel: id });
		throw new Error(`The channel worker did not start; see ace logs --channel ${id}`);
	}

	request<T = unknown>(
		request: Request | WorkerRequest,
		watch?: Watch,
		trace?: string,
		origin?: { people?: People; localOwner?: true },
	): Promise<T> {
		if (this.#released) return Promise.reject(new Error(CHANNEL_CLOSED));
		const id = this.#next++;
		if (watch || request.op === "watch") this.#watchers.set(id, watch);
		this.#transport.write(JSON.stringify({ id, ...(trace ? { trace } : {}), ...request, ...(this.#transport.worker && origin) }));
		return new Promise((resolve, reject) =>
			this.#pending.set(id, { resolve: resolve as (value: unknown) => void, reject })
		);
	}

	close(): void {
		if (this.#released) return;
		this.#released = true;
		for (const [id, watch] of this.#watchers) {
			this.#watchers.delete(id);
			const pending = this.#pending.get(id);
			if (pending) {
				this.#pending.delete(id);
				pending.reject(new Error(CHANNEL_CLOSED));
			} else {
				watch?.closed?.("The watch was released");
			}
		}
		if (!this.#pending.size) this.#transport.end();
	}

	#receive(frame: Frame) {
		if ("event" in frame) return this.#watchers.get(frame.id)?.event(frame.event);
		const pending = this.#pending.get(frame.id);
		this.#pending.delete(frame.id);
		if (frame.ok) {
			pending?.resolve(frame.value);
		} else {
			this.#watchers.delete(frame.id);
			pending?.reject(frameError(frame));
		}
		if (pending && this.#released && !this.#pending.size) this.#transport.end();
	}
}

export async function request<T = unknown>(id: string, body: Request | WorkerRequest): Promise<T> {
	// A resume is a local notification. Bound the connection and the reply, including a worker that accepts but stays silent.
	const signal = body.op === "resume-agents" ? AbortSignal.timeout(WORKER_CONNECT_MS) : undefined;
	const connection = await Connection.open(id, signal);
	try {
		return await connection.request<T>(body);
	} finally {
		connection.close();
	}
}
