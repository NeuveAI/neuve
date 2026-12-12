/**
 * Runs inside an isolate and serves its chat's file and shell calls over stdin and stdout, one
 * JSON message per line, with Ace's workspace protocol. Desktop, browser and image tools stay on
 * the host, so this side offers none. When the host's end closes, running calls are stopped.
 */
import { readlinkSync, rmSync, symlinkSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";

import { type Call, PING, PONG, serve } from "@ace/channel/workspace";

import { MAX_NEUVE_LINE, neuveSocket, PROOF_TEXT_MAX } from "./isolate-wire";

const tooLarge = JSON.stringify({
	stdout: "",
	stderr: "neuve: The request is too large. Proof text can be at most 1 MiB.\n",
	code: 1,
});

rmSync(neuveSocket, { force: true });
const waiting = new Map<Socket, { neuve: number; line: string }>();
let active: { neuve: number; socket: Socket } | undefined;
let next = 0;

/** Only the host's reply frees the link, even if the requesting shim has disconnected. */
function forward() {
	if (active) return;
	const first = waiting.entries().next().value;
	if (!first) return;
	const [socket, { neuve, line }] = first;
	waiting.delete(socket);
	active = { neuve, socket };
	process.stdout.write(line + "\n");
}

const server = createServer(socket => {
	const neuve = ++next;
	socket.on("error", () => socket.destroy());
	socket.on("close", () => waiting.delete(socket));
	socket.setEncoding("utf8");
	let request = "";
	let bytes = 0;
	const receive = (chunk: string) => {
		const end = chunk.indexOf("\n");
		const part = end < 0 ? chunk : chunk.slice(0, end);
		bytes += Buffer.byteLength(part);
		// The shim must finish writing before the socket closes or it can lose the refusal to EPIPE.
		if (bytes <= MAX_NEUVE_LINE) request += part;
		if (end < 0) return;
		socket.off("data", receive);
		if (bytes > MAX_NEUVE_LINE) return socket.end(tooLarge);
		try {
			const parsed = JSON.parse(request);
			if (parsed.stdin?.length > PROOF_TEXT_MAX) return socket.end(tooLarge);
			const line = JSON.stringify({ neuve, request: parsed });
			if (Buffer.byteLength(line) > MAX_NEUVE_LINE) return socket.end(tooLarge);
			waiting.set(socket, { neuve, line });
			forward();
		} catch {
			socket.destroy();
		}
	};
	socket.on("data", receive);
});
await new Promise<void>((resolve, reject) => server.once("error", reject).listen(neuveSocket, resolve));

// Codex login shells can reset PATH. Both shells search /usr/local/bin.
const executable = process.argv[2];
const shim = join(import.meta.dir, "neuve");
try {
	symlinkSync(shim, executable);
} catch (error) {
	if (readlinkSync(executable) !== shim) throw error;
}

const envs = new Map<string, NodeExecutionEnv>();
const handle = serve((cwd) => {
	let env = envs.get(cwd);
	if (!env) envs.set(cwd, env = new NodeExecutionEnv({ cwd }));
	return env;
}, (reply) => process.stdout.write(`${JSON.stringify(reply)}\n`));

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
	buffer += chunk;
	for (let end = buffer.indexOf("\n"); end >= 0; end = buffer.indexOf("\n")) {
		const line = buffer.slice(0, end);
		buffer = buffer.slice(end + 1);
		if (line === PING) process.stdout.write(`${PONG}\n`);
		else if (line) {
			const message: Call | { neuve: number; reply: unknown } = JSON.parse(line);
			if (!("neuve" in message)) void handle(message);
			else if (active && active.neuve === message.neuve) {
				active.socket.end(JSON.stringify(message.reply));
				active = undefined;
				forward();
			}
		}
	}
});
process.stdin.on("end", async () => {
	await handle.close();
	process.exit(0);
});
