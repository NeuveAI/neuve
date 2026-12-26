import "./fixtures/memory-secrets";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as catalog from "../src/catalog";
import { Connection } from "../src/client";
import { lines } from "../src/lines";
import { parseHostEnvelope, parseWorkerEnvelope } from "../src/parse";

test("hosted names travel only on the private worker connection", async () => {
	const who = "github-12";
	const people = { [who]: "Jo" };
	const request = { op: "ask", author: who, text: "Hi" } as const;
	const external = { id: 1, op: "channel", channel: "abcdef0012345678", request };
	for (const stamp of [{ people }, { localOwner: true }]) {
		expect(() => parseHostEnvelope(JSON.stringify({ ...external, ...stamp }), who)).toThrow();
		expect(() => parseHostEnvelope(JSON.stringify({ ...external, request: { ...request, ...stamp } }), who)).toThrow();
	}
	await withWorker(async (connection, socket) => {
		lines(socket, line => {
			const { id, ...body } = parseWorkerEnvelope(line);
			socket.write(JSON.stringify({id, ok:true, value:body}) + "\n");
		});
		expect(await connection.request(request, undefined, undefined, { people })).toEqual({ ...request, people });
		expect(await connection.request(request, undefined, undefined, { localOwner: true })).toEqual({ ...request, localOwner: true });
		expect(await connection.request(request)).toEqual(request);
		connection.close();
	});
});

async function withWorker(run: (connection: Connection, socket: Socket) => Promise<void>) {
	const home = await mkdtemp(join(tmpdir(), "ace-"));
	const original = { home: catalog.home, user: catalog.user, local: false };
	catalog.bind({ home, user: "owner", local: true });
	const paths = catalog.paths("chat");
	const accepted = Promise.withResolvers<Socket>();
	let peer: Socket | undefined;
	const server = createServer((socket) => {
		peer = socket;
		accepted.resolve(socket);
	});
	try {
		await mkdir(paths.base, { recursive: true });
		await new Promise<void>((resolve, reject) => {
			server.once("error", reject);
			server.listen(paths.socket, resolve);
		});
		const connection = await Connection.running("chat");
		if (!connection) throw new Error("The fixture worker did not accept a connection");
		await run(connection, await accepted.promise);
	} finally {
		peer?.destroy();
		if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
		catalog.bind(original);
		await rm(home, { recursive: true, force: true });
	}
}

test("releasing a channel delivers an outstanding reply before closing the connection", async () => {
	await withWorker(async (connection, socket) => {
		const received = Promise.withResolvers<number>();
		lines(socket, (line) => received.resolve(parseWorkerEnvelope(line).id));
		const reply = connection.request({ op: "say", author: "owner", text: "Hello" })
			.catch((error: unknown) => error);
		const id = await received.promise;
		connection.close();
		// Give an early close time to reach the worker before it replies.
		await Bun.sleep(25);
		if (socket.writable) socket.write(`${JSON.stringify({ id, ok: true, value: "message accepted" })}\n`);
		expect(await reply).toBe("message accepted");
		await connection.closed;
	});
}, 3000);

test("releasing a channel ends an accepted watch while an outstanding reply drains", async () => {
	await withWorker(async (connection, socket) => {
		const watchRequest = Promise.withResolvers<number>();
		const waitRequest = Promise.withResolvers<number>();
		lines(socket, (line) => {
			const request = parseWorkerEnvelope(line);
			if (request.op === "watch") watchRequest.resolve(request.id);
			if (request.op === "wait") waitRequest.resolve(request.id);
		});
		const events: string[] = [];
		const closed: string[] = [];
		const watch = connection.request({ op: "watch" }, {
			event: (event) => events.push(event.kind),
			closed: (reason) => closed.push(reason),
		});
		const watchId = await watchRequest.promise;
		socket.write(`${JSON.stringify({ id: watchId, ok: true, value: null })}\n`);
		await watch;

		const reply = connection.request({ op: "wait", submission: 1 })
			.catch((error: unknown) => error);
		const waitId = await waitRequest.promise;
		connection.close();
		const closedOnRelease = [...closed];
		socket.write(`${JSON.stringify({ id: watchId, event: { kind: "live", chat: 1 } })}\n`);
		socket.write(`${JSON.stringify({ id: waitId, ok: true, value: "done" })}\n`);

		expect(await reply).toBe("done");
		await connection.closed;
		expect(events).toEqual([]);
		expect(closedOnRelease).toEqual(["The watch was released"]);
		expect(closed).toEqual(["The watch was released"]);
	});
}, 3000);
