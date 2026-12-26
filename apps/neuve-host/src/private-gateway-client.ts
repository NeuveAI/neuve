import { createRequire } from "node:module";

import type WebSocket from "ws";

import { GatewayConnection } from "./gateway-connection";
import { parseHostFrame } from "./host-frame";
import type { HostFrame, Request } from "./protocol";

export { DISCONNECTED, type Status, type Watch } from "./gateway-connection";

// Bun's bare "ws" import uses its native decoder.
// This explicit package entry also bundles in a compiled CLI.
const ClientWebSocket: typeof WebSocket = typeof require === "function"
	? require("../node_modules/ws/index.js")
	: createRequire(import.meta.url)("../node_modules/ws/index.js");

/** The server's token and ws decoder stay out of the browser bundle. */
export class GatewayClient extends GatewayConnection<Request> {
	constructor(url: string, token: string) {
		super(url, (receive, malformed) => {
			const socket = new ClientWebSocket(url, ["ace", `ace-token.${token}`], {
				maxPayload: 128 * 1024 * 1024,
			});
			// The close handler settles pending work after handshake and transport errors.
			socket.addEventListener("error", () => {});
			socket.addEventListener("message", ({ data }) => {
				// An empty text frame has no protocol id and must not consume an outstanding reply.
				if (data === "") return;
				let frame: HostFrame;
				try {
					frame = parseHostFrame(String(data));
				} catch {
					// A lost reply leaves the outcome unknown. Never replay a command on reconnect.
					return malformed(`Malformed frame from the host (${Buffer.byteLength(String(data))} bytes)`);
				}
				receive(frame);
			});
			return socket;
		});
	}
}
