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

import { MAX_LINE, neuveSocket } from "./isolate-wire";

rmSync(neuveSocket, { force: true });
const pending = new Map<number, Socket>();
let next = 0;
const server = createServer(socket => {
	const neuve = ++next;
	socket.on("error", () => socket.destroy());
	socket.on("close", () => pending.delete(neuve));
	socket.setEncoding("utf8");
	let request = "";
	const receive = (chunk: string) => {
		const end = chunk.indexOf("\n");
		request += end < 0 ? chunk : chunk.slice(0, end);
		if (request.length > MAX_LINE) return socket.destroy();
		if (end < 0) return;
		socket.off("data", receive);
		pending.set(neuve, socket);
		try {
			process.stdout.write(JSON.stringify({ neuve, request: JSON.parse(request) }) + "\n");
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
			if ("neuve" in message) pending.get(message.neuve)?.end(JSON.stringify(message.reply));
			else void handle(message);
		}
	}
});
process.stdin.on("end", async () => {
	await handle.close();
	process.exit(0);
});
