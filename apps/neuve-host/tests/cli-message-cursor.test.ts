// Ace's watch must use the posted entry as a cursor through the worker socket and distinguish an answer from silence.
import { errorFrame } from "@ace/channel/frame";
import { parseRequest } from "@ace/channel/parse";
import type { MessagePosted } from "@ace/channel/protocol";
import { fauxAssistantMessage, fauxText, fauxToolCall } from "@earendil-works/pi-ai";
import { expect, spyOn, test } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer, Socket } from "node:net";
import { join, resolve } from "node:path";
import { Fixture, OWNER } from "../../../packages/channel/tests/helpers";
import { lines } from "../src/lines";
import { parseWorkerEnvelope } from "../src/parse";

async function withCursorChannel(run: (context: {
	fixture: Fixture;
	ace: (...args: string[]) => Promise<{ code: number; stdout: string; stderr: string }>;
	watching: Promise<Socket>;
}) => Promise<void>) {
	const fixture = await Fixture.create();
	const home = join(fixture.root, "ace");
	const channel = join(home, "channels", "cursor");
	const preload = join(home, "bind.ts");
	const peers = new Set<Socket>();
	const watching = Promise.withResolvers<Socket>();
	const server = createServer(socket => {
		peers.add(socket);
		socket.on("error", () => socket.destroy());
		socket.once("close", () => peers.delete(socket));
		lines(socket, async line => {
			const { id, ...body } = parseWorkerEnvelope(line);
			const send = (frame: unknown) => socket.write(`${JSON.stringify(frame)}\n`);
			try {
				const request = parseRequest(body, OWNER);
				const value = await fixture.channel.handle(request, event => send({ id, event }));
				if (request.op === "watch") {
					const watch = value as { stop(): Promise<unknown> };
					if (socket.destroyed) return await watch.stop();
					socket.once("close", () => { void watch.stop(); });
					send({ id, ok: true, value: null });
					watching.resolve(socket);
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
		await run({ fixture, ace, watching: watching.promise });
	} finally {
		for (const peer of peers) peer.destroy();
		if (server.listening) await new Promise<void>(done => server.close(() => done()));
		await fixture.dispose();
	}
}

test("ace say --json returns the entry that ace watch --after excludes", () =>
	withCursorChannel(async ({ fixture, ace, watching }) => {
		await fixture.request({ op: "say", author: OWNER, text: "Earlier message" });
		const posted = await ace("say", "cursor", "--json", "Anchor message");
		expect({ code: posted.code, stderr: posted.stderr }).toEqual({ code: 0, stderr: "" });
		const receipt = JSON.parse(posted.stdout);
		expect(receipt).toEqual({ chat: 1, submission: expect.any(Number), entry: expect.any(Number) });
		await fixture.request({ op: "say", author: OWNER, text: "Later message" });
		const providers = spyOn(fixture.scripted.models, "getAvailable");
		const result = ace("watch", "cursor", "--after", String(receipt.entry));
		const attached = await Promise.race([watching, result]);
		if (attached instanceof Socket) attached.end();
		const watched = await result;
		expect({ ...watched, stdout: Bun.stripANSI(watched.stdout) }).toEqual({
			code: 0, stdout: "owner: Later message\n", stderr: "",
		});
		const once = await ace("watch", "cursor", "--after", String(receipt.entry), "--once", "--json");
		expect({ code: once.code, stderr: once.stderr }).toEqual({ code: 0, stderr: "" });
		expect(JSON.parse(once.stdout)).toMatchObject({ kind: "message", text: "Later message" });
		expect(providers).not.toHaveBeenCalled();
		await fixture.request({ op: "info" });
		expect(providers).toHaveBeenCalled();
	}), 25_000);

test("ace watch --once returns a live or replayed answer and reports silence", () =>
	withCursorChannel(async ({ fixture, ace, watching }) => {
		const finish = Promise.withResolvers<void>();
		fixture.script(
			fauxAssistantMessage([
				fauxText("Let me read the README first."),
				fauxToolCall("read", { path: "README.md" }),
			], { stopReason: "toolUse" }),
			async () => {
				await finish.promise;
				return fauxAssistantMessage("Here is the answer.");
			},
		);
		let result: Awaited<ReturnType<typeof ace>>;
		let cursor: string;
		try {
			const { entry } = await fixture.request<MessagePosted>({ op: "ask", author: OWNER, text: "Read the README." });
			expect(entry).toBeNumber();
			cursor = String(entry);
			const live = ace("watch", "cursor", "--after", cursor, "--once", "--json");
			await Promise.race([watching, live]);
			finish.resolve();
			result = await live;
		} finally {
			finish.resolve();
		}
		expect({ code: result.code, stderr: result.stderr }).toEqual({ code: 0, stderr: "" });
		const reply = JSON.parse(result.stdout);
		expect(reply).toEqual({
			kind: "reply", chat: 1, entry: expect.any(Number), turn: Number(cursor), at: expect.any(Number),
			text: "Here is the answer.", model: "coder", mode: "ace",
		});
		expect(reply.entry).toBeGreaterThan(Number(cursor));

		const replayed = await ace("watch", "cursor", "--after", cursor, "--once");
		expect({ ...replayed, stdout: Bun.stripANSI(replayed.stdout) }).toEqual({
			code: 0, stdout: `coder: Here is the answer.\nEntry ${reply.entry}.\n`, stderr: "",
		});

		const retry = ["watch", "cursor", "--after", String(reply.entry), "--once", "--timeout", "1", "--json"];
		const timedOut = await ace(...retry);
		expect({ code: timedOut.code, stdout: timedOut.stdout }).toEqual({ code: 1, stdout: "" });
		expect(JSON.parse(timedOut.stderr)).toEqual({
			status: "error",
			class: "failed",
			reason: "timeout",
			message: `Nothing came after entry ${reply.entry} within 1s.`,
			next: [{ command: ["ace", ...retry].join(" "), argv: ["ace", ...retry], when: "To wait again" }],
		});
	}), 25_000);

test("ace watch --once prints a failed run's last reply and exits 1", () =>
	withCursorChannel(async ({ fixture, ace }) => {
		fixture.script(fauxAssistantMessage("", {
			stopReason: "error", errorMessage: "The model rejected the request.",
		}));
		const { submission, entry } = await fixture.request<MessagePosted>({
			op: "ask", author: OWNER, text: "Read the README.",
		});
		expect(await fixture.request({ op: "wait", submission })).toBe("unanswered");
		const result = await ace("watch", "cursor", "--after", String(entry), "--once", "--json");
		expect(result.code).toBe(1);
		expect(JSON.parse(result.stdout)).toMatchObject({
			kind: "reply", entry: expect.any(Number), error: "The model rejected the request.",
		});
		expect(JSON.parse(result.stderr)).toEqual({
			status: "error", class: "failed", reason: "run_failed", message: "The model rejected the request.",
		});
	}), 25_000);

test("ace watch --once reports Stop during a tool call live and in replay", () =>
	withCursorChannel(async ({ fixture, ace, watching }) => {
		const preamble = "Let me run a long command.";
		fixture.script(fauxAssistantMessage([
			fauxText(preamble),
			fauxToolCall("bash", { command: "echo tool started; exec sleep 30" }),
		], { stopReason: "toolUse" }));
		const progress = await fixture.watch();
		try {
			const { entry } = await fixture.request<MessagePosted>({ op: "ask", author: OWNER, text: "Run it." });
			await progress.until("progress", event => event.text.includes("tool started"));
			const args = ["watch", "cursor", "--after", String(entry), "--once", "--json"];
			const waiting = ace(...args);
			await Promise.race([watching, waiting]);
			await fixture.request({ op: "stop", author: OWNER });
			const live = await waiting;
			expect(live.code).toBe(1);
			const reply = JSON.parse(live.stdout);
			const { entry: preambleEntry } = reply;
			expect(reply).toMatchObject({ kind: "reply", text: preamble, entry: expect.any(Number) });
			expect(JSON.parse(live.stderr)).toEqual({
				status: "error", class: "failed", reason: "run_stopped", message: "The run was stopped.",
			});
			expect(await ace(...args)).toEqual(live);
			expect(await ace("watch", "cursor", "--after", String(preambleEntry), "--once", "--timeout", "3s", "--json"))
				.toEqual({ code: 1, stdout: "", stderr: live.stderr });
		} finally {
			await progress.stop();
		}
	}), 25_000);

test("ace watch --once reports the last tool when the run ends without a final reply", () =>
	withCursorChannel(async ({ fixture, ace }) => {
		fixture.script(
			fauxAssistantMessage([
				fauxText("Let me read the README first."),
				fauxToolCall("read", { path: "README.md" }),
			], { stopReason: "toolUse" }),
			fauxAssistantMessage(""),
		);
		const { submission, entry } = await fixture.request<MessagePosted>({
			op: "ask", author: OWNER, text: "Read the README.",
		});
		expect(await fixture.request({ op: "wait", submission })).toBe("done");
		const result = await ace("watch", "cursor", "--after", String(entry), "--once", "--json");
		expect({ code: result.code, stdout: result.stdout }).toEqual({ code: 1, stdout: "" });
		expect(JSON.parse(result.stderr)).toEqual({
			status: "error", class: "failed", reason: "run_no_reply",
			message: `The run ended without a reply after entry ${entry}. The last tool was read.`,
		});
	}), 25_000);
