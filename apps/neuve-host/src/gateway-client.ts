import type { ExtensionRequest } from "@ace/channel/operations-protocol";
import type { AccountStatus } from "@neuve/runtime/status";
import type { HostRequest } from "./extension-protocol";
import { GatewayConnection, type AppFrame } from "./gateway-connection";
import { parseHostFrame } from "./host-frame";
import type { Listing, PullUpdate, Request, TabRename, WindowState } from "./protocol";

export { DISCONNECTED, type Status, type Watch } from "./gateway-connection";

/** A client of a host gateway, shared by the app and by hosts reaching their tailnet peers. */
export class GatewayClient extends GatewayConnection<Request | ExtensionRequest> {
	#pulls = new Map<string, { repo: string; branch: string; listener: (value: PullUpdate) => void }>();
	#nextPull = 1;
	accounts?: AccountStatus[];
	/** A listed channel lost the sandbox its person had switched on. */
	onUnsandboxed?: (channel: Listing) => void;
	/** The mounted channel layout owns tab names and acknowledges changes after persisting them. */
	onRename?: (request: TabRename) => WindowState | Promise<WindowState>;

	constructor(url: string, token?: string) {
		super(url, (receive, malformed) => {
			const socket = new WebSocket(url, token ? ["ace", `ace-token.${token}`] : undefined);
			socket.addEventListener("message", ({ data }) => {
				try { receive(parseHostFrame(String(data))); }
				catch { malformed(); }
			});
			return socket;
		});
	}

	/** Retry now instead of waiting out the backoff, e.g. when a phone wakes the page. */
	wake() {
		this.reconnect();
	}

	protected override reattach() {
		for (const [id, pull] of this.#pulls) this.#openPull(id, pull);
	}

	protected override disconnected() {
		this.presence = {};
	}

	protected override appFrame(frame: AppFrame, current: () => boolean) {
		if ("rename" in frame) return void this.#rename(frame.rename, current);
		if ("githubPull" in frame) return this.#pulls.get(frame.githubPull.subscription)?.listener(frame.githubPull);
		this.accounts = frame.accounts;
		this.emit();
	}

	async #rename(request: TabRename, current: () => boolean) {
		if (!current()) return;
		let result: Extract<HostRequest, { op: "tab-result" }>["result"];
		try {
			if (request.expires <= Date.now()) throw new Error("Tab rename expired");
			if (!this.onRename) throw new Error("No channel is open in this window");
			result = { ok: true, value: await this.onRename(request) };
		} catch (error) {
			result = { ok: false, error: error instanceof Error ? error.message : String(error) };
		}
		// A reply belongs to the connection that received the command, never its replacement.
		if (!current()) return;
		this.request({ op: "tab-result", call: request.call, result }).catch(() => {});
	}

	protected override listings(channels: Listing[]): Listing[] {
		for (const channel of channels) {
			if (channel.unsandboxed && this.channels.some(({ id, unsandboxed }) => id === channel.id && !unsandboxed)) this.onUnsandboxed?.(channel);
		}
		return super.listings(channels);
	}

	/** Move a channel, hearing what the move waits on, such as keychain access, before it answers. */
	move(channel: string, target: string, waiting: (text: string | null) => void): Promise<void> {
		return this.send({ op: "move", channel, target }, { waiting });
	}

	/** Start a cloud compute channel's workspace, hearing each step until it connects. */
	startCompute(channel: string, waiting: (text: string | null) => void): Promise<void> {
		return this.send({ op: "compute-start", channel }, { waiting });
	}

	/** Deploy and join the team's services, hearing each step; see `team-deploy`. */
	deployTeam(waiting: (text: string | null) => void): Promise<{ url: string; secret: string }> {
		return this.send({ op: "team-deploy" }, { waiting });
	}

	#openPull(subscription: string, { repo, branch }: { repo: string; branch: string }) {
		void this.request({ op: "github-pull-watch", subscription, repo, branch }).catch(error => {
			if (this.status === "open") this.#pulls.get(subscription)?.listener({ pull: null, error: error.message });
		});
	}

	/** Watch the pull request from a branch, with reattachment when the host reconnects. */
	watchPull(repo: string, branch: string, listener: (value: PullUpdate) => void): () => void {
		const subscription = String(this.#nextPull++);
		const pull = { repo, branch, listener };
		this.#pulls.set(subscription, pull);
		if (this.status === "open") this.#openPull(subscription, pull);
		return () => {
			this.#pulls.delete(subscription);
			if (this.status === "open") void this.request({ op: "github-pull-unwatch", subscription }).catch(() => {});
		};
	}
}
