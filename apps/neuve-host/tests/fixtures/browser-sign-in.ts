import { expect } from "bun:test";
import { createRequire } from "node:module";
import type WebSocket from "ws";
import { GatewayClient } from "../../src/gateway-client";

const Socket: typeof WebSocket = createRequire(import.meta.url)("../../node_modules/ws/index.js");

/** Keep the private terminal transcript in memory, including on assertion failures. */
export async function inTerminal(command: string[], env: Record<string, string>, cwd: string) {
	let output = "";
	const closed = Promise.withResolvers<void>();
	const child = Bun.spawn(command, {
		env, cwd, timeout: 20_000,
		terminal: {
			data: (_, bytes) => { output += Buffer.from(bytes).toString(); },
			exit: () => closed.resolve(),
		},
	});
	try {
		const code = await child.exited;
		await closed.promise;
		return { code, output };
	} finally {
		child.terminal?.close();
	}
}

/** Use the app's client and the browser's Origin header on the public listener. */
export async function withSignedInBrowser(
	web: URL, transcript: string, exercise: (client: GatewayClient) => Promise<void>,
) {
	const match = transcript.match(/^http:\/\/[^\s]+$/m);
	if (!match || !URL.canParse(match[0])) throw new Error("Missing browser sign-in link");
	const link = new URL(match[0]);
	const token = new URLSearchParams(link.hash.slice(1)).get("token");
	if (!token || !/^[a-f0-9]{64}$/.test(token)) throw new Error("Missing owner sign-in fragment");
	expect(link.origin === web.origin && link.pathname === web.pathname && link.search === web.search).toBe(true);
	const original = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
	class BrowserSocket extends Socket {
		constructor(url: string, protocols?: string | string[]) {
			super(url, protocols, { origin: link.origin });
			this.on("error", () => {});
		}
	}
	Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: BrowserSocket });
	try {
		const client = new GatewayClient(`ws://${link.host}/ws`, token);
		try {
			const opened = Promise.withResolvers<void>();
			const unsubscribe = client.subscribe(() => {
				if (client.status === "open") opened.resolve();
				if (client.status === "closed") opened.reject(new Error("Browser sign-in failed"));
			});
			await opened.promise.finally(unsubscribe);
			await exercise(client);
			return token;
		} finally {
			client.close();
		}
	} finally {
		Object.defineProperty(globalThis, "WebSocket", original);
	}
}
