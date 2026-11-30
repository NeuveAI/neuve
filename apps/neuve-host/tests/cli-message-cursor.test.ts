// The entry printed by ace say must work as a watch cursor through the worker socket.
import { errorFrame } from "@ace/channel/frame";
import { parseRequest } from "@ace/channel/parse";
import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { Fixture, OWNER } from "../../../packages/channel/tests/helpers";
import { lines } from "../src/lines";
import { parseWorkerEnvelope } from "../src/parse";

test("ace say --json returns the entry that ace watch --after excludes", async () => {
	const fixture = await Fixture.create();
	const home = join(fixture.root, "ace");
	const channel = join(home, "channels", "cursor");
	const preload = join(home, "bind.ts");
	const peers = new Set<Socket>();
	const server = createServer(socket => {
		peers.add(socket);
		socket.once("close", () => peers.delete(socket));
		lines(socket, async line => {
			const { id, ...body } = parseWorkerEnvelope(line);
			const send = (frame: unknown) => socket.write(`${JSON.stringify(frame)}\n`);
			try {
				const request = parseRequest(body, OWNER);
				const value = await fixture.channel.handle(request, event => send({ id, event }));
				if (request.op === "watch") {
					await (value as { stop(): Promise<unknown> }).stop();
					send({ id, ok: true, value: null });
					socket.end();
				} else {
					send({ id, ok: true, value });
				}
			} catch (error) {
				send(errorFrame(id, error));
			}
		});
	});
	const ace = async (...args: string[]) => {
		const child = Bun.spawn([
			process.execPath, "--no-env-file", "--preload", preload,
			resolve(import.meta.dir, "../../neuve-cli/src/ace-cli.ts"), ...args,
		], {
			env: {
				...process.env, ACE_HOME: home, ACE_CONFIG_HOME: home, ACE_USER: OWNER,
				NEUVE_WORKSPACE_PROJECT: undefined,
			},
			stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000,
		});
		const [code, stdout, stderr] = await Promise.all([
			child.exited, child.stdout.text(), child.stderr.text(),
		]);
		return { code, stdout, stderr };
	};
	try {
		await mkdir(channel, { recursive: true });
		await writeFile(join(channel, "channel.json"), JSON.stringify({
			version: 2, id: "cursor", name: "cursor", owner: OWNER, local: true,
			prefix: "cursor", named: true, project: fixture.project, created: 0,
		}));
		await writeFile(preload, `
			import {bind} from ${JSON.stringify(resolve(import.meta.dir, "../src/catalog.ts"))};
			bind({home: ${JSON.stringify(home)}, user: ${JSON.stringify(OWNER)}, local: true});
		`);
		await new Promise<void>((ready, reject) => {
			server.once("error", reject);
			server.listen(join(channel, "channel.sock"), ready);
		});
		await fixture.request({ op: "say", author: OWNER, text: "Earlier message" });
		const posted = await ace("say", "cursor", "--json", "Anchor message");
		expect({ code: posted.code, stderr: posted.stderr }).toEqual({ code: 0, stderr: "" });
		const receipt = JSON.parse(posted.stdout);
		expect(receipt).toEqual({ chat: 1, submission: expect.any(Number), entry: expect.any(Number) });
		await fixture.request({ op: "say", author: OWNER, text: "Later message" });
		const watched = await ace("watch", "cursor", "--after", String(receipt.entry));
		expect({ ...watched, stdout: Bun.stripANSI(watched.stdout) }).toEqual({
			code: 0, stdout: "owner: Later message\n", stderr: "",
		});
	} finally {
		for (const peer of peers) peer.destroy();
		if (server.listening) await new Promise<void>(done => server.close(() => done()));
		await fixture.dispose();
	}
}, 25_000);
