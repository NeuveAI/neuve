// A channel policy refusal must survive a worker reply and reach Ace's JSON stderr.
import { errorFrame } from "@ace/channel/frame";
import { parseRequest } from "@ace/channel/parse";
import { expect, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join, resolve } from "node:path";
import { Fixture, OWNER } from "../../../packages/channel/tests/helpers";
import { lines } from "../src/lines";
import { parseWorkerEnvelope } from "../src/parse";

test("ace ask reports a channel refusal with its reason and exit 1", async () => {
	const fixture = await Fixture.create();
	const author = "agent@fixture";
	const home = join(fixture.root, "ace");
	const channel = join(home, "channels", "refusal");
	const preload = join(home, "bind.ts");
	let peer: Socket | undefined;
	const server = createServer((socket) => {
		peer = socket;
		lines(socket, async (line) => {
			const { id, ...request } = parseWorkerEnvelope(line);
			try {
				const value = await fixture.request(parseRequest(request, author));
				socket.write(`${JSON.stringify({ id, ok: true, value })}\n`);
			} catch (error) {
				socket.write(`${JSON.stringify(errorFrame(id, error))}\n`);
			}
		});
	});
	try {
		await fixture.request({ op: "share", author: OWNER, shared: true });
		await mkdir(channel, { recursive: true });
		await writeFile(join(channel, "channel.json"), JSON.stringify({
			version: 2, id: "refusal", name: "refusal", owner: author, local: true,
			prefix: "refusal", named: true, project: fixture.project, created: 0,
		}));
		await writeFile(preload, `
			import {bind} from ${JSON.stringify(resolve(import.meta.dir, "../src/catalog.ts"))};
			bind({home: ${JSON.stringify(home)}, user: ${JSON.stringify(author)}, local: true});
		`);
		await new Promise<void>((ready, reject) => {
			server.once("error", reject);
			server.listen(join(channel, "channel.sock"), ready);
		});
		const child = Bun.spawn([
			process.execPath, "--no-env-file", "--preload", preload,
			resolve(import.meta.dir, "../../neuve-cli/src/ace-cli.ts"),
			"ask", "refusal", "--detach", "--json", "Hello",
		], {
			env: {
				...process.env, ACE_HOME: home, ACE_CONFIG_HOME: home, ACE_USER: author,
				NEUVE_WORKSPACE_PROJECT: undefined,
			},
			stdin: "ignore", stdout: "pipe", stderr: "pipe",
			timeout: 10_000,
		});
		const [code, stdout, stderr] = await Promise.all([
			child.exited, child.stdout.text(), child.stderr.text(),
		]);
		expect({ code, stdout, stderr }).toEqual({
			code: 1,
			stdout: "",
			stderr: '{"status":"error","class":"refused","reason":"person_required","message":"Only a person can set the chat\'s attendance."}\n',
		});
	} finally {
		peer?.destroy();
		if (server.listening) await new Promise<void>((done) => server.close(() => done()));
		await fixture.dispose();
	}
}, 20_000);
