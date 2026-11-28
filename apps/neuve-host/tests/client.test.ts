import "./fixtures/memory-secrets";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as catalog from "../src/catalog";
import { Connection } from "../src/client";
import { lines } from "../src/lines";
import { parseWorkerEnvelope } from "../src/parse";

test("releasing a channel delivers an outstanding reply before closing the connection", async () => {
	const home = await mkdtemp(join(tmpdir(), "ace-"));
	const original = { home: catalog.home, user: catalog.user, local: false };
	catalog.bind({ home, user: "owner", local: true });
	const paths = catalog.paths("chat");
	const received = Promise.withResolvers<{ id: number; socket: Socket }>();
	let peer: Socket | undefined;
	const server = createServer((socket) => {
		peer = socket;
		lines(socket, (line) => received.resolve({ id: parseWorkerEnvelope(line).id, socket }));
	});
	try {
		await mkdir(paths.base, { recursive: true });
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(paths.socket, resolve);
		});
		const connection = await Connection.running("chat");
		if (!connection) throw new Error("The fixture worker did not accept a connection");
		const reply = connection.request({ op: "say", author: "owner", text: "Hello" })
			.catch((error: unknown) => error);
		const { id, socket } = await received.promise;
		connection.close();
		// Give an early close time to reach the worker before it replies.
		await Bun.sleep(25);
		if (socket.writable) socket.write(`${JSON.stringify({ id, ok: true, value: "message accepted" })}\n`);
		expect(await reply).toBe("message accepted");
		await connection.closed;
	} finally {
		peer?.destroy();
		if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
		catalog.bind(original);
		await rm(home, { recursive: true, force: true });
	}
}, 3000);
