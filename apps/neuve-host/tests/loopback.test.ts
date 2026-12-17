import "./fixtures/memory-secrets";
import { expect, test, vi } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { proof, token } from "../src/auth";
import { config } from "../src/config";
import { local } from "../src/loopback";
import { HOST_PROTOCOL, type HostInfo, type HostRequest } from "../src/protocol";

const archive = { op: "archive", channel: "one", archived: true } as const;

async function delayed(request: HostRequest, host: "responsive" | "silent" | "disconnect" = "responsive") {
	const home = config.home;
	config.home = await mkdtemp(join(tmpdir(), "ace-loopback-"));
	const info: HostInfo = { app: "ace", home: config.home, helper: false, protocol: HOST_PROTOCOL, pid: process.pid };
	const server = Bun.serve({
		port: 0,
		hostname: "127.0.0.1",
		fetch(req, server) {
			if (server.upgrade(req)) return;
			const challenge = req.headers.get("x-ace-challenge")!;
			return Response.json(info, { headers: { "x-ace-proof": proof(info, challenge, server.port!, token()) } });
		},
		websocket: {
			message(socket, raw) {
				const { id, op } = JSON.parse(String(raw));
				if (op === "channels" || op === "hello") {
					if (host === "responsive") socket.send(JSON.stringify({ id, ok: true, value: [] }));
					return;
				}
				if (host === "disconnect") return socket.close();
				// Expire ordinary deadlines without simulating a gap between gateway frames on a responsive host.
				using clock = host === "responsive" ? vi.spyOn(Date, "now").mockReturnValue(Date.now()) : undefined;
				vi.advanceTimersByTime(15_000);
				socket.send(JSON.stringify(op === "delete"
					? { id, ok: false, error: "Unsaved work" }
					: { id, ok: true, value: "One guest kept" }));
			},
		},
	});
	try {
		vi.useFakeTimers();
		return await local(request, server.port);
	} finally {
		vi.useRealTimers();
		await server.stop(true);
		config.home = home;
		await rm(info.home, { recursive: true, force: true });
	}
}

test("archive reports retained guests after slow cleanup", async () => {
	expect(await delayed(archive)).toBe("One guest kept");
});

test("delete delivers a late refusal to discard work", async () => {
	await expect(delayed({ op: "delete", channel: "one" })).rejects.toThrow("Unsaved work");
});

test("a silent host still ends a cleanup request", async () => {
	await expect(delayed(archive, "silent")).rejects.toThrow("host stopped responding");
});

test("losing the connection ends the original cleanup request", async () => {
	await expect(delayed(archive, "disconnect")).rejects.toThrow("Disconnected from the host");
});

test("unarchive keeps the short command deadline", async () => {
	await expect(delayed({ ...archive, archived: false })).rejects.toThrow("within 10 seconds");
});
