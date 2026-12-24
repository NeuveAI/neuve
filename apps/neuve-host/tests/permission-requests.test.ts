import "./fixtures/memory-secrets";
import { expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import type { ApprovalRequest, Event } from "@ace/channel/protocol";
import * as catalog from "../src/catalog";
import { GatewayClient } from "../src/gateway-client";
import { lines } from "../src/lines";
import { parseWorkerEnvelope } from "../src/parse";
import { type Host, startHost } from "./fixture-host";
import { testTemporaryDirectory } from "./fixtures/temporary";

const command = { kind: "command", command: "git push", folder: "/work" };
const request = (requestId: string, state: object, asked: object = command) =>
	({ requestId, callId: "call", work: "command", input: { command: "git push", sudo: true }, openedAt: 1, asked, state });

/** What a channel on the next release sends, and what this release makes of it. */
const settled: [sent: object, read: object][] = [
	[{ kind: "answered", by: "ines", label: "Ines", at: 2, decision: "allow" }, { kind: "answered", by: "ines", at: 2, decision: "allow" }],
	[{ kind: "closed", reason: "stopped", by: "ines", label: "Ines", at: 2 }, { kind: "closed", reason: "stopped" }],
	[{ kind: "closed", reason: "message", by: "ines", label: "Ines", at: 2 }, { kind: "closed", reason: "message", by: "ines" }],
	[{ kind: "closed", reason: "turn-ended", at: 2 }, { kind: "closed", reason: "turn-ended" }],
	[{ kind: "closed", reason: "runtime-resolved", at: 2 }, { kind: "closed", reason: "runtime-resolved" }],
	[{ kind: "closed", reason: "restarted", at: 2 }, { kind: "closed", reason: "restarted" }],
];

// Why: the host ended the connection on any field it didn't know, and a window dropped one silently
// and offered Allow for the rest.
test("a newer channel's permission requests keep the connection, and one this version can't read is never allowed", async () => {
	const root = await realpath(await mkdtemp(join(testTemporaryDirectory(), "pr-")));
	const servers: Server[] = [];
	const sockets: Socket[] = [];
	let connections = 0;
	const answers: unknown[] = [];
	let host: Host | undefined, client: GatewayClient | undefined;
	try {
		for (const name of ["home", "lanes", "project"]) await mkdir(join(root, name));
		host = await startHost({
			config: { home: join(root, "home"), lanes: join(root, "lanes"), user: "owner", port: 0, environment: { PATH: process.env.PATH ?? "" }, worker: [process.execPath] },
			models: () => [],
		});
		/** A channel that answers a watch with these requests and keeps every answer that reaches it. */
		const channel = async (requests: object[]) => {
			const { id } = catalog.create(join(root, "project"));
			const server = createServer((socket) => {
				connections++;
				sockets.push(socket);
				lines(socket, (line) => {
					const { id: frame, ...body } = parseWorkerEnvelope(line);
					const send = (value: object) => socket.write(`${JSON.stringify({ id: frame, ...value })}\n`);
					if (body.op === "approval-answer") answers.push(body);
					send({ ok: true, value: null });
					if (body.op === "watch") send({ event: { kind: "approval-requests", chat: 1, requests } });
				});
			});
			servers.push(server);
			await new Promise<void>((resolve) => server.listen(catalog.paths(id).socket, resolve));
			return id;
		};
		const newer = await channel([
			...settled.map(([state], index) => request(`settled-${index}`, state)),
			request("unknown", { kind: "open" }, { ...command, sudo: true }),
			request("twice", { kind: "open" }, { ...command, sudo: true }),
			request("twice", { kind: "open" }),
			request("readable", { kind: "open" }),
		]);
		// A request id is only its own channel's, so another channel can use the same one.
		const other = await channel([request("unknown", { kind: "open" })]);
		const window = client = new GatewayClient(host.url, host.token);
		await new Promise<void>((resolve) => { window.onOpen = resolve; });
		const watch = async (id: string) => {
			const { promise, resolve, reject } = Promise.withResolvers<ApprovalRequest[]>();
			await window.channel(id, { op: "watch", chat: 1, approvals: true }, {
				event: (event: Event) => { if (event.kind === "approval-requests") resolve(event.requests); },
				closed: (error) => reject(new Error(error)),
			});
			return promise;
		};
		const answer = (id: string, requestId: string, decision: "allow" | "deny") =>
			window.channel(id, { op: "approval-answer", chat: 1, author: "owner", requestId, decision });

		const requests = await watch(newer);
		await watch(other);
		expect<unknown>(requests.slice(0, settled.length)).toEqual(settled.map(([, state], index) => request(`settled-${index}`, state)));
		expect<unknown>(requests.slice(settled.length)).toEqual([
			{ ...request("unknown", { kind: "open" }, { kind: "unrecognised" }), unreadable: true },
			{ ...request("twice", { kind: "open" }, { kind: "unrecognised" }), unreadable: true },
			request("twice", { kind: "open" }),
			request("readable", { kind: "open" }),
		]);

		for (const id of ["unknown", "twice"]) {
			const refused = await answer(newer, id, "allow").catch((error: Error) => error.message);
			expect(refused).toBe("This version hasn’t read the whole request, so it can’t be allowed.");
		}
		await answer(newer, "unknown", "deny");
		// A request without a chat means the channel's first.
		await window.channel(newer, { op: "approval-answer", author: "owner", requestId: "readable", decision: "allow" });
		await answer(other, "unknown", "allow");
		expect(answers).toMatchObject([
			{ requestId: "unknown", decision: "deny" },
			{ requestId: "readable", decision: "allow" },
			{ requestId: "unknown", decision: "allow" },
		]);
		expect(connections).toBe(2);
	} finally {
		client?.close();
		for (const socket of sockets) socket.destroy();
		for (const server of servers) server.close();
		await host?.close();
		await rm(root, { recursive: true, force: true });
	}
}, 20_000);
