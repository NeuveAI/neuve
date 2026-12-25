import "./fixtures/memory-secrets";
import { expect, spyOn, test } from "bun:test";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as client from "../src/client";
import * as directory from "../src/directory";
import * as team from "../src/directory-server";
import { bindConfiguredCatalog, configure } from "../src/host-config";
import * as lobby from "../src/lobby";

test("a teammate joining while the directory drive is missing goes live when it returns", async () => {
	const root = await mkdtemp(join(tmpdir(), "directory-lobby-"));
	const folder = join(root, "drive");
	const caller = { host: "fixture", login: "teammate" };
	const project = "shared";
	const presence = { ...caller, channels: ["chat"], away: false };
	const closed = Promise.withResolvers<number>();
	const live = Promise.withResolvers<void>();
	const server = Bun.serve<{ lobby: team.Seat }>({
		hostname: "127.0.0.1", port: 0,
		fetch(request, server) {
			const data = { lobby: { project, caller, presence: null } };
			if (!server.upgrade(request, { data })) return new Response(null, { status: 400 });
		},
		websocket: {
			open: team.opened,
			async message(socket, raw) { return team.received(socket, raw); },
			close(socket, code) {
				team.left(socket);
				closed.resolve(code);
			},
		},
	});
	const auth = spyOn(client, "directoryAuth").mockResolvedValue({});
	const url = spyOn(directory, "url").mockReturnValue(`http://127.0.0.1:${server.port}`);
	const stop = lobby.watch({
		host: () => caller.host, listed() {}, resync() {},
		changed() { if (lobby.presence()[project]?.length) live.resolve(); },
	});
	try {
		for (const name of ["home", "lanes", "drive"]) await mkdir(join(root, name));
		configure({ home: join(root, "home"), lanes: join(root, "lanes"), user: "owner",
			port: 0, environment: { PATH: process.env.PATH || "" }, worker: [process.execPath] });
		await bindConfiguredCatalog();
		await team.create(folder);
		await rename(folder, folder + ".offline");
		lobby.update(new Set([project]), new Map([[project, presence]]));
		expect(await closed.promise).toBe(1011);
		expect(lobby.isCovered()).toBe(false);
		await rename(folder + ".offline", folder);
		await live.promise;
		expect(lobby.presence()).toEqual({ [project]: [presence] });
		team.remove();
	} finally {
		stop();
		url.mockRestore();
		auth.mockRestore();
		await server.stop(true);
		await rm(root, { recursive: true, force: true });
	}
}, 15000);
