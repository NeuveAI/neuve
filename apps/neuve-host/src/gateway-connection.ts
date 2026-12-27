import { frameError } from "@ace/channel/frame";
import type { Metadata } from "@ace/channel/protocol";
import type { HostRequest } from "./extension-protocol";
import type { Event, HostFrame, Listing, People, Presence, Project, TeamAsk, TerminalFrame } from "./protocol";

/**
 * A watch's events, then `closed` once an accepted watch ends: released, or its channel connection
 * or a relaying host closed. The owner decides whether to watch again.
 */
export type Watch = { event(event: Event): void; closed?(error: string): void };

type Pending = {
	resolve(value: unknown): void;
	reject(error: Error): void;
	watch?: Watch;
	waiting?(text: string | null): void;
	/** The watch was accepted, so a later failure ends it instead of rejecting the request. */
	accepted?: boolean;
};
export type Status = "connecting" | "open" | "closed";

/** A request's failure when the socket it was sent on closed, including on a relaying host. */
export const DISCONNECTED = "Disconnected from the host";

/** Silence while a request or watch waits before asking the host for any answer, then before calling it stalled. */
const QUIET = 5000;

type Socket = {
	readonly readyState: number;
	readonly OPEN: number;
	addEventListener(type: "open" | "close", listener: () => void): void;
	send(text: string): void;
	close(code?: number, reason?: string): void;
};

type OpenSocket = (receive: (frame: HostFrame) => void, malformed: (reason?: string) => void) => Socket;
type ChannelRequest = Extract<HostRequest, { op: "channel" }>["request"];
export type AppFrame = Extract<HostFrame, { rename: unknown } | { accounts: unknown } | { githubPull: unknown }>;

/** One WebSocket to a host gateway, reconnecting with backoff until closed. */
export abstract class GatewayConnection<R extends ChannelRequest> {
	#socket?: Socket;
	#openSocket: OpenSocket;
	#next = 1;
	#pending = new Map<number, Pending>();
	#listeners = new Set<() => void>();
	#terminals = new Map<string, (frame: TerminalFrame) => void>();
	#retry = 250;
	#timer?: ReturnType<typeof setTimeout>;
	#closed = false;
	#metadata = new Map<string, Metadata>();
	#heard = 0;
	#asked?: number;
	#watchdog?: ReturnType<typeof setInterval>;
	status: Status = "connecting";
	/**
	 * The socket is open but the host stopped answering, as while its process is suspended: TCP
	 * keeps the connection, so only silence while a request or watch waits reveals it. Any frame
	 * ends it.
	 */
	stalled = false;
	channels: Listing[] = [];
	/** Undefined until the host first sends them, so an app can tell loading from having none. */
	projects?: Project[];
	people: People = {};
	/** Asks to join the team waiting for this host's owner; only the local app receives them. */
	asks: TeamAsk[] = [];
	/** Everyone here by project ID, while the host is connected. */
	presence: Record<string, Presence[]> = {};
	settingsVersion = 0;
	/** Called after every connect so watches can be re-established. */
	onOpen?: () => void;

	protected constructor(readonly url: string, openSocket: OpenSocket) {
		this.#openSocket = openSocket;
		this.#connect();
	}

	protected reattach?(): void;
	protected disconnected?(): void;
	protected appFrame?(frame: AppFrame, current: () => boolean): void;

	protected reconnect() {
		if (this.#closed || this.status !== "closed") return;
		clearTimeout(this.#timer);
		this.#retry = 250;
		this.#connect();
	}

	#connect() {
		if (this.#closed) return;
		this.#timer = undefined;
		let reason = DISCONNECTED;
		const socket = this.#openSocket(
			frame => this.#receive(frame, socket),
			(message = DISCONNECTED) => {
				reason = message;
				socket.close(1007, "Malformed frame from the host");
			},
		);
		this.#socket = socket;
		socket.addEventListener("open", () => {
			this.#retry = 250;
			this.#heard = Date.now();
			this.#watchdog = setInterval(() => this.#check(), 1000);
			this.#set("open");
			this.request<Listing[]>({ op: "channels" }).then((channels) => {
				this.channels = this.listings(channels);
				this.emit();
			}, () => {});
			this.reattach?.();
			this.onOpen?.();
		});
		socket.addEventListener("close", () => {
			const ended = [...this.#pending.values()];
			this.#pending.clear();
			this.#metadata.clear();
			clearInterval(this.#watchdog);
			this.#asked = undefined;
			this.stalled = false;
			this.disconnected?.();
			// Listings outlive the socket so open channels stay mounted until the next connect replaces them.
			this.#set("closed");
			for (const pending of ended) {
				if (pending.accepted) pending.watch?.closed?.(reason);
				else pending.reject(new Error(reason));
			}
			if (this.#closed) return;
			this.#timer = setTimeout(() => this.#connect(), this.#retry);
			this.#retry = Math.min(this.#retry * 2, 5000);
		});
	}

	#receive(frame: HostFrame, socket: Socket) {
		this.#heard = Date.now();
		this.#asked = undefined;
		if (this.stalled) {
			this.stalled = false;
			this.emit();
		}
		if ("rename" in frame || "accounts" in frame || "githubPull" in frame) {
			return this.appFrame?.(frame, () => socket === this.#socket && socket.readyState === socket.OPEN);
		}
		if ("projects" in frame) this.projects = frame.projects;
		else if ("asks" in frame) this.asks = frame.asks;
		else if ("people" in frame) this.people = frame.people;
		else if ("presence" in frame) this.presence = frame.presence;
		else if ("settings" in frame) this.settingsVersion++;
		else if ("channels" in frame) this.channels = this.listings(frame.channels);
		else if ("terminal" in frame) return this.#terminals.get(frame.terminal)?.(frame);
		else return this.#reply(frame);
		this.emit();
	}

	#reply(frame: Extract<HostFrame, { id: number }>) {
		const pending = this.#pending.get(frame.id);
		if (!pending) return;
		if ("event" in frame) return pending.watch?.event(frame.event);
		if ("waiting" in frame) return pending.waiting?.(frame.waiting);
		// A watch keeps its entry so later events still reach it, until a failure ends it.
		if (pending.watch && frame.ok) {
			pending.accepted = true;
			return pending.resolve(frame.value);
		}
		this.#pending.delete(frame.id);
		if (frame.ok) return pending.resolve(frame.value);
		if (pending.accepted) return pending.watch?.closed?.(frame.error);
		pending.reject(frameError(frame));
	}

	#check() {
		if (this.status !== "open" || this.stalled) return;
		const now = Date.now();
		if (now - this.#heard < QUIET) return;
		if (this.#asked === undefined) {
			// An idle socket is quiet by design. An open watch counts as waiting: a relayed channel's
			// watch is often all that crosses to a frozen peer host while its chat is open.
			if (!this.#pending.size) return;
			this.#asked = now;
			this.request({ op: "hello" }).catch(() => {});
		} else if (now - this.#asked >= QUIET) {
			this.stalled = true;
			this.emit();
		}
	}

	/** A hosted channel can advance while its workspace's catalog is offline. */
	protected listings(channels: Listing[]): Listing[] {
		return channels.map((channel) => {
			const metadata = this.#metadata.get(channel.id);
			if (!metadata) return channel;
			if ((channel.revision || 0) >= metadata.revision) {
				this.#metadata.delete(channel.id);
				return channel;
			}
			return { ...channel, ...metadata };
		});
	}

	#update(channel: string, metadata: Metadata) {
		const previous = this.#metadata.get(channel);
		if (previous && previous.revision >= metadata.revision) return;
		this.#metadata.set(channel, metadata);
		this.channels = this.channels.map((listing) =>
			listing.id === channel && (listing.revision || 0) < metadata.revision
				? { ...listing, ...metadata }
				: listing
		);
		this.emit();
	}

	#set(status: Status) {
		this.status = status;
		this.emit();
	}

	protected emit() {
		for (const listener of this.#listeners) listener();
	}

	subscribe = (listener: () => void) => {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	};

	request<T = unknown>(
		request: HostRequest,
		watch?: Watch,
		trace?: string,
	): Promise<T> {
		return this.send<T>(request, watch ? { watch } : {}, trace);
	}

	protected send<T>(
		request: HostRequest,
		observe: Pick<Pending, "watch" | "waiting">,
		trace?: string,
	): Promise<T> {
		const socket = this.#socket;
		if (this.status !== "open" || !socket) return Promise.reject(new Error("Not connected to the host"));
		const id = this.#next++;
		return new Promise<T>((resolve, reject) => {
			this.#pending.set(id, { resolve, reject, ...observe });
			try {
				socket.send(JSON.stringify({ id, ...(trace ? { trace } : {}), ...request }));
			} catch (error) {
				this.#pending.delete(id);
				reject(error instanceof Error ? error : new Error(String(error)));
			}
		});
	}

	channel<T = unknown>(
		channel: string,
		request: R,
		watch?: Watch,
		trace?: string,
	): Promise<T> {
		const observe = watch && {
			closed: (error: string) => watch.closed?.(error),
			event: (event: Event) => {
				if (event.kind === "metadata") {
					const { name, summary, revision } = event;
					this.#update(channel, { name, summary, revision });
				}
				watch.event(event);
			},
		};
		return this.request<T>({ op: "channel", channel, request }, observe, trace).then((value) => {
			if (request.op === "rename") this.#update(channel, value as Metadata);
			return value;
		});
	}

	/** Receive a terminal's output and exit; returns the unsubscribe. */
	terminal(id: string, listener: (frame: TerminalFrame) => void): () => void {
		this.#terminals.set(id, listener);
		return () => this.#terminals.delete(id);
	}

	close() {
		this.#closed = true;
		clearTimeout(this.#timer);
		this.#socket?.close();
	}
}
