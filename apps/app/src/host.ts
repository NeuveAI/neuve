import { GatewayClient, type Watch } from "@ace/host/gateway-client";
import type { HostRequest } from "@ace/host/extension-protocol";
import type { Hello } from "@ace/host/protocol";

import { gateway } from "./address";
import { account, hosted, restart, signedOut } from "./hosted";

declare global {
	interface Window {
		__ACE_TOKEN__?: string;
		__ACE_DESKTOP__?: boolean;
	}
}

const fragment = new URLSearchParams(location.hash.slice(1));
export const nativeToken = window.__ACE_DESKTOP__ ? window.__ACE_TOKEN__ : undefined;
// A hosted service knows the browser by its session cookie and is never sent a host's token.
const token = hosted ? undefined : window.__ACE_TOKEN__ || fragment.get("token") || undefined;
delete window.__ACE_TOKEN__;
delete window.__ACE_DESKTOP__;
if (fragment.has("token")) {
	fragment.delete("token");
	history.replaceState(
		null,
		"",
		`${location.pathname}${location.search}${fragment.size ? `#${fragment}` : ""}`,
	);
}

/**
 * A hosted service knows a socket by the cookie it opened with, which another tab may have changed
 * since this page learned whose it is. So each connection first says who it is, and nothing else is
 * sent on it until that is this page's person. For anyone else the page starts over.
 */
class HostedClient extends GatewayClient {
	#known?: Promise<unknown>;

	constructor(url: string) {
		super(url);
		this.subscribe(() => {
			if (this.status !== "open") this.#known = undefined;
		});
	}

	override request<T = unknown>(request: HostRequest, watch?: Watch, trace?: string): Promise<T> {
		if (request.op === "hello") {
			return super.request<T>(request, watch, trace).then((hello) => {
				if ((hello as Hello).user === account) return hello;
				restart();
				throw new Error("Someone else is signed in now.");
			});
		}
		this.#known ??= this.request({ op: "hello" }).catch((error) => {
			this.#known = undefined;
			throw error;
		});
		return this.#known.then(() => super.request<T>(request, watch, trace));
	}
}

// main.tsx loads the app only once there is a gateway to reach.
export const host = hosted ? new HostedClient(gateway!) : new GatewayClient(gateway!, token);

// A sign-in link opened in a tab already on this origin changes only the hash, so nothing reads it.
window.addEventListener("hashchange", () => {
	if (new URLSearchParams(location.hash.slice(1)).has("token")) location.reload();
});

/**
 * Why the host refuses this page's socket: its credentials (401), as after Ace Helper restarts
 * with a new token, or because it is a teammate's host (403, whose text names its owner). A
 * browser hides a WebSocket's status, so this asks over HTTP with what the socket sends. When a
 * hosted service has ended the session, the page loads again, which drops all it holds and offers
 * sign-in.
 */
export async function refused(): Promise<{ command: string } | { other: string } | undefined> {
	const response = await fetch(gateway!.replace(/^ws/, "http"), {
		cache: "no-store",
		...(token ? { headers: { authorization: `Bearer ${token}` } } : {}),
	}).catch(() => undefined);
	if (hosted) {
		if (response && signedOut(response)) restart();
		return;
	}
	if (response?.status === 401) return { command: await response.text() };
	if (response?.status === 403) return { other: await response.text() };
}

// Phones suspend backgrounded pages; reconnect as soon as the person comes back.
for (const event of ["visibilitychange", "online", "pageshow"]) {
	window.addEventListener(event, () => {
		if (document.visibilityState === "visible") host.wake();
	});
}

// Back can restore a page kept from before sign-out, with its channels still on screen.
window.addEventListener("pageshow", (event) => {
	if (hosted && event.persisted) restart();
});

const opens = new Set<() => void>();
host.onOpen = () => {
	for (const open of opens) open();
};

/** Runs after every host connect, so each view can re-establish its own watches. */
export function onOpen(listener: () => void) {
	opens.add(listener);
	return () => void opens.delete(listener);
}
