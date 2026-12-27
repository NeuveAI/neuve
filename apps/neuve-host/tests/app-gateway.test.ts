import "./fixtures/memory-secrets";
import { afterEach, expect, test } from "bun:test";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, realpath, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { testTemporaryDirectory as tmpdir } from "./fixtures/temporary.ts";
import type WebSocket from "ws";

import { serveCodingUi, type CodingUi } from "../src/app-gateway";
import { chatAssetResponse } from "../src/chat-assets";
import { GatewayClient } from "../src/gateway-client";
import { startHost, type Host } from "./fixture-host";
import type { ChannelInfo, Listing, TerminalOpened, TerminalShell } from "../src/protocol";

const Socket: typeof WebSocket = createRequire(import.meta.url)("../node_modules/ws/index.js");
const roots: string[] = [];
const stops: Array<() => Promise<void>> = [];
const credential = "a".repeat(64);
const pngData = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aH3sAAAAASUVORK5CYII=";

async function place() {
	const root = await realpath(await mkdtemp(join(tmpdir(), "ab-")));
	roots.push(root);
	const app = join(root, "app");
	await mkdir(app);
	await writeFile(join(app, "index.html"), "<!doctype html><title>Ace fixture</title><main>Ace</main>");
	return { root, app };
}

async function until(read: () => boolean | Promise<boolean>, what: string) {
	const deadline = Date.now() + 20_000;
	while (!(await read())) {
		if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
		await Bun.sleep(20);
	}
}

async function refused(url: string, headers: Record<string, string>, protocols?: string[]): Promise<number> {
	return new Promise((resolve, reject) => {
		const socket = new Socket(url, protocols, { headers });
		socket.on("unexpected-response", (_, response) => { response.resume(); socket.terminate(); resolve(response.statusCode ?? 0); });
		socket.on("error", () => {});
		socket.on("open", () => { socket.close(); reject(new Error("The refused connection opened")); });
	});
}

afterEach(async () => {
	for (const stop of stops.splice(0).reverse()) await stop();
	for (const path of roots.splice(0)) await rm(path, { force: true, recursive: true });
});

test("coding listener rejects foreign browser authority before connecting privately and contains static files", async () => {
	const { root, app } = await place();
	let upstreams = 0;
	const privateHost = Bun.serve({
		hostname: "127.0.0.1", port: 0,
		fetch(request, server) { upstreams++; if (server.upgrade(request)) return; return new Response("No", { status: 400 }); },
		websocket: { message() {} },
	});
	stops.push(async () => { await privateHost.stop(true); });
	const coding = await serveCodingUi({ host: { url: `ws://127.0.0.1:${privateHost.port}/ws`, token: credential }, directory: app, port: 0 });
	stops.push(coding.close);
	const origin = new URL(coding.url).origin;
	const ws = `${origin.replace("http", "ws")}/ws`;
	const refusals: Record<string, string>[] = [
		{}, { Origin: "null" }, { Origin: "https://foreign.invalid" },
		{ Origin: origin, Host: "rebound.invalid" },
		{ Origin: origin, "Sec-Fetch-Site": "cross-site" },
		{ Origin: origin, "Sec-Fetch-Site": "same-site" },
	];
	for (const headers of refusals) expect(await refused(ws, headers)).toBe(403);
	expect(await refused(ws, { Origin: origin }, ["ace", `ace-token.${credential}`, "unsupported"])).toBe(400);
	expect(upstreams).toBe(0);
	const home = await fetch(coding.url);
	expect(await home.text()).toContain("Ace fixture");
	expect(home.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
	expect(home.headers.get("set-cookie")).toBeNull();
	expect(home.headers.get("cross-origin-resource-policy")).toBe("same-origin");
	const frame = ["assets/index-BzGA1y_e.css", "assets/app-DDGTF8rc.css", "assets/canvas-frame-Cy6ZXwHD.js"];
	const other = ["assets/index-BzGA1y_e.js", "assets/canvas-frame-Cy6ZXwHD.js.map", "assets/canvas-frame.js", "app-DDGTF8rc.css"];
	await mkdir(join(app, "assets"));
	for (const name of [...frame, ...other]) await writeFile(join(app, name), name);
	await symlink(join(app, "index.html"), join(app, "assets/link.css"));
	for (const name of [...frame, ...other, "assets/link.css", "assets/missing.css", "health"]) {
		const response = await fetch(new URL(`/${name}`, coding.url));
		expect(response.headers.get("cross-origin-resource-policy")).toBe(frame.includes(name) ? "cross-origin" : "same-origin");
		expect(response.headers.get("access-control-allow-origin")).toBeNull();
	}
	expect(await (await fetch(new URL("/workspace", coding.url))).text()).not.toContain(credential);
	await writeFile(join(root, "outside.txt"), "outside content");
	await symlink(join(root, "outside.txt"), join(app, "escape.txt"));
	expect((await fetch(new URL("/escape.txt", coding.url))).status).toBe(403);
	expect((await fetch(new URL("/%2e%2e%2foutside.txt", coding.url))).status).toBe(403);
	expect((await fetch(new URL("/ws", coding.url), { headers: { Origin: "https://foreign.invalid" } })).status).toBe(403);
	expect(upstreams).toBe(0);
});

// The private host picks a new port on restart, so the cookie must belong to the coding listener.
test("coding listener requires a credential and reuses its cookie after restart", async () => {
	const { app } = await place();
	let upstreams = 0;
	const startPrivateHost = (message: string) => {
		const server = Bun.serve({
			hostname: "127.0.0.1", port: 0,
			fetch(request, server) {
				upstreams++;
				if (server.upgrade(request, { headers: { "sec-websocket-protocol": "ace" } })) return;
				return new Response("Upgrade failed", { status: 400 });
			},
			websocket: { open(socket) { socket.send(message); }, message() {} },
		});
		const close = async () => { await server.stop(true); };
		stops.push(close);
		return { url: `ws://127.0.0.1:${server.port}/ws`, token: credential, close };
	};
	const host = startPrivateHost("Original private host");
	const coding = await serveCodingUi({ host, directory: app, port: 0 });
	stops.push(coding.close);
	const { origin, port } = new URL(coding.url);
	const probe = new URL("/ws", coding.url);
	const ws = probe.href.replace("http:", "ws:");
	const headers = { Origin: origin, "Sec-Fetch-Site": "same-origin" };
	const connect = (headers: Record<string, string>, protocols?: string[]) => new Promise<{
		protocol: string; cookie: string; message: string;
	}>((resolve, reject) => {
		const socket = new Socket(ws, protocols, { headers });
		socket.once("error", reject);
		socket.once("close", code => reject(new Error(`The socket closed before the host replied (${code})`)));
		socket.once("upgrade", response => socket.once("message", message => {
			socket.close();
			resolve({ protocol: socket.protocol, cookie: response.headers["set-cookie"]?.[0] ?? "", message: message.toString() });
		}));
	});

	expect(await refused(ws, headers)).toBe(401);
	const response = await fetch(probe);
	expect(response.status).toBe(401);
	expect(await response.text()).toBe("ace");
	expect(upstreams).toBe(0);

	const signedIn = await connect(headers, ["ace", `ace-token.${credential}`]);
	const cookie = `ace-${port}=${credential}; HttpOnly; SameSite=Strict; Path=/`;
	expect(signedIn).toEqual({ protocol: "ace", cookie, message: "Original private host" });
	const nextHost = startPrivateHost("Restarted private host");
	expect(nextHost.url).not.toBe(host.url);
	await coding.close();
	await host.close();

	const restarted = await serveCodingUi({ host: nextHost, directory: app, port: Number(port) });
	stops.push(restarted.close);
	expect(restarted.url).toBe(coding.url);
	const browserCookie = signedIn.cookie.slice(0, signedIn.cookie.indexOf(";"));
	expect(await connect({ ...headers, Cookie: browserCookie })).toEqual({
		protocol: "", cookie, message: "Restarted private host",
	});
	expect(upstreams).toBe(2);
});

test("upstream handshake failure is a visible socket close and listener shutdown is idempotent", async () => {
	const { app } = await place();
	let connections = 0;
	const privateHost = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch() { connections++; return new Response("Unavailable", { status: 503 }); } });
	stops.push(async () => { await privateHost.stop(true); });
	const coding = await serveCodingUi({ host: { url: `ws://127.0.0.1:${privateHost.port}/ws`, token: credential }, directory: app, port: 0 });
	stops.push(coding.close);
	const closed = await new Promise<number>((resolve, reject) => {
		const socket = new Socket(new URL("/ws", coding.url).href.replace("http", "ws"), ["ace", `ace-token.${credential}`], { headers: { Origin: new URL(coding.url).origin, "Sec-Fetch-Site": "same-origin" } });
		socket.on("close", code => resolve(code));
		socket.on("error", reject);
	});
	expect(closed).toBe(1011);
	expect(connections).toBe(1);
	await coding.close();
	await coding.close();
});

async function git(cwd: string, ...args: string[]) {
	const child = Bun.spawn(["git", "-c", "user.name=Neuve test", "-c", "user.email=test@neuve.invalid", "-C", cwd, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000, killSignal: "SIGKILL" });
	const [code, , stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
	if (code !== 0) throw new Error(stderr);
}

test("actual Ace client crosses the real private host with watches, verified authors, terminals, images and files", async () => {
	const { root, app } = await place();
	const home = join(root, "s"), lanes = join(root, "l"), project = join(root, "p"), script = join(root, "script.json");
	await Promise.all([mkdir(home), mkdir(lanes), mkdir(project)]);
	await git(project, "init", "-q", "-b", "main");
	await writeFile(join(project, "README.md"), "hello\n");
	const png = Uint8Array.fromBase64(pngData);
	await writeFile(join(project, "fixture.png"), png);
	await git(project, "add", "README.md", "fixture.png"); await git(project, "commit", "-qm", "initial");
	await writeFile(script, "[]"); await writeFile(`${script}.cursor`, "0");
	const environment = Object.fromEntries(Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined));
	const host: Host = await startHost({loopback: true,
		config: { home, lanes, user: "owner", port: 0, environment: { ...environment, NEUVE_TEST_SCRIPT: script }, worker: [process.execPath, ...(process.env.NEUVE_TEST_PRELOAD ? ["--preload", process.env.NEUVE_TEST_PRELOAD] : []), join(import.meta.dir, "worker.ts")] },
		models: () => [{ provider: "faux", modelId: "coder", efforts: ["off"] }],
	});
	stops.push(host.close);
	const coding: CodingUi = await serveCodingUi({ host, directory: app, port: 0 });
	stops.push(coding.close);
	const origin = new URL(coding.url).origin;
	expect((await fetch(host.url.replace("ws:", "http:"), { headers: { Origin: origin, Authorization: `Bearer ${host.token}` } })).status).toBe(403);
	const original = Object.getOwnPropertyDescriptor(globalThis, "WebSocket");
	class BrowserSocket extends Socket {
		constructor(url: string, protocols?: string | string[]) { super(url, protocols, { headers: { Origin: origin } }); this.on("error", () => {}); }
	}
	Object.defineProperty(globalThis, "WebSocket", { configurable: true, value: BrowserSocket });
	const first = new GatewayClient(`${origin.replace("http", "ws")}/ws`, host.token);
	const second = new GatewayClient(`${origin.replace("http", "ws")}/ws`, host.token);
	const initialPeople = first.people;
	try {
		await until(() => first.status === "open" && second.status === "open", "both browser connections");
		await until(() => first.people !== initialPeople, "original people snapshot");
		expect(Object.keys(first.people).every(user => user === "owner")).toBe(true);
		expect(await first.request({ op: "hello" })).toMatchObject({ user: "owner" });
		const parent = join(root, "Choose here");
		await mkdir(parent);
		await mkdir(join(parent, "my project"));
		await mkdir(join(parent, ".hidden"));
		await symlink(project, join(parent, "shortcut"));
		await symlink(script, join(parent, "file link"));
		await symlink(join(root, "absent"), join(parent, "missing link"));
		await writeFile(join(parent, "private.txt"), "file");
		expect(await first.request({ op: "folders", path: parent })).toEqual({
			path: parent, parent: root, folders: [".hidden", "my project", "shortcut"],
		});
		expect(await first.request({ op: "folders", path: join(parent, "my project") })).toEqual({
			path: join(parent, "my project"), parent, folders: [],
		});
		await expect(first.request({ op: "folders", path: "relative" })).rejects.toThrow("full path");
		await expect(first.request({ op: "folders", path: script })).rejects.toThrow("instead of a file");
		expect(await first.request({ op: "projects" })).toEqual([]);
		await first.request({ op: "project-open", path: project });
		await until(() => second.projects?.some(value => value.path === project) === true, "project broadcast");
		const channel = await first.request<Listing>({ op: "create", project });
		let events = 0;
		let author = "";
		await first.channel(channel.id, { op: "watch", chat: 1 }, { event(event) { events++; if (event.kind === "message") author = event.author; } });
		await first.channel(channel.id, { op: "say", chat: 1, author: "forged", text: "transport ownership proof" });
		await until(() => events > 0, "channel watch event");
		await expect(first.channel(channel.id, { op: "review-origin-set", chat: 1, items: [] })).rejects.toThrow("Only the host records a review association");
		const info = await first.channel<ChannelInfo>(channel.id, { op: "info" });
		expect(info.chats.length).toBe(1);
		expect(author).toBe("owner");
		const opened = await first.request<TerminalOpened>({ op: "terminal", channel: channel.id, cols: 80, rows: 24 });
		let output = "";
		first.terminal(opened.terminal, frame => { if ("data" in frame) output += Buffer.from(frame.data, "base64").toString(); });
		await first.request({ op: "terminal-input", terminal: opened.terminal, data: "printf '\\nACE_BRIDGE_OK\\n'\n" });
		await until(() => output.includes("ACE_BRIDGE_OK"), "real terminal output");
		first.close();
		await until(async () => (await second.request<TerminalShell[]>({ op: "terminals", channel: channel.id })).some(value => value.terminal === opened.terminal && !value.attached), "first socket detachment");
		expect(await second.request({ op: "hello" })).toMatchObject({ user: "owner" });
		let replay = false;
		second.terminal(opened.terminal, frame => { if ("replay" in frame && frame.replay) replay = true; });
		await second.request({ op: "terminal", channel: channel.id, terminal: opened.terminal, cols: 90, rows: 30 });
		await until(() => replay, "terminal replay on another socket");
		await second.request({ op: "terminal-close", terminal: opened.terminal });
		expect(await Bun.file(`${script}.cursor`).text()).toBe("0");

		// An image must cross the same authorized routes as a watch, including the coding listener.
		const call = "test/screenshot";
		await writeFile(script, JSON.stringify([{ tool: "read", args: { path: "fixture.png" }, id: call }, { text: "Read" }]));
		const turn = await second.channel<{ submission: number }>(channel.id, { op: "ask", author: "owner", text: "Read the fixture" });
		expect(await second.channel(channel.id, { op: "wait", submission: turn.submission })).toBe("done");
		const path = `/images/${channel.id}/1/${encodeURIComponent(call)}/0`;
		for (const url of [host.url.replace("ws:", "http:"), coding.url]) {
			const address = new URL(path, url);
			const cookie = `ace-${address.port}=${host.token}`;
			expect((await fetch(address)).status).toBe(401);
			expect((await fetch(address, { headers: { Cookie: cookie, Origin: "https://foreign.invalid" } })).status).toBe(403);
			const response = await fetch(address, { headers: { Cookie: cookie } });
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toBe("image/png");
			expect(response.headers.get("x-content-type-options")).toBe("nosniff");
			expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
			expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
			expect(response.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
			expect(new Uint8Array(await response.arrayBuffer())).toEqual(png);
			expect((await fetch(new URL(path.replace(/\/0$/, "/1"), url), { headers: { Cookie: cookie } })).status).toBe(404);
		}

		const chat = (await second.channel<ChannelInfo>(channel.id, { op: "info" })).chats[0];
		if (!chat?.cwd || chat.cwd === project) throw new Error("Missing chat lane");
		const cwd = chat.cwd;
		const log = "<output>hello from the work lane</output>\n".repeat(100_000);
		const name = "logs/long #1?.log";
		await mkdir(join(cwd, "logs"));
		await writeFile(join(cwd, name), log);
		const outside = join(dirname(cwd), "outside.txt");
		await writeFile(outside, "outside");
		await symlink(outside, join(cwd, "escape.txt"));
		await writeFile(join(cwd, "over-limit"), "");
		await truncate(join(cwd, "over-limit"), 32 * 1024 * 1024 + 1);
		const file = (path: string) => `/files/${channel.id}/${chat.id}/${encodeURIComponent(path)}`;
		for (const url of [host.url.replace("ws:", "http:"), coding.url]) {
			const address = new URL(file(name), url);
			const headers = { Cookie: `ace-${address.port}=${host.token}` };
			expect((await fetch(address)).status).toBe(401);
			expect((await fetch(address, { headers: { ...headers, Origin: "https://foreign.invalid" } })).status).toBe(403);
			expect((await fetch(address, { method: "HEAD", headers })).status).toBe(405);
			const response = await fetch(address, { headers });
			expect(response.status).toBe(200);
			expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
			expect(response.headers.get("cache-control")).toBe("no-store");
			expect(response.headers.get("x-content-type-options")).toBe("nosniff");
			expect(response.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
			expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
			expect(response.headers.get("vary")).toBe("Cookie, Authorization, Sec-WebSocket-Protocol, Origin");
			expect(await response.text()).toBe(log);
			const read = (path: string) => fetch(new URL(file(path), url), { headers });
			expect(await (await read(join(project, "README.md"))).text()).toBe("hello\n");
			for (const path of ["../outside.txt", "escape.txt", outside]) expect((await read(path)).status).toBe(403);
			for (const path of ["logs", "missing"]) expect((await read(path)).status).toBe(404);
			expect((await read("over-limit")).status).toBe(413);
		}
		const fileLink = new URL(file(name), coding.url);
		const navigation = { "Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "navigate" };
		const signedIn = { ...navigation, Cookie: `ace-${fileLink.port}=${host.token}` };
		const openedFile = await fetch(fileLink, { headers: signedIn });
		expect(openedFile.status).toBe(200);
		expect(await openedFile.text()).toBe(log);
		expect((await fetch(fileLink, { headers: { ...signedIn, "Sec-Fetch-Site": "cross-site" } })).status).toBe(403);
		expect((await fetch(fileLink, { headers: navigation })).status).toBe(401);
		expect((await fetch(new URL(path, coding.url), { headers: signedIn })).status).toBe(403);
	} finally {
		first.close(); second.close();
		if (original) Object.defineProperty(globalThis, "WebSocket", original);
	}
}, 30_000);

test("the image response serves PNG bytes and refuses an active document type", async () => {
	const url = new URL("http://localhost/images/0123456789abcdef/1/call%2Fimage/0");
	const response = await chatAssetResponse(new Request(url), url.pathname, async () => ({
		mimeType: "text/html",
		data: btoa("<html>not an image</html>"),
	}));
	expect(response.status).toBe(415);
	expect(await response.text()).toBe("");
	const image = await chatAssetResponse(new Request(url), url.pathname, async (channel, request) => {
		expect(channel).toBe("0123456789abcdef");
		expect(request).toEqual({ op: "tool-image", chat: 1, call: "call/image", index: 0 });
		return { mimeType: "image/png", data: pngData };
	});
	expect(image.status).toBe(200);
	expect(image.headers.get("content-type")).toBe("image/png");
	expect(image.headers.get("x-content-type-options")).toBe("nosniff");
	expect(image.headers.get("content-security-policy")).toBe("default-src 'none'; sandbox");
	expect(image.headers.get("cache-control")).toBe("private, max-age=31536000, immutable");
	expect(new Uint8Array(await image.arrayBuffer())).toEqual(Uint8Array.fromBase64(pngData));
});

test.each([
	{ source: "a trusted Origin", origin: "https://app.example.test", corsOrigin: "https://app.example.test" },
	{ source: "an untrusted Origin", origin: "https://app.example.test.foreign.invalid", corsOrigin: undefined },
	{ source: "no Origin", origin: undefined, corsOrigin: undefined },
])("the image response uses only the origin admitted by the listener ($source)", async ({ origin, corsOrigin }) => {
	const url = new URL("https://host.example.test/images/0123456789abcdef/1/call/0");
	const headers = origin ? { Origin: origin } : undefined;
	const response = await chatAssetResponse(new Request(url, { headers }), url.pathname, async () => ({
		mimeType: "image/png",
		data: pngData,
	}), corsOrigin);
	expect(response.status).toBe(200);
	expect(response.headers.get("access-control-allow-origin")).toBe(corsOrigin ?? null);
	expect(response.headers.get("cross-origin-resource-policy")).toBe("same-origin");
	expect(response.headers.get("vary")).toBe("Cookie, Authorization, Sec-WebSocket-Protocol, Origin");
});

test("a linked file uses the safe image types or downloads binary bytes with its filename", async () => {
	const path = "/tmp/note ü\".bin";
	const url = new URL(`https://host.example.test/files/0123456789abcdef/1/${encodeURIComponent(path)}`);
	const origin = "https://host.example.test";
	const http = new Request(url, { headers: { Origin: origin } });
	const binary = await chatAssetResponse(http, url.pathname, async (channel, request) => {
		expect(channel).toBe("0123456789abcdef");
		expect(request).toEqual({ op: "chat-file", chat: 1, path });
		return { status: 200, data: "AP8=" };
	}, origin);
	expect(binary.status).toBe(200);
	expect(binary.headers.get("content-type")).toBe("application/octet-stream");
	expect(binary.headers.get("content-disposition")).toBe("attachment; filename=\"note __.bin\"; filename*=UTF-8''note%20%C3%BC%22.bin");
	expect(binary.headers.get("access-control-allow-origin")).toBe(origin);
	expect(await binary.bytes()).toEqual(new Uint8Array([0, 255]));
	const image = await chatAssetResponse(http, url.pathname, async () => ({ status: 200, data: pngData }));
	expect(image.headers.get("content-type")).toBe("image/png");
	expect(await image.bytes()).toEqual(Uint8Array.fromBase64(pngData));
	const gone = await chatAssetResponse(http, url.pathname, async () => ({ status: 410 }));
	expect(gone.status).toBe(410);
	expect(await gone.text()).toBe("File is gone");
});
