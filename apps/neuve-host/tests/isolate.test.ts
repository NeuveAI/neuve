// The real pipe and socket must enforce each chat's boundary without an Apple container.
import { expect, spyOn, test, vi } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";

import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import { createSession, ROOT_CONVERSATION_ID, type Harness, type Submission } from "@earendil-works/pi-durable";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";

import { images } from "../src/images";
import { createHash } from "node:crypto";

import { quote } from "@ace/channel/git";
import { buildWorktree, lanePlace } from "@ace/channel/external-lanes";
import { readThrough } from "@ace/channel/workspace";

import { repositoryOwner } from "../../../packages/harness/src/budget/owner.ts";
import { BudgetRefused } from "../../../packages/harness/src/budget/local.ts";
import { Scheduler, type Request } from "../../../packages/harness/src/budget/scheduler.ts";
import { answerNeuve, neuveAdmission } from "../src/isolate-neuve";
import { config } from "../src/host-config";
import * as runtimes from "../src/isolate-runtime";
import { type Arrival, agentName, chatRefs, cloneScript, isolateName, isolates, leftBehind, planRecovery, OUTBOX_SCRIPT, snapshotScript, teardown, teardownChannel, WORK_SCRIPT } from "../src/isolate";
import { MAX_LINE } from "../src/isolate-wire";
import { bringIn, forwardOutbox, pushedLine } from "../src/arrivals";
import { pushNotes } from "../src/push-notes";
import { pushOutcomeLog } from "../src/push-outcomes";

const STAND_IN = `#!/bin/sh
echo "$*" >> "$STATE/calls"
case "$1" in
	image|build) [ "$1:$HANG" = build:build ] && { echo $$ > "$STATE/build.pid"; exec sleep 30; }; [ "$HANG" = build ] && exit 1; exit 0 ;;
	inspect)
		[ "$HANG" = offline ] && [ -f "$STATE/offline" ] && exit 1
		[ -f "$STATE/vm" ] || { echo "Error: container not found: $2" >&2; exit 1; }
		printf '[{"configuration":{"id":"%s","labels":{"neuve.channel":"c","neuve.chat":"%s"}},"status":{"state":"%s"}}]' "$2" "\${2##*-}" "$(cat "$STATE/vm")" ;;
	run|start) [ "$1:$HANG" = start:start ] && exec sleep 30; echo running > "$STATE/vm" ;;
	stop) [ "$HANG" = lost-delete-reply ] && [ ! -f "$STATE/vm" ] && exit 1; echo stopped > "$STATE/vm" ;;
	delete)
		[ "$HANG" = offline ] && { touch "$STATE/offline"; echo "offline" >&2; exit 1; }
		[ "$HANG" = delete ] && { echo "Error: the VM is busy" >&2; exit 1; }
		rm -f "$STATE/vm"
		if [ "$HANG" = lost-delete-reply ]; then echo "connection closed" >&2; exit 1; fi ;;
	list) [ -f "$STATE/vm" ] && printf '[{"configuration":{"id":"${isolateName("c", 1)}","labels":{"neuve.channel":"c","neuve.chat":"1"}},"status":{"state":"%s"}}]' "$(cat "$STATE/vm")" || echo "[]" ;;
	exec)
		[ "$HANG" = lost ] && exit 1
		shift; [ "$1" = "--interactive" ] && shift
		[ "$1" = "-i" ] && shift && [ "$1" = "-w" ] && cd "$2" && shift 2
		shift
		mkdir -p "$ROOT/shims"
		export PATH="$ROOT/shims:$PATH" TMPDIR="$STATE"
		[ "$1" = codex ] && exec "$ROOT/bin/codex"
		if [ "$1" = bun ]; then
			case "$SERVER" in
				garbled) echo "not a reply"; exec bun "$ROOT/server/$(basename "$2")" "$ROOT/shims/neuve" ;;
				double) printf '{"neuve":1,"request":{"argv":["--version"],"cwd":"/"}}\n{"neuve":2,"request":{"argv":["--version"],"cwd":"/"}}\n'; exec sleep 30 ;;
				unsolicited) echo '{"neuve":1,"written":true}'; exec sleep 30 ;;
				forged) echo '{"neuve":1,"request":{"argv":["jobs"],"cwd":"/","chat":2},"call":1}'; exec sleep 30 ;;
				stdin) echo '{"neuve":1,"request":{"argv":["--version"],"cwd":"/","stdin":"x"}}'; exec sleep 30 ;;
				argv) bun -e 'console.log(JSON.stringify({neuve:1,request:{argv:["vent","é".repeat(40000)],cwd:"/"}}))'; exec sleep 30 ;;
				oversized) bun -e 'console.log(JSON.stringify({neuve:1,request:{argv:["proof","record","a..b","--stdin"],cwd:"/",stdin:"x".repeat(1048577)}}))'; exec sleep 30 ;;
				workspace) printf '{"call":1,"result":"'; head -c 67108864 /dev/zero | tr '\\0' a; exec sleep 30 ;;
				disguised) printf '{"call":1,"neuve":1,"request":"'; head -c 6356992 /dev/zero | tr '\\0' a; echo '"}'; exec sleep 30 ;;
				flood) printf '{"neuve":1,"request":{"argv":["'; head -c 8000000 /dev/zero | tr '\\0' a; exec sleep 30 ;;
				stubborn) bun "$ROOT/server/$(basename "$2")" "$ROOT/shims/neuve"; exec sleep 30 ;;
				cold|paused)
					[ "$SERVER" = paused ] && echo '{"pong":true}'
					sleep 0.6
					exec bun "$ROOT/server/$(basename "$2")" "$ROOT/shims/neuve" ;;
				frozen) exec sleep 30 ;;
				deaf) exec bun -e 'process.stdin.on("data", (d) => { if (String(d).includes("ping")) process.stdout.write("{\\"pong\\":true}\\n"); })' ;;
				badbytes) exec bun -e 'process.stdin.on("data", (d) => { for (const l of String(d).split("\\n")) if (l.includes("method")) process.stdout.write(JSON.stringify({ call: JSON.parse(l).call, result: { ok: true, value: { $bytes: "!" } } }) + "\\n"); })' ;;
				resultless) exec bun -e 'process.stdin.on("data", (d) => { for (const l of String(d).split("\\n")) if (l.includes("method")) process.stdout.write(JSON.stringify({ call: JSON.parse(l).call, result: null }) + "\\n"); })' ;;
				callless) exec bun -e 'process.stdin.on("data", (d) => { for (const l of String(d).split("\\n")) process.stdout.write(l.includes("ping") ? "{\\"pong\\":true}\\n" : l.includes("method") ? "{}\\n" : ""); })' ;;
				*) exec bun "$ROOT/server/$(basename "$2")" "$ROOT/shims/neuve" ;;
			esac
		fi
		# The VM sees the project's mirror at a fixed path; on the host it is wherever $MIRROR says.
		if [ "$1" = sh ] && [ "$2" = -c ] && [ -n "$MIRROR" ]; then script="$(printf '%s' "$3" | sed "s#/neuve/mirror#$MIRROR#g")"; shift 3; for a; do shift; set -- "$@" "$(printf '%s' "$a" | sed "s#^/neuve/mirror#$MIRROR#")"; done; exec sh -c "$script" "$@"; fi
		exec "$@" ;;
esac
`;

async function fixture(run: (paths: { root: string; folder: string; calls: () => Promise<string[]>; container: string }) => Promise<void>) {
	const base = await realpath(await mkdtemp(join(tmpdir(), "isolate-")));
	const previous = { STATE: process.env.STATE, ROOT: process.env.ROOT, SERVER: process.env.SERVER, HANG: process.env.HANG, MIRROR: process.env.MIRROR };
	try {
		const root = join(base, "root");
		const folder = join(base, "folder");
		await mkdir(root);
		await mkdir(join(folder, ".git"), { recursive: true });
		const container = join(base, "container");
		await writeFile(container, STAND_IN);
		await chmod(container, 0o755);
		process.env.STATE = base;
		process.env.ROOT = root;
		const calls = async () => (await readFile(join(base, "calls"), "utf8").catch(() => "")).trim().split("\n").map((line) => line.split(" ")[0]!);
		await run({ root, folder, calls, container });
	} finally {
		process.env.STATE = previous.STATE;
		process.env.ROOT = previous.ROOT;
		process.env.SERVER = previous.SERVER;
		process.env.HANG = previous.HANG;
		process.env.MIRROR = previous.MIRROR;
		await rm(base, { recursive: true, force: true });
	}
}

const log = () => {};

test("concurrent first calls share one isolate, an idle turn stops it, and the next call boots it with its files", async () => {
	await fixture(async ({ root, folder, calls, container }) => {
		const places: string[] = [];
		const set = isolates({ root, channel: "c", project: folder, container, log,
			admit: async () => {
				places.push("admitted");
				return { async release() { places.push((await calls()).at(-1)!); } };
			},
		});
		const env = set.env(folder, 1);
		const [written, listed] = await Promise.all([
			env.writeFile(join(folder, "note"), "kept", BACKGROUND_CONTEXT),
			env.exists(folder, BACKGROUND_CONTEXT),
		]);
		expect(written.ok && listed.ok).toBe(true);
		expect((await calls()).filter((call) => call === "run")).toHaveLength(1);
		expect(places).toEqual(["admitted"]);

		await set.idle(1);
		expect((await calls()).at(-1)).toBe("stop");
		expect(places).toEqual(["admitted", "stop"]);

		const read = await env.readTextFile(join(folder, "note"), BACKGROUND_CONTEXT);
		expect(read).toEqual({ ok: true, value: "kept" });
		expect((await calls()).filter((call) => call === "start")).toHaveLength(1);
		await set.close();
		expect(places).toEqual(["admitted", "stop", "admitted", "stop"]);
	});
});

test("a full agent pool keeps the guest off until admitted and closing withdraws the wait", async () => {
	await fixture(async ({ root, folder, calls, container }) => {
		const waiting = Promise.withResolvers<void>();
		const set = isolates({ root, channel: "c", project: folder, container, log,
			admit: ({ signal }) => new Promise((_, reject) => {
				signal.addEventListener("abort", () => reject(signal.reason), { once: true });
				waiting.resolve();
			}),
		});
		const started = set.env(folder, 1).exists(folder, BACKGROUND_CONTEXT);
		await Promise.race([waiting.promise, started]);
		await set.close();
		expect((await started).ok).toBe(false);
		expect(await calls()).not.toContain("run");
	});
});

test("a turn that ends while a call still runs leaves the isolate up", async () => {
	await fixture(async ({ root, folder, calls, container }) => {
		const set = isolates({ root, channel: "c", project: folder, container, log });
		const env = set.env(folder, 1);
		const running = env.exec("sleep 1", {}, BACKGROUND_CONTEXT);
		await Bun.sleep(400);
		await set.idle(1);
		expect(await calls()).not.toContain("stop");
		expect((await running).ok).toBe(true);
		await set.close();
		expect((await calls()).at(-1)).toBe("stop");
	});
});

test("a call whose isolate can't start fails and runs nothing on the host", async () => {
	await fixture(async ({ root, folder }) => {
		const marker = join(folder, "ran-on-host");
		let held = 0;
		const set = isolates({ root, channel: "c", project: folder, container: join(root, "missing"), log,
			admit: async () => {
				held++;
				return { release() { held--; } };
			},
		});
		const env = set.env(folder, 1);
		const ran = await env.exec(`touch '${marker}'`, {}, BACKGROUND_CONTEXT);
		expect(ran.ok).toBe(false);
		expect(held).toBe(0);
		const wrote = await env.writeFile(marker, "x", BACKGROUND_CONTEXT);
		expect(wrote.ok).toBe(false);
		expect(held).toBe(0);
		expect(await Bun.file(marker).exists()).toBe(false);
	});
});

test("a server that won't exit is cut off, so stopping still finishes", async () => {
	await fixture(async ({ root, folder, calls, container }) => {
		process.env.SERVER = "stubborn";
		const set = isolates({ root, channel: "c", project: folder, container, log });
		expect((await set.env(folder, 1).exists(folder, BACKGROUND_CONTEXT)).ok).toBe(true);
		const started = performance.now();
		await set.idle(1);
		expect(performance.now() - started).toBeLessThan(10_000);
		expect((await calls()).at(-1)).toBe("stop");
	});
});

test("a garbled line from the server ends its link and the next call opens a new one", async () => {
	await fixture(async ({ root, folder, container }) => {
		process.env.SERVER = "garbled";
		const set = isolates({ root, channel: "c", project: folder, container, log });
		const env = set.env(folder, 1);
		expect((await env.exists(folder, BACKGROUND_CONTEXT)).ok).toBe(false);
		process.env.SERVER = "";
		expect((await env.exists(folder, BACKGROUND_CONTEXT)).ok).toBe(true);
		await set.close();
	});
});

test("an image made in the isolate is read through the chat's env", async () => {
	await fixture(async ({ root, folder, container }) => {
		const set = isolates({ root, channel: "c", project: folder, container, log });
		const env = set.env(folder, 1);
		const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAwS2OUAAAAABJRU5ErkJggg==", "base64");
		const path = join(folder, "dot.png");
		expect((await env.writeFile(path, png, BACKGROUND_CONTEXT)).ok).toBe(true);
		const read = await images(path, BACKGROUND_CONTEXT, env);
		expect(read.image.mimeType).toBe("image/png");
		await set.close();
	});
});

test("the image tool reads a symlink through a local env", async () => {
	const cwd = await mkdtemp(join(tmpdir(), "image-"));
	try {
		const png = "iVBORw0KGgoAAAANSUhEUgAAAAQAAAAECAIAAAAmkwkpAAAAEElEQVR4nGNQTVgARwzEcQDUsxJRYxW2kwAAAABJRU5ErkJggg==";
		await writeFile(join(cwd, "original.png"), Buffer.from(png, "base64"));
		await symlink("original.png", join(cwd, "link.png"));
		const env = new NodeExecutionEnv({ cwd });
		expect(await images("link.png", BACKGROUND_CONTEXT, env)).toEqual({
			text: "Read png image, 4x4.",
			image: { mimeType: "image/png", data: png },
		});
	} finally {
		await rm(cwd, { force: true, recursive: true });
	}
});

test("a VM made by an earlier build boots with this build's server", async () => {
	await fixture(async ({ root, folder, calls, container }) => {
		const earlier = isolates({ root, channel: "c", project: folder, container, log });
		expect((await earlier.env(folder, 1).exists(folder, BACKGROUND_CONTEXT)).ok).toBe(true);
		await earlier.idle(1);
		await rm(join(root, "server"), { recursive: true });
		const later = isolates({ root, channel: "c", project: folder, container, log });
		expect((await later.env(folder, 1).exists(folder, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect((await calls()).filter((call) => call === "run")).toHaveLength(1);
		await later.close();
	});
});

test.each([
	["forged", "invalid neuve request"],
	["stdin", "invalid neuve request"],
	["argv", "invalid neuve request"],
	["oversized", "invalid neuve request"],
	["flood", "a reply line too long to be one"],
	["workspace", "a reply line too long to be one"],
	["disguised", "a reply line too long to be one"],
	["double", "a second neuve request before the first reply"],
	["unsolicited", "invalid neuve delivery report"],
] as const)("%s cuts the link for the reported reason and the next call reconnects", async (server, reason) => {
	await fixture(async ({ root, folder, container }) => {
		process.env.SERVER = server;
		const cuts: unknown[] = [];
		const set = isolates({
			root, channel: "c", project: folder, container,
			log: (_level, event, fields) => { if (event === "isolate.cut") cuts.push(fields); },
		});
		try {
			const env = set.env(folder, 1);
			expect((await env.exists(folder, BACKGROUND_CONTEXT)).ok).toBe(false);
			expect(cuts).toMatchObject([{ reason }]);
			process.env.SERVER = "";
			expect((await env.exists(folder, BACKGROUND_CONTEXT)).ok).toBe(true);
		} finally {
			await set.close();
		}
	});
});

test("a VM whose server died still stops when its turn ends", async () => {
	await fixture(async ({ root, folder, calls, container }) => {
		const set = isolates({ root, channel: "c", project: folder, container, log });
		const env = set.env(folder, 1);
		await env.exec("kill $PPID", {}, BACKGROUND_CONTEXT);
		await set.idle(1);
		expect((await calls()).at(-1)).toBe("stop");
		expect((await readFile(join(root, "..", "vm"), "utf8")).trim()).toBe("stopped");
	});
});

test("a reply that names its call but carries no result fails that call, and the turn's end stops the isolate", async () => {
	await fixture(async ({ root, folder, calls, container }) => {
		process.env.SERVER = "resultless";
		const set = isolates({ root, channel: "c", project: folder, container, log });
		expect((await set.env(folder, 1).exists(folder, BACKGROUND_CONTEXT)).ok).toBe(false);
		await set.idle(1);
		expect((await calls()).at(-1)).toBe("stop");
	});
});

test("a line that names no call cuts the isolate off, so a call with no stop still ends", async () => {
	await fixture(async ({ root, folder, container }) => {
		process.env.SERVER = "callless";
		const cuts: unknown[] = [];
		const set = isolates({ root, channel: "c", project: folder, container, log: (_level, event, fields) => { if (event === "isolate.cut") cuts.push(fields); } });
		const started = performance.now();
		expect((await set.env(folder, 1).exists(folder, BACKGROUND_CONTEXT)).ok).toBe(false);
		expect(performance.now() - started).toBeLessThan(5_000);
		expect(cuts).toMatchObject([{ reason: "a line that names no call" }]);
		await set.close();
	});
});

test("a reply whose bytes can't be decoded fails that call, and the turn's end stops the isolate", async () => {
	await fixture(async ({ root, folder, calls, container }) => {
		process.env.SERVER = "badbytes";
		const set = isolates({ root, channel: "c", project: folder, container, log });
		expect((await set.env(folder, 1).readBinaryFile(join(folder, "x"), BACKGROUND_CONTEXT)).ok).toBe(false);
		await set.idle(1);
		expect((await calls()).at(-1)).toBe("stop");
	});
});

test("a stopped call ends even when the server answers pings but never the cancel", async () => {
	await fixture(async ({ root, folder, calls, container }) => {
		process.env.SERVER = "deaf";
		const set = isolates({ root, channel: "c", project: folder, container, ping: 50, log });
		const stop = new AbortController();
		const running = set.env(folder, 1).exec("sleep 30", {}, withAbortSignal(stop.signal, BACKGROUND_CONTEXT));
		await Bun.sleep(300);
		const started = performance.now();
		stop.abort();
		expect((await running).ok).toBe(false);
		expect(performance.now() - started).toBeLessThan(5_000);
		await set.idle(1);
		expect((await calls()).at(-1)).toBe("stop");
	});
});

test("a call stopped while its isolate is starting ends, and the start is cut off", async () => {
	await fixture(async ({ root, folder, calls, container }) => {
		const set = isolates({ root, channel: "c", project: folder, container, log });
		const env = set.env(folder, 1);
		expect((await env.exists(folder, BACKGROUND_CONTEXT)).ok).toBe(true);
		await set.idle(1);
		process.env.HANG = "start";
		const stop = new AbortController();
		const waiting = env.exists(folder, withAbortSignal(stop.signal, BACKGROUND_CONTEXT));
		await Bun.sleep(300);
		const started = performance.now();
		stop.abort();
		expect((await waiting).ok).toBe(false);
		expect(performance.now() - started).toBeLessThan(5_000);
		process.env.HANG = "";
		expect((await env.exists(folder, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect((await calls()).filter((call) => call === "start")).toHaveLength(2);
		await set.close();
	});
});

test("a call stopped while the shared image builds ends without waiting for the build", async () => {
	await fixture(async ({ root, folder, container }) => {
		process.env.HANG = "build";
		const set = isolates({ root, channel: "c", project: folder, container, log });
		const stop = new AbortController();
		const waiting = set.env(folder, 1).exists(folder, withAbortSignal(stop.signal, BACKGROUND_CONTEXT));
		await Bun.sleep(300);
		const started = performance.now();
		stop.abort();
		expect((await waiting).ok).toBe(false);
		expect(performance.now() - started).toBeLessThan(5_000);
	});
});

test("a cold guest gets time to load, but the same pause after its first pong cuts it off", async () => {
	for (const server of ["cold", "paused"]) {
		await fixture(async ({ root, folder, container }) => {
			process.env.SERVER = server;
			const set = isolates({ root, channel: "c", project: folder, container, ping: 100, log });
			try {
				expect((await set.env(folder, 1).exists(folder, BACKGROUND_CONTEXT)).ok).toBe(server === "cold");
			} finally { await set.close(); }
		});
	}
});

test("a server that stops answering is cut off, so its call fails and the turn's end stops the isolate", async () => {
	await fixture(async ({ root, folder, calls, container }) => {
		process.env.SERVER = "frozen";
		const set = isolates({ root, channel: "c", project: folder, container, ping: 50, log });
		expect((await set.env(folder, 1).exists(folder, BACKGROUND_CONTEXT)).ok).toBe(false);
		await set.idle(1);
		expect((await calls()).at(-1)).toBe("stop");
	});
});

test("a clone leaves an agent's folder at the scratch's old fixed name as it was, and leaves no scratch behind", async () => {
	const base = await realpath(await mkdtemp(join(tmpdir(), "isolate-clone-")));
	try {
		const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", GIT_AUTHOR_NAME: "a", GIT_AUTHOR_EMAIL: "a@a.invalid", GIT_COMMITTER_NAME: "a", GIT_COMMITTER_EMAIL: "a@a.invalid" };
		const git = (...args: string[]) => Bun.spawnSync(["git", ...args], { env, stdout: "pipe", stderr: "pipe" }).stdout.toString().trim();
		const project = join(base, "project");
		const mirror = join(base, "mirror.git");
		git("init", "-q", "-b", "main", project);
		git("-C", project, "commit", "-q", "--allow-empty", "-m", "first");
		git("clone", "-q", "--bare", project, mirror);
		const commit = git("-C", project, "rev-parse", "HEAD");
		// The folder's parent need not exist yet: the clone makes it.
		const folder = join(base, "work", "folder");
		const agents = join(base, "other", "folder.neuve-clone");
		await mkdir(agents, { recursive: true });
		await writeFile(join(agents, "notes"), "the agent's own\n");

		const cloned = Bun.spawnSync(["sh", "-c", cloneScript(mirror), "sh", folder, commit, "main", "Agent", "agent@example.invalid"], { env, stdout: "pipe", stderr: "pipe" });
		expect(cloned.stderr.toString()).toBe("");
		expect(cloned.exitCode).toBe(0);
		expect(git("-C", folder, "rev-parse", "HEAD")).toBe(commit);
		expect(git("-C", folder, "symbolic-ref", "--short", "HEAD")).toBe("main");
		// A normal push writes only the outbox. The clone continues to fetch from the mirror.
		git("-C", folder, "commit", "-q", "--allow-empty", "-m", "lane work");
		const pushed = Bun.spawnSync(["git", "-C", folder, "push"], { env, stdout: "pipe", stderr: "pipe" });
		expect(pushed.exitCode).toBe(0);
		const outbox = join(folder, ".git", "neuve-outbox");
		const head = git("-C", folder, "rev-parse", "HEAD");
		expect(git("-C", outbox, "rev-parse", "refs/heads/main")).toBe(head);
		expect(git("-C", folder, "remote", "get-url", "origin")).toBe(mirror);
		expect(git("-C", mirror, "rev-parse", "refs/heads/main")).toBe(commit);
		const scan = (arrived: string, cwd = folder) => Bun.spawnSync(["sh", "-c", OUTBOX_SCRIPT, "sh", cwd, arrived], { env, stdout: "pipe", stderr: "pipe" });
		expect(scan(commit).stdout.toString()).toBe("");
		// A first push is its own base: nothing was forwarded before it.
		const update = `refs/heads/main ${head} ${head}\n`;
		expect(scan(head).stdout.toString()).toBe(update);
		expect(scan(head).stdout.toString()).toBe(update);
		const olderClone = scan(commit, project);
		expect(olderClone.exitCode).toBe(0);
		expect(olderClone.stdout.toString()).toBe("");
		const deletion = Bun.spawnSync(["git", "-C", folder, "push", "origin", ":refs/heads/main"], { env, stdout: "pipe", stderr: "pipe" });
		expect(deletion.stderr.toString()).toContain("does not accept deletions");
		expect(git("-C", outbox, "rev-parse", "refs/heads/main")).toBe(head);
		expect(await readFile(join(agents, "notes"), "utf8")).toBe("the agent's own\n");
		expect(await readdir(join(base, "work"))).toEqual(["folder"]);

		// And an agent's folder at the old fixed name beside the folder is left as it was.
		const beside = join(base, "beside", "folder");
		await mkdir(`${beside}.neuve-clone`, { recursive: true });
		await writeFile(join(`${beside}.neuve-clone`, "notes"), "the agent's own\n");
		expect(Bun.spawnSync(["sh", "-c", cloneScript(mirror), "sh", beside, commit, "", "", ""], { env }).exitCode).toBe(0);
		expect(git("-C", beside, "rev-parse", "HEAD")).toBe(commit);
		expect(await readFile(join(`${beside}.neuve-clone`, "notes"), "utf8")).toBe("the agent's own\n");
		expect((await readdir(join(base, "beside"))).sort()).toEqual(["folder", "folder.neuve-clone"]);
	} finally {
		await rm(base, { recursive: true, force: true });
	}
});

/** Whether the process `pid` still runs, read once it has had a moment to be reaped. */
async function alive(pid: number): Promise<boolean> {
	await Bun.sleep(200);
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

test("the host's close ends while the shared image build hangs, and kills the build", async () => {
	await fixture(async ({ root, folder, container }) => {
		process.env.HANG = "build";
		const set = isolates({ root, channel: "c", project: folder, container, log });
		const waiting = set.env(folder, 1).exists(folder, BACKGROUND_CONTEXT);
		await Bun.sleep(300);
		const build = Number(await readFile(join(process.env.STATE!, "build.pid"), "utf8"));
		const started = performance.now();
		await set.close();
		expect(performance.now() - started).toBeLessThan(5_000);
		expect((await waiting).ok).toBe(false);
		expect(await alive(build)).toBe(false);
	});
});

test("a stopped call that was the last one waiting on the image build cancels it, so the chat's idle stop completes", async () => {
	await fixture(async ({ root, folder, container }) => {
		process.env.HANG = "build";
		const set = isolates({ root, channel: "c", project: folder, container, log });
		const env = set.env(folder, 1);
		const stop = new AbortController();
		const waiting = env.exists(folder, withAbortSignal(stop.signal, BACKGROUND_CONTEXT));
		await Bun.sleep(300);
		const build = Number(await readFile(join(process.env.STATE!, "build.pid"), "utf8"));
		stop.abort();
		expect((await waiting).ok).toBe(false);
		const started = performance.now();
		await set.idle(1);
		expect(performance.now() - started).toBeLessThan(5_000);
		expect(await alive(build)).toBe(false);
		process.env.HANG = "";
		expect((await env.exists(folder, BACKGROUND_CONTEXT)).ok).toBe(true);
		await set.close();
	});
});

test("a folder's pushes run one at a time, so two shell calls that commit side by side both arrive and neither is told it failed", async () => {
	await fixture(async ({ root, folder, container }) => {
		await rm(join(folder, ".git"), { recursive: true });
		const commit = (args: string) => `git -c user.name=agent -c user.email=agent@isolate.invalid ${args}`;
		Bun.spawnSync(["sh", "-c", `git init -q -b main && ${commit("commit -q --allow-empty -m first")}`], { cwd: folder });
		const pushes: unknown[] = [];
		const record = (_level: string, event: string, fields?: object) => { if (event === "isolate.push") pushes.push(fields); };
		let release!: () => void;
		const gate = new Promise<void>((resolve) => { release = resolve; });
		const arrived: Arrival[] = [];
		const set = isolates({ root, channel: "c", project: folder, container, log: record, door: { async arrived(arrival) { arrived.push(arrival); await gate; } } });
		const env = set.env(folder, 1);
		let output = "";
		const onOutput = (text: string) => { output += text; };

		const calls = [1, 2].map((n) => env.exec(commit(`commit -q --allow-empty -m call-${n}`), { onOutput }, BACKGROUND_CONTEXT));
		while (arrived.length === 0) await Bun.sleep(10);
		await Bun.sleep(500);
		// The first arrival is held, so the other call's push has not started.
		expect(pushes).toHaveLength(1);
		release();
		for (const call of calls) expect((await call).ok).toBe(true);
		const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: folder }).stdout.toString().trim();
		expect(pushes).toHaveLength(2);
		expect(arrived.at(-1)!.after).toBe(head);
		expect(output).not.toContain("did not reach the host");
		await set.close();
	});
});

test("a commit made in a shell call arrives at the chat's ref, and a push the door refuses is said in the call's output", async () => {
	await fixture(async ({ root, folder, container }) => {
		await rm(join(folder, ".git"), { recursive: true });
		const commit = (args: string) => `git -c user.name=agent -c user.email=agent@isolate.invalid ${args}`;
		Bun.spawnSync(["sh", "-c", `git init -q -b main && ${commit("commit -q --allow-empty -m first")}`], { cwd: folder });
		const arrived: Arrival[] = [];
		const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived(arrival) { arrived.push(arrival); } } });
		const env = set.env(folder, 1);
		let output = "";
		const onOutput = (text: string) => { output += text; };

		expect((await env.exec(commit("commit -q --allow-empty -m second"), { onOutput }, BACKGROUND_CONTEXT)).ok).toBe(true);
		const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: folder }).stdout.toString().trim();
		expect(arrived).toMatchObject([{ chat: 1, cwd: folder, before: undefined, after: head }]);
		const mirrored = Bun.spawnSync(["git", "-C", arrived[0]!.mirror, "rev-parse", arrived[0]!.ref]).stdout.toString().trim();
		expect(mirrored).toBe(head);

		// Git's fsck refuses a submodule url that a client would read as an option.
		expect((await env.exec(`${HOSTILE} && git add .gitmodules && ${commit("commit -qm hostile")}`, { onOutput }, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect(arrived.map((arrival) => arrival.after)).toEqual([head, head]);
		expect(output).toContain("Your commits did not reach the host:");
		expect(output).toContain("gitmodulesUrl");
		await set.close();
	});
});

test("shell output gives the full reason when the door refuses a different check", async () => {
	await fixture(async ({ root, folder, container }) => {
		await project(root, folder);
		const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived() {} } });
		const env = set.env(folder, 1);
		let output = "";
		const onOutput = (text: string) => { output += text; };
		try {
			await env.exec(`${HOSTILE} && git add .gitmodules && git commit -qm hostile`, { onOutput }, BACKGROUND_CONTEXT);
			expect(output).toContain("gitmodulesUrl");
			output = "";
			await env.exec("printf '[submodule \"x\"]\\n\\tpath = --escape\\n' > .gitmodules && git add .gitmodules && git commit -q --amend --no-edit", { onOutput }, BACKGROUND_CONTEXT);
			expect(output).toContain("Your commits did not reach the host:");
			expect(output).toContain("gitmodulesPath");
		} finally {
			await set.close();
		}
	});
});

test("shell output explains a receive failure, shortens a repeat, and stays quiet when an idle failure recovers", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git, mirror } = await project(root, folder);
		const set = isolates({ root, channel: "c", project: folder, container, log, door: {
			async arrived(arrival) { await bringIn(folder, "c", arrival); },
		} });
		const env = set.env(folder, 1);
		const exec = async (command: string) => {
			let output = "";
			const result = await env.exec(command, { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT);
			expect(result).toMatchObject({ ok: true, value: { exitCode: 0 } });
			return output.trim();
		};
		try {
			expect((await env.exists(folder, BACKGROUND_CONTEXT)).ok).toBe(true);
			const hooks = join(mirror, "door-hooks");
			const failure = "Your commits did not reach the host:\nThe door's checks are missing, so it takes no push.";
			await writeFile(hooks, "");
			expect(await exec("git commit -q --allow-empty -m second")).toBe(failure);
			expect(await exec("true")).toBe("The commit push failed again.");
			await rm(hooks);
			expect(await exec("true")).toBe("");
			expect(git(folder, "rev-parse", set.ref(1, folder))).toBe(git(folder, "rev-parse", "HEAD"));

			await rm(hooks, { recursive: true });
			await writeFile(hooks, "");
			git(folder, "commit", "-q", "--allow-empty", "-m", "third");
			await set.idle(1);
			await rm(hooks);
			expect(await exec("true")).toBe("");
			expect(git(folder, "rev-parse", set.ref(1, folder))).toBe(git(folder, "rev-parse", "HEAD"));
		} finally {
			await set.close();
		}
	});
});

test("an aborted shell call leaves its push notice owed", async () => {
	await fixture(async ({ root, folder, container }) => {
		await project(root, folder);
		let reject = true;
		const reason = "The project rejected the fetch.";
		const set = isolates({ root, channel: "c", project: folder, container, log, door: {
			async arrived() { if (reject) throw new Error(reason); },
		} });
		const env = set.env(folder, 1);
		try {
			expect((await env.exec("true", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
			const owed = set.untold(1, () => false);
			expect(owed).toEqual([{ cwd: folder, id: expect.any(String), text: expect.stringContaining(reason) }]);
			reject = false;
			const stop = new AbortController();
			await env.exec("true", { onOutput: text => { if (text.includes(reason)) stop.abort(); } },
				withAbortSignal(stop.signal, BACKGROUND_CONTEXT));
			expect(stop.signal.aborted).toBe(true);
			expect(set.untold(1, () => false)).toEqual(owed);
			let output = "";
			await env.exec("true", { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT);
			expect(output).toContain(owed[0]!.text);
			expect(set.untold(1)).toEqual([]);
		} finally {
			await set.close();
		}
	});
});

test("an aborted shell output leaves the last delivered failure as the repeat baseline", async () => {
	await fixture(async ({ root, folder, container }) => {
		await project(root, folder);
		const first = "The project rejected the fetch.";
		const interrupted = "The project could not update the chat ref.";
		let reason = first;
		const set = isolates({ root, channel: "c", project: folder, container, log, door: {
			async arrived() { throw new Error(reason); },
		} });
		const env = set.env(folder, 1);
		try {
			let output = "";
			const onOutput = (text: string) => { output += text; };
			expect((await env.exec("true", { onOutput }, BACKGROUND_CONTEXT)).ok).toBe(true);
			expect(output).toContain(first);

			reason = interrupted;
			const stop = new AbortController();
			await env.exec("true", { onOutput: text => { if (text.includes(interrupted)) stop.abort(); } },
				withAbortSignal(stop.signal, BACKGROUND_CONTEXT));
			expect(stop.signal.aborted).toBe(true);

			reason = first;
			output = "";
			expect((await env.exec("true", { onOutput }, BACKGROUND_CONTEXT)).ok).toBe(true);
			expect(output).toContain(interrupted);
			expect(output).not.toContain(first);
			expect(output.trimEnd()).toEndWith("The commit push failed again.");
		} finally {
			await set.close();
		}
	});
});

test.skipIf(process.getuid?.() === 0)("an unreadable draft is reported and retried without copying ignored files", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const drafts = join(folder, "drafts");
		const ignored = join(folder, "ignored");
		await mkdir(drafts);
		await mkdir(ignored);
		await writeFile(join(drafts, "tracked"), "old\n");
		await writeFile(join(ignored, "secret"), "local\n");
		await writeFile(join(folder, ".gitignore"), "ignored/\n");
		git(folder, "add", ".");
		git(folder, "commit", "-qm", "before");
		const warnings: string[] = [];
		const set = isolates({ root, channel: "c", project: folder, container,
			log: (_, event, fields) => { if (event === "isolate.work.unsent") warnings.push(String(fields?.stderr)); },
			door: { async arrived(arrival) { await bringIn(folder, "c", arrival); } },
		});
		const ref = set.work(1, folder);
		const env = set.env(folder, 1);
		const run = async (command: string) => {
			expect(await env.exec(command, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		};
		try {
			await run("chmod 000 ignored");
			expect(git(folder, "show", ref + ":drafts/tracked")).toBe("old");
			expect(warnings).toEqual([]);
			await run("git config core.autocrlf input && printf 'first\\r\\nsecond\\r\\n' > drafts/tracked && chmod 644 drafts");
			expect(warnings).toEqual([expect.stringContaining("drafts/tracked")]);
			expect(git(folder, "for-each-ref", "--format=%(refname)", ref)).toBe("");
			await run("chmod 700 drafts");
			expect(git(folder, "show", ref + ":drafts/tracked")).toBe("first\nsecond");
			expect(warnings).toHaveLength(1);
			warnings.length = 0;
			await run("echo edited > drafts/tracked && echo new > drafts/new && chmod 000 drafts");
			expect(warnings).toEqual([expect.stringContaining("drafts")]);
			expect(git(folder, "for-each-ref", "--format=%(refname)", ref)).toBe("");
			await set.idle(1);
			expect(warnings).toHaveLength(2);
			expect(git(folder, "for-each-ref", "--format=%(refname)", ref)).toBe("");
			await run("chmod 700 drafts");
			expect(git(folder, "show", ref + ":drafts/tracked")).toBe("edited");
			expect(git(folder, "show", ref + ":drafts/new")).toBe("new");
			expect(git(folder, "ls-tree", "-r", "--name-only", ref)).not.toContain("ignored");
			expect(warnings).toHaveLength(2);
		} finally {
			await chmod(drafts, 0o700);
			await chmod(ignored, 0o700);
			await set.close();
		}
	});
});

test("a clone's working tree arrives in the project as one commit on its HEAD after each shell call and when the turn ends, a file edit drops the stale one, and its own index is untouched", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		await writeFile(join(folder, "tracked.txt"), "before\n");
		await writeFile(join(folder, ".gitignore"), "ignored.txt\n");
		git(folder, "add", ".");
		git(folder, "commit", "-qm", "tracked");
		let broken = false;
		const set = isolates({ root, channel: "c", project: folder, container, log, door: {
			async arrived(arrival) {
				if (broken) throw new Error("The project rejected the fetch.");
				await bringIn(folder, "c", arrival);
			},
		} });
		const ref = set.work(1, folder);
		const env = set.env(folder, 1);
		const tree = () => git(folder, "ls-tree", "-r", "--name-only", ref).split("\n");

		expect((await env.exec("echo after > tracked.txt && echo new > loose.txt && echo no > ignored.txt", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		const head = git(folder, "rev-parse", "HEAD");
		expect(git(folder, "rev-parse", `${ref}^`)).toBe(head);
		expect(tree()).toEqual([".gitignore", "loose.txt", "tracked.txt"]);
		expect(git(folder, "show", `${ref}:tracked.txt`)).toBe("after");
		expect(git(folder, "diff", "--cached", "--name-only")).toBe("");

		// A file tool makes no shell call: its edit drops the project's stale copy, so a review
		// can't pass without it, and leaves when the turn ends.
		expect((await env.writeFile(join(folder, "edited.txt"), "edited\n", BACKGROUND_CONTEXT)).ok).toBe(true);
		expect(git(folder, "for-each-ref", "--format=%(refname)", ref)).toBe("");
		await set.idle(1);
		expect(tree()).toContain("edited.txt");

		// A copy into the project that fails part way drops the stale one too.
		git(folder, "config", "protocol.file.allow", "never");
		await env.exec("echo later > tracked.txt", {}, BACKGROUND_CONTEXT).catch(() => undefined);
		expect(git(folder, "for-each-ref", "--format=%(refname)", ref)).toBe("");
		git(folder, "config", "--unset", "protocol.file.allow");
		await set.idle(1);
		expect(git(folder, "for-each-ref", "--format=%(refname)", ref)).not.toBe("");
		const projectHead = git(folder, "rev-parse", set.ref(1, folder));
		broken = true;
		let output = "";
		const onOutput = (text: string) => { output += text; };
		expect((await env.exec("git commit -q --allow-empty -m later", { onOutput }, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect(git(folder, "for-each-ref", "--format=%(refname)", ref)).toBe("");
		expect(git(folder, "rev-parse", set.ref(1, folder))).toBe(projectHead);
		expect(output.trim()).toBe("Your commits reached the door but were not brought into the host's project:\nThe project rejected the fetch.");
		output = "";
		expect((await env.exec("true", { onOutput }, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect(output.trim()).toBe("The commit push failed again.");
		await set.close();
	});
});

test.each(["hosted", "personal"])("a late %s lane can fetch its plan and later landings", async mode => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const lanes = { lanes: join(root, "lanes"), name: "channel" };
		const lane = lanePlace(lanes, "build-reviewer");
		const plan = "refs/heads/channel/build-plan";
		const other = "refs/heads/channel/build-other";
		const advance = (ref: string) => {
			const head = git(folder, "commit-tree", "HEAD^{tree}", "-p", ref, "-m", ref);
			git(folder, "update-ref", ref, head);
			return head;
		};
		git(folder, "branch", lane.branch);
		for (const ref of [plan, other]) git(folder, "update-ref", ref, "HEAD");
		const first = advance(plan);
		const privateHead = advance(other);
		const hosted = mode === "hosted";
		if (hosted) process.env.MIRROR = join(root, "mirrors", isolateName("c", 1) + ".git");
		const standIn = runtimes.isolateRuntime(container);
		const runtime = spyOn(runtimes, "isolateRuntime").mockReturnValue(standIn);
		const set = isolates({
			root, channel: "c", project: folder, lanes, container: hosted ? { root } : container, log,
			planRef: (chat, cwd) => chat === 1 && (!cwd || cwd === lane.path) ? plan : undefined,
			neuve: {
				command: [], admit: async () => undefined, reviews: () => [],
				async lane(chat, cwd) {
					if (chat === 1 && cwd === lane.path) return { branch: lane.branch, base: undefined, refs: { head: "" } };
				},
			},
		});
		const fetch = async () => {
			let output = "";
			const result = await set.env(lane.path, 1).exec("git fetch -q origin channel/build-plan && git rev-parse FETCH_HEAD", {
				onOutput: text => { output += text; },
			}, BACKGROUND_CONTEXT);
			expect(result, output).toMatchObject({ ok: true, value: { exitCode: 0 } });
			return output.trim();
		};
		try {
			await set.landed(plan);
			expect(await fetch()).toBe(first);
			const next = advance(plan);
			await set.landed(plan);
			expect(await fetch()).toBe(next);
			await set.landed(other);
			const heads = git(lane.path, "ls-remote", "--heads", "origin");
			if (hosted) {
				expect(heads.split("\n").map(line => line.split("\t")[1])).toEqual([plan, `refs/heads/${lane.branch}`]);
				await set.idle(1);
				const missed = advance(plan);
				expect(await fetch()).toBe(missed);
			} else expect(heads).toContain(other);
			expect(Bun.spawnSync(["git", "-C", lane.path, "cat-file", "-e", privateHead]).success).toBe(!hosted);
		} finally {
			await set.close();
			runtime.mockRestore();
		}
	});
});

test("a hosted chat can retry a refused lane push without seeing the private remote", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const lanes = { lanes: join(root, "lanes"), name: "channel" };
		const { branch, path } = lanePlace(lanes, "chat-1");
		const remote = join(root, "private-controller-origin");
		git(folder, "remote", "add", "origin", remote);
		git(folder, "branch", branch);
		const previous = config.hosted;
		config.hosted = true;
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: {
			async arrived(arrival) { await bringIn(folder, "c", arrival); },
			outbox: outbox => forwardOutbox({ ...outbox, project: folder, channel: "c", lanes, log, holder: async () => 1, coordinates: () => true }),
		} });
		const shell = async (command: string) => {
			let output = "";
			const result = await set.env(path, 1).exec(command, { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT);
			expect(result, output).toMatchObject({ ok: true, value: { exitCode: 0 } });
			return output;
		};
		try {
			const failure = await shell(`git commit -q --allow-empty -m work && git push -u origin ${branch}`);
			expect(failure).not.toMatch(/private-controller-origin|fatal:/);
			expect(failure).toContain(branch);
			expect(failure).toContain("host operator");
			expect(failure).toContain("git push");
			git(folder, "init", "-q", "--bare", remote);
			expect(await shell(`git push -u origin ${branch}`)).toContain("The host pushed");
			expect(git(remote, "rev-parse", branch)).toBe(git(path, "rev-parse", "HEAD"));
			git(folder, "remote", "set-url", "origin", remote + "-missing");
			const amended = await shell("git commit -q --allow-empty --amend -m revised && git push --force");
			expect(amended).not.toMatch(/private-controller-origin|fatal:/);
			expect(amended).toContain("host operator");
			const unavailable = await shell('git commit -q --allow-empty --amend -m updated && git branch "neuve-recovered-$(git rev-parse HEAD)" HEAD^ && git push --force');
			expect(unavailable).not.toMatch(/private-controller-origin|fatal:/);
			expect(unavailable).toContain(`The host could not read ${branch} on the project's remote.`);
			expect(unavailable).toContain("could not save");
			const revised = "neuve-recovered-" + git(path, "rev-parse", "HEAD");
			git(path, "branch", "-m", revised, "before-revision");
			await shell("git status --short");
			expect(git(path, "rev-parse", "before-revision")).toBe(git(path, "rev-parse", "HEAD^"));
			expect(git(path, "rev-parse", revised)).toBe(git(path, "rev-parse", "HEAD"));
			git(folder, "remote", "set-url", "origin", remote);
			git(remote, "config", "receive.denyNonFastForwards", "true");
			const rejected = await shell("git push --force");
			expect(rejected).toContain(`Git rejected the push to ${branch}.`);
			expect(rejected).toContain("newer work");
			expect(rejected).not.toMatch(/private-controller-origin|remote:|When it is available|could not confirm/);
			expect(git(remote, "rev-parse", branch)).not.toBe(git(path, "rev-parse", "HEAD"));
			const blocked = await shell('git commit -q --amend --allow-empty -m blocked && git branch "neuve-recovered-$(git rev-parse HEAD)" HEAD^ && git push --force');
			const saved = "neuve-recovered-" + git(path, "rev-parse", "HEAD");
			expect(blocked).toContain(`Git rejected the push to ${branch}.`);
			expect(blocked).toContain("could not save");
			expect(blocked).not.toContain("private-controller-origin");
			expect(git(path, "rev-parse", saved)).toBe(git(path, "rev-parse", "HEAD^"));
			git(path, "branch", "-m", saved, "other");
			await shell("git status --short");
			expect(git(path, "rev-parse", saved)).toBe(git(path, "rev-parse", "HEAD"));
			git(remote, "config", "receive.denyNonFastForwards", "false");
			expect(await shell("git push --force")).toContain("The host pushed");
			expect(git(remote, "rev-parse", branch)).toBe(git(path, "rev-parse", "HEAD"));
		} finally {
			if (previous === undefined) delete config.hosted; else config.hosted = previous;
			await set.close();
		}
	});
});

// A fresh isolate must have the last accepted tip to recognize a force push on a previously pushed lane.
test("a coordinator in a fresh isolate forwards an amendment to its previously pushed lane and reports it in the shell output", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const lanes = { lanes: join(root, "lanes"), name: "channel" };
		const { branch, path } = lanePlace(lanes, "chat-1");
		const remote = join(root, "origin.git");
		git(folder, "init", "-q", "--bare", remote);
		git(folder, "remote", "add", "origin", remote);
		git(folder, "branch", branch);
		git(folder, "push", "-q", "origin", branch);
		const original = git(folder, "rev-parse", branch);
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: {
			async arrived(arrival) { await bringIn(folder, "c", arrival); },
			outbox: outbox => forwardOutbox({ ...outbox, project: folder, channel: "c", lanes, log, coordinates: chat => chat === 1, holder: async () => outbox.chat }),
		} });
		try {
			let output = "";
			const result = await set.env(path, 1).exec("git commit -q --amend --allow-empty -m revised && git push --force", {
				onOutput: text => { output += text; },
			}, BACKGROUND_CONTEXT);
			expect(result).toMatchObject({ ok: true, value: { exitCode: 0 } });
			expect(output).toContain(pushedLine(branch));
			const remoteHead = git(remote, "rev-parse", `refs/heads/${branch}`);
			expect(remoteHead).toBe(git(folder, "rev-parse", set.ref(1, path)));
			expect(remoteHead).not.toBe(original);
			expect(git(folder, "rev-parse", branch)).toBe(original);
		} finally {
			await set.close();
		}
	});
});

async function publishedLane({ root, folder, container }: { root: string; folder: string; container: string }) {
	const { git, mirror } = await project(root, folder);
	const { session, chat, reopen } = await pushOutcomeSession(root);
	let history = session;
	const lanes = { lanes: join(root, "lanes"), name: "channel" };
	const { branch, path } = lanePlace(lanes, `chat-${chat}`);
	const ref = "refs/heads/" + branch;
	const remote = join(root, "origin.git");
	git(folder, "init", "-q", "--bare", remote);
	git(folder, "remote", "add", "origin", remote);
	git(folder, "branch", branch);
	git(folder, "push", "-q", "origin", branch);
	const original = git(remote, "rev-parse", ref);
	let coordinator = false;
	let holder = chat;
	const make = () => {
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: {
			async arrived(arrival) { await bringIn(folder, "c", arrival); },
			outbox: outbox => forwardOutbox({ ...outbox, project: folder, channel: "c", lanes, log,
				coordinates: () => coordinator, holder: async () => holder }),
		} });
		set.bindPushOutcomes(history);
		return set;
	};
	let set = make();
	const run = async (command: string) => {
		let output = "";
		const result = await set.env(path, chat).exec(command, { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT);
		expect(result, output).toMatchObject({ ok: true, value: { exitCode: 0 } });
		return output;
	};
	const close = async () => {
		await set.close();
		await history.close(BACKGROUND_CONTEXT);
	};
	return {
		git, folder, path, branch, remote, ref, original, run,
		async blocked(command: string) {
			const result = await set.env(path, chat).exec(command, {}, BACKGROUND_CONTEXT);
			if (result.ok) throw new Error("Expected push recovery to block the command");
			return result.error.message;
		},
		marker: join(mirror, agentName("c", chat, path) + ".refused"),
		async purgeAfterPrune() {
			const unchanged = async () => true;
			await set.idle(chat);
			expect((await set.teardown(chat, { action: "prune", unchanged })).kept).toContain("snapshot");
			expect(existsSync(this.marker)).toBe(true);
			expect(await set.teardown(chat, { action: "purge", unchanged })).toEqual({});
			expect(existsSync(this.marker)).toBe(false);
			await rename(path, path + "-old");
		},
		async owed() {
			await set.waitPushAcknowledgements(chat);
			return pushOutcomeLog(history).owed(chat);
		},
		failWrites() {
			const writes = spyOn(history, "commit").mockRejectedValue(new Error("Channel storage unavailable"));
			return () => writes.mockRestore();
		},
		handoff() { holder = chat + 1; },
		reclaim(replace: boolean) { holder = chat; coordinator = replace; },
		async restart() {
			await close();
			history = await reopen();
			set = make();
		},
		close,
	};
}

async function withPublishedLane(check: (lane: Awaited<ReturnType<typeof publishedLane>>) => Promise<void>) {
	await fixture(async paths => {
		const lane = await publishedLane(paths);
		try { await check(lane); }
		finally { await lane.close(); }
	});
}

test.each([
	["intact", "status"], ["intact", "push"],
	["torn", "status"], ["torn", "two pushes"], ["missing newline", "two pushes"],
	["first torn", "status"], ["first torn", "two pushes"],
])("a rollback with Git config locked cannot authorize a rewrite (%s, %s)", async (record, operation) => {
	await withPublishedLane(async lane => {
		const { git, remote, folder, path, branch, ref, original, run } = lane;
		lane.reclaim(true);
		if (record === "first torn") {
			await run("printf 'in use' > .git/neuve-outbox/config.lock");
		} else {
			await run("git commit -qm accepted --allow-empty && git push -q");
			expect(git(remote, "rev-parse", ref)).not.toBe(original);
		}
		const changed = git(folder, "commit-tree", original + "^{tree}", "-m", "teammate rewrite");
		git(folder, "push", "-q", "--force", "origin", changed + ":" + ref);
		expect(git(folder, "rev-parse", "refs/remotes/origin/" + branch)).toBe(changed);
		const outbox = join(path, ".git", "neuve-outbox");
		const lock = join(outbox, "config.lock");
		if (record === "first torn") expect(git(outbox, "config", "--default", "", "--get", "neuve." + ref + ".forwarded")).toBe("");
		else await writeFile(lock, "in use");
		const first = await run("git commit -qm rejected --allow-empty && git push -q");
		expect(first).toContain("The host could not push");
		expect(git(outbox, "rev-parse", ref)).toBe(changed);
		expect(await readFile(lock, "utf8")).toBe("in use");
		await rm(lock);
		if (record !== "intact") {
			const file = join(outbox, "logs", ref);
			const log = await readFile(file, "utf8");
			const suffix = " " + changed + "\n";
			expect(log).toEndWith("\tneuve rollback" + suffix);
			await writeFile(file, log.slice(0, record === "missing newline" ? -1 : -suffix.length));
		}
		const later = git(folder, "commit-tree", original + "^{tree}", "-p", changed, "-m", "teammate advances");
		git(folder, "push", "-q", "origin", later + ":" + ref);
		const push = "git commit -qm ordinary --allow-empty && git push -q";
		const command = operation === "status" ? "git status --short" : operation === "push" ? push : push + " && " + push;
		const output = await run("git reset -q --hard " + changed + " && " + command);
		expect(git(remote, "rev-parse", ref)).toBe(later);
		if (operation === "status") expect(output).toBe("");
		else expect(output).toContain("The host could not push");
	});
});

test.each(["same worker", "restart", "coordinator change", "holder change", "purge"])("a refused push stays refused when the guest cannot write either ref (%s)", async state => {
	await withPublishedLane(async lane => {
		const { git, remote, path, ref, original, branch, run } = lane;
		const replace = state === "coordinator change";
		await run(`git commit -q ${replace ? "--amend" : ""} --allow-empty -m local`);
		const tip = git(path, "rev-parse", "HEAD");
		const name = "neuve-recovered-" + tip;
		const locks = [
			join(path, ".git", "refs", "heads", name + ".lock"),
			join(path, ".git", "refs", "neuve", "refused", branch + ".lock"),
		];
		for (const lock of locks) {
			await mkdir(dirname(lock), { recursive: true });
			await writeFile(lock, "in use");
		}
		const hook = join(remote, "hooks", "pre-receive");
		if (state === "holder change") lane.handoff();
		else if (!replace) await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		const push = replace ? "git push -q --force" : "git push -q";
		expect(await run(push)).toContain("could not save");
		if (!replace && state !== "holder change") await rm(hook);
		lane.reclaim(replace);
		expect(await lane.owed()).toEqual([]);
		if (state === "purge") {
			await lane.purgeAfterPrune();
			expect(git(remote, "rev-parse", ref)).toBe(original);
			expect(await run(push)).toContain(pushedLine(branch));
			expect(git(remote, "rev-parse", ref)).toBe(tip);
			return;
		}
		if (state === "restart") {
			await lane.restart();
		} else {
			await run("git status --short");
			expect(git(remote, "rev-parse", ref)).toBe(original);
		}
		for (const lock of locks) {
			expect(await readFile(lock, "utf8")).toBe("in use");
			await rm(lock);
		}
		await run("git status --short");
		expect(git(remote, "rev-parse", ref)).toBe(original);
		expect(git(path, "rev-parse", name)).toBe(tip);
		expect(git(join(path, ".git", "neuve-outbox"), "rev-parse", ref)).toBe(original);
		expect(await run(push)).toContain(pushedLine(branch));
		expect(git(remote, "rev-parse", ref)).toBe(tip);
	});
});

test.each(["same worker", "restart", "both unavailable", "both at shutdown"])("a failed channel write cannot reissue a refusal (%s)", async state => {
	await withPublishedLane(async lane => {
		const { git, remote, path, ref, original, branch, run } = lane;
		await run("git commit -q --allow-empty -m local");
		const tip = git(path, "rev-parse", "HEAD");
		const saved = "neuve-recovered-" + tip;
		const blocked = state.startsWith("both");
		if (blocked) git(path, "branch", saved, original);
		lane.handoff();
		const restore = lane.failWrites();
		const result = await run("git push -q");
		if (state === "both at shutdown") await lane.restart();
		restore();
		expect(result).toContain(blocked ? "could not save" : "Another chat holds");
		expect(git(path, "rev-parse", saved)).toBe(blocked ? original : tip);
		if (blocked) git(path, "branch", "-m", saved, "other");
		lane.reclaim(false);
		if (state === "restart") await lane.restart();
		await run("git status --short");
		expect(git(remote, "rev-parse", ref)).toBe(original);
		expect(git(path, "rev-parse", saved)).toBe(tip);
		expect(await run("git push -q")).toContain(pushedLine(branch));
		expect(git(remote, "rev-parse", ref)).toBe(tip);
	});
});

test.each(["free", "occupied"])("a failed mirror write leaves an unchecked update queued (%s recovery branch)", async state => {
	await withPublishedLane(async lane => {
		const { git, remote, path, ref, original, marker, run } = lane;
		await run("git commit -q --allow-empty -m local");
		const tip = git(path, "rev-parse", "HEAD");
		const name = "neuve-recovered-" + tip;
		const blocked = state === "occupied";
		if (blocked) git(path, "branch", name, original);
		await mkdir(marker + ".tmp");
		lane.handoff();
		expect(await run("git push -q")).toContain("did not check or send");
		if (blocked) expect(git(path, "rev-parse", name)).toBe(original);
		expect(git(join(path, ".git", "neuve-outbox"), "rev-parse", ref)).toBe(tip);
		await rm(marker + ".tmp", { recursive: true });
		await lane.restart();
		lane.reclaim(false);
		await run("git status --short");
		expect(git(remote, "rev-parse", ref)).toBe(tip);
		expect(git(join(path, ".git", "neuve-outbox"), "rev-parse", ref)).toBe(tip);
	});
});

test.each(["ordinary", "ordinary after restart", "unreadable log", "rewrite", "rewrite after restart"])("an unwritable decision leaves a push unchecked (%s)", async state => {
	await withPublishedLane(async lane => {
		const { git, remote, path, ref, original, marker, run } = lane;
		const rewrite = state.startsWith("rewrite");
		await run(`git commit -q --allow-empty ${rewrite ? "--amend " : ""}-m queued`);
		const tip = git(path, "rev-parse", "HEAD");
		git(path, "branch", "neuve-recovered-" + tip, original);
		await mkdir(marker + ".tmp");
		await writeFile(join(path, ".git", "neuve-outbox", "config.lock"), "busy");
		if (!rewrite) lane.handoff();
		const result = await run(rewrite ? "git push -q --force" : "git push -q");
		expect(result).toContain("did not check or send");
		expect(result).not.toContain("Push refused");
		expect(git(remote, "rev-parse", ref)).toBe(original);
		await rm(marker + ".tmp", { recursive: true });
		await rm(join(path, ".git", "neuve-outbox", "config.lock"));
		if (state === "unreadable log") {
			const file = join(path, ".git", "neuve-outbox", "logs", ref);
			await rename(file, file + ".saved");
			await mkdir(file);
			const retry = await run("echo command-complete");
			expect(retry).toContain("command-complete");
			expect(retry).toContain("Could not read the push outbox");
			expect(retry).not.toContain("Nothing ran");
			expect(git(remote, "rev-parse", ref)).toBe(original);
			await rm(file, { recursive: true });
			await rename(file + ".saved", file);
		}
		if (state === "rewrite") {
			const retry = await run("echo command-complete");
			expect(retry).toContain("command-complete");
			expect(retry).toContain("push is still queued");
			expect(retry).toContain("neuve-recovered-" + tip);
			expect(retry).not.toContain("Nothing ran");
			expect(git(path, "rev-parse", "neuve-recovered-" + tip)).toBe(original);
			expect(git(remote, "rev-parse", ref)).toBe(original);
		}
		git(path, "branch", "-m", "neuve-recovered-" + tip, "other");
		lane.reclaim(rewrite);
		if (state.endsWith("restart")) await lane.restart();
		await run("git status --short");
		expect(git(remote, "rev-parse", ref)).toBe(rewrite ? original : tip);
		if (rewrite) {
			expect(git(path, "rev-parse", "neuve-recovered-" + tip)).toBe(tip);
			await run("git status --short");
			expect(git(remote, "rev-parse", ref)).toBe(original);
			expect(await run("git push -q --force")).toContain(pushedLine(lane.branch));
			expect(git(remote, "rev-parse", ref)).toBe(tip);
		}
	});
});

test.each(["holder change", "coordinator change"])("a plain push on a refused rewrite cannot replace history after a %s", async state => {
	await withPublishedLane(async lane => {
		const { git, remote, path, ref, original, branch, run } = lane;
		await run("git commit -q --amend --allow-empty -m rewrite");
		const tip = git(path, "rev-parse", "HEAD");
		const name = "neuve-recovered-" + tip;
		git(path, "branch", name, original);
		if (state === "holder change") {
			lane.reclaim(true);
			lane.handoff();
		}
		expect(await run("git push -q --force")).toContain("could not save");
		lane.reclaim(true);
		const result = await run("git commit -q --allow-empty -m child && git push -q");
		const child = git(path, "rev-parse", "HEAD");
		expect(git(remote, "rev-parse", ref)).toBe(original);
		expect(result).toMatch(/force push.*push again/i);
		expect(git(path, "rev-parse", name)).toBe(original);
		expect(git(path, "rev-parse", "neuve-recovered-" + child + "^")).toBe(tip);
		expect(await run("git push -q --force")).toContain(pushedLine(branch));
		expect(git(remote, "rev-parse", ref)).toBe(child);
	});
});

test.each(["saved", "occupied", "rejected"])("the first push notice distinguishes a missing reply from a rejection (%s)", async state => {
	await withPublishedLane(async lane => {
		const { git, folder, remote, branch, path, ref, original, run } = lane;
		await run("git commit -q --allow-empty -m queued");
		const tip = git(path, "rev-parse", "HEAD");
		const saved = "neuve-recovered-" + tip;
		if (state !== "saved") git(path, "branch", saved, original);
		// Let Git record the update but drop the reply before it reaches the host.
		const receive = join(remote, "receive");
		await writeFile(receive, [
			"#!/bin/sh", "set -e", 'printf x >> "$0.calls"',
			'git receive-pack --advertise-refs "$@"',
			'git receive-pack --stateless-rpc "$@"' + (state === "rejected" ? "" : " >/dev/null"),
		].join("\n"), { mode: 0o755 });
		if (state === "rejected") await writeFile(join(remote, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		git(folder, "config", "remote.origin.receivepack", quote(receive));
		const result = await run("git push -q && echo command-complete");
		expect(result).toContain("command-complete");
		expect(git(remote, "rev-parse", ref)).toBe(state === "rejected" ? original : tip);
		expect(git(folder, "rev-parse", "refs/remotes/origin/" + branch)).toBe(original);
		expect(result).toContain(saved);
		if (state === "rejected") {
			expect(result).toContain("Push refused.");
			expect(result).not.toContain("could not confirm");
			return;
		}
		expect(result).toContain(`The host could not confirm the push to ${branch}. Check the remote branch first.`);
		expect(result).not.toContain("Push refused");
		if (state === "occupied") {
			expect(result).toContain("could not save");
			expect(git(path, "rev-parse", saved)).toBe(original);
			expect(await readFile(lane.marker, "utf8")).toBe(ref + " " + tip);
			git(path, "branch", "-m", saved, "other");
			expect(await run("git status --short")).toMatch(/if the commit is missing/i);
		} else expect(result).toMatch(/if the commit is missing/i);
		expect(git(path, "rev-parse", saved)).toBe(tip);
		await run("git status --short");
		expect(await readFile(receive + ".calls", "utf8")).toBe("x");
	});
});

test.each(["replacement", "incomplete", "locked"])("a restart after handoff names the chat allowed to retry (%s)", async state => {
	await withPublishedLane(async lane => {
		const { git, remote, path, ref, original, run } = lane;
		lane.reclaim(true);
		await run("true");
		git(path, "commit", "-q", "--amend", "--allow-empty", "-m", "queued");
		git(path, "push", "-q", "--force");
		const outbox = join(path, ".git", "neuve-outbox");
		if (state !== "replacement") await writeFile(join(outbox, "logs", ref), git(path, "rev-parse", "HEAD").slice(0, 8));
		if (state === "locked") await writeFile(join(outbox, ref + ".lock"), "");
		lane.handoff();
		await lane.restart();
		const notice = await run("git status --short");
		if (state === "replacement") {
			expect(notice).toContain("pending when this lane resumed");
			expect(notice).toMatch(/only the approved plan's coordinator can force-push again while holding this lane/i);
		} else {
			expect(notice).toContain(state === "locked" ? "Wait for Git" : "incomplete record");
			expect(notice).toMatch(/only the chat holding the lane can push again/i);
		}
		expect(git(remote, "rev-parse", ref)).toBe(original);
	});
});

test.each(["live", "handoff", "restart", "restart after handoff"])("a missing push reply stays unconfirmed when the recovery branch is taken (%s)", async state => {
	await withPublishedLane(async lane => {
		const { git, folder, remote, branch, path, ref, original, run } = lane;
		await run("git commit -q --allow-empty -m queued");
		const tip = git(path, "rev-parse", "HEAD");
		const saved = "neuve-recovered-" + tip;
		git(path, "branch", saved, original);
		git(path, "push", "-q");
		await writeFile(lane.marker, ref + " " + tip);
		// The receiver accepted the push before the host could update its tracking branch.
		git(path, "push", "-q", remote, "HEAD:" + ref);
		expect(git(folder, "rev-parse", "refs/remotes/origin/" + branch)).toBe(original);
		expect(git(remote, "rev-parse", ref)).toBe(tip);
		const restart = state.startsWith("restart");
		if (state.includes("handoff")) lane.handoff();
		if (restart) await lane.restart();
		const command = "echo checked > checked";
		const result = restart ? await lane.blocked(command) : await run(command);
		expect(existsSync(join(path, "checked"))).toBe(!restart);
		expect(result).toContain(`The host could not confirm the push to ${branch}. Check the remote branch first.`);
		expect(result).not.toContain("Push refused");
		expect(result).toContain(restart ? "Nothing ran." : "could not save");
		if (state === "handoff") expect(result).toContain("Another chat holds");
		expect(result).toContain(saved);
		expect(git(path, "rev-parse", saved)).toBe(original);
		expect(await readFile(lane.marker, "utf8")).toBe(ref + " " + tip);
		git(path, "branch", "-m", saved, "other");
		const receipt = await run("git status --short");
		expect(receipt).toMatch(/if the commit is missing/i);
		expect(receipt).toContain("only the chat holding the lane can push again");
		expect(git(path, "rev-parse", saved)).toBe(tip);
		expect(git(remote, "rev-parse", ref)).toBe(tip);
		expect(git(folder, "rev-parse", "refs/remotes/origin/" + branch)).toBe(original);
	});
});

test.each(["free", "locked"])("a restart recovers a refused tip after the host learned a teammate's commit (%s)", async state => {
	await withPublishedLane(async lane => {
		const { git, folder, remote, path, ref, branch, run } = lane;
		await run("git commit -q --allow-empty -m local");
		const tip = git(path, "rev-parse", "HEAD");
		const saved = "neuve-recovered-" + tip;
		git(path, "branch", saved, "HEAD^");
		const teammate = git(folder, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "teammate");
		git(folder, "push", "-q", remote, `${teammate}:${ref}`);
		expect(await run("git push -q")).toContain("could not save");
		await lane.restart();
		git(folder, "fetch", "-q", "origin");
		expect(git(folder, "rev-parse", "refs/remotes/origin/" + branch)).toBe(teammate);
		expect(() => git(path, "cat-file", "-e", teammate)).toThrow();
		git(path, "branch", "-m", saved, "other");
		const outbox = join(path, ".git", "neuve-outbox");
		const lock = join(outbox, ref + ".lock");
		if (state === "locked") await writeFile(lock, "in use");

		await run("git status --short");
		expect(git(path, "rev-parse", saved)).toBe(tip);
		if (state === "locked") {
			expect(await readFile(lock, "utf8")).toBe("in use");
			expect(git(outbox, "rev-parse", ref)).toBe(tip);
			await rm(lock);
			await run("git status --short");
		}
		expect(git(outbox, "rev-parse", ref)).toBe(teammate);
		expect(git(remote, "rev-parse", ref)).toBe(teammate);
		expect(await run(`git merge --no-edit -q ${teammate} && git push -q`)).toContain(pushedLine(branch));
		expect(git(remote, "rev-parse", ref + "^1")).toBe(tip);
		expect(git(remote, "rev-parse", ref + "^2")).toBe(teammate);
	});
});

async function pushOutcomeSession(root: string) {
	const reopen = async () => createSession(await openNodeSqliteStorage(join(root, "channel.sqlite")));
	const session = await reopen();
	const { id: chat } = await session.commit(tx => tx.createConversation({ ownership: { kind: "ownerless" } }), BACKGROUND_CONTEXT);
	return { session, chat, reopen };
}

test.each([
	"rejected", "unread", "before lease", "plain during", "plain after", "explicit retry", "unpublished", "first publication", "fast-forward", "accepted",
	"missing reflog", "torn reflog", "absent reflog", "unreadable reflog", "orphan reflog", "preserved reflog", "conflict reflog", "locked reflog", "locked update reflog", "locked writer reflog", "locked publication reflog", "locked force reflog",
])("a worker restart checks pending pushes before the first command (%s)", async scenario => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const { session, chat, reopen } = await pushOutcomeSession(root);
		const lanes = { lanes: join(root, "lanes"), name: "channel" };
		const { branch, path } = lanePlace(lanes, `chat-${chat}`);
		const remote = join(root, "origin.git");
		git(folder, "init", "-q", "--bare", remote);
		git(folder, "remote", "add", "origin", remote);
		git(folder, "branch", branch);
		const publication = scenario === "locked publication reflog";
		const complete = scenario === "locked force reflog";
		const unpublished = scenario === "first publication" || scenario === "unpublished" || publication;
		if (!unpublished) git(folder, "push", "-q", "origin", branch);
		const hook = join(remote, "hooks", "pre-receive");
		const marker = join(root, "closing");
		const during = scenario === "plain during";
		const refusedPush = scenario === "rejected" || scenario === "plain after" || scenario === "torn reflog";
		let racing: string | undefined;
		if (during) {
			racing = git(folder, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "teammate");
			git(folder, "push", "-q", remote, `${racing}:refs/elsewhere/racing`);
			const receive = join(root, "receive-pack");
			await writeFile(receive, [
				"#!/bin/sh", `git --git-dir=${quote(remote)} update-ref refs/heads/${branch} ${racing}`,
				`touch ${quote(marker)}`, 'exec git receive-pack "$@"',
			].join("\n"), { mode: 0o755 });
			git(folder, "config", "remote.origin.receivepack", quote(receive));
		}
		if (refusedPush) await writeFile(hook, `#!/bin/sh\ntouch ${quote(marker)}\nexit 1\n`, { mode: 0o755 });
		if (scenario === "before lease") await writeFile(marker, "");
		const make = (history: typeof session) => {
			const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: {
				async arrived(arrival) { await bringIn(folder, "c", arrival); },
				outbox: outbox => forwardOutbox({ ...outbox, project: folder, channel: "c", lanes, log,
					closing: () => existsSync(marker), coordinates: () => true, holder: async () => chat }),
			} });
			set.bindPushOutcomes(history);
			return set;
		};
		const set = make(session);
		const ordinary = scenario === "fast-forward" || publication;
		const accepted = scenario === "accepted";
		const retry = scenario === "explicit retry" || scenario === "first publication";
		try {
			const env = set.env(path, chat);
			if (refusedPush || during || scenario === "before lease" || accepted) {
				expect((await env.exec("git commit -q --amend --allow-empty -m revised && git push --force", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
				expect(existsSync(marker)).toBe(!accepted);
			} else {
				expect((await env.exec("true", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
				// Stop between a real guest push and the host's first read, even before its commit arrives.
				if (unpublished && !publication) git(path, "push", "-q");
				git(path, "commit", "-q", ...(ordinary ? [] : ["--amend"]), "--allow-empty", "-m", "queued");
				git(path, "push", "-q", ...(ordinary ? [] : ["--force"]));
				expect(git(path, "rev-parse", "HEAD")).not.toBe(git(folder, "rev-parse", set.ref(chat, path)));
			}
			expect(await pushOutcomeLog(session).owed(chat)).toEqual([]);
		} finally {
			await set.close();
			await session.close(BACKGROUND_CONTEXT);
		}
		if (refusedPush) await rm(hook);
		if (during) git(folder, "config", "--unset", "remote.origin.receivepack");
		if (existsSync(marker)) await rm(marker);
		const queued = git(path, "rev-parse", "HEAD");
		if (unpublished) expect(git(remote, "for-each-ref")).toBe("");
		else expect(git(remote, "rev-parse", branch)).toBe(accepted ? queued : racing ?? git(folder, "rev-parse", "HEAD"));
		if (!ordinary && !during) {
			git(folder, "commit", "-q", "--allow-empty", "-m", "teammate");
			git(folder, "push", "-q", "--force", remote, `HEAD:refs/heads/${branch}`);
		}
		const history = await reopen();
		let restarted = make(history);
		try {
			let env = restarted.env(path, chat);
			if (scenario.endsWith("reflog")) {
				const outbox = join(path, ".git", "neuve-outbox");
				const ref = `refs/heads/${branch}`;
				const file = join(outbox, "logs", ref);
				const entries = await readFile(file, "utf8");
				const start = entries.trimEnd().lastIndexOf("\n") + 1;
				const locked = scenario.startsWith("locked");
				const lock = join(outbox, ref + ".lock");
				const writer = scenario === "locked writer reflog";
				const entry = (next: string) => entries.slice(start).replace(/^[a-f0-9]+ [a-f0-9]+/, queued + " " + next);
				const integrate = () => {
					git(path, "fetch", "-q", "--no-tags", remote, ref);
					git(path, "merge", "--allow-unrelated-histories", "--no-edit", "-q", "FETCH_HEAD");
				};
				if (complete) {
					await writeFile(lock, "");
				} else if (scenario === "locked update reflog" || writer || publication) {
					if (writer) integrate();
					else git(path, "commit", "-q", "--allow-empty", "-m", "unapplied");
					git(outbox, "fetch", "-q", "--no-tags", path, "HEAD");
					const next = git(path, "rev-parse", "HEAD");
					await writeFile(file, entries + (writer || publication ? queued[0] : entry(next)));
					await writeFile(lock, next + "\n");
				} else if (scenario === "absent reflog" || scenario === "unreadable reflog") {
					await rm(file);
					if (scenario === "unreadable reflog") await mkdir(file);
				} else {
					await writeFile(file, entries.slice(0, scenario === "missing reflog" ? start : start + queued.length + 8));
				}
				if (scenario === "missing reflog") {
					git(folder, "fetch", "-q", "--no-tags", "--no-write-fetch-head", path, `+HEAD:refs/remotes/origin/${branch}`);
				}
				const orphan = ["orphan reflog", "preserved reflog", "conflict reflog"].includes(scenario);
				const recovered = "neuve-recovered-" + queued;
				if (orphan) git(path, "commit", "-q", "--amend", "--allow-empty", "-m", "different work");
				if (scenario === "preserved reflog") git(path, "branch", recovered, queued);
				if (scenario === "conflict reflog") git(path, "branch", recovered);
				if (scenario === "locked reflog") await writeFile(lock, "");
				const head = git(path, "rev-parse", "HEAD");
				const remoteTip = () => git(remote, "for-each-ref", "--format=%(objectname)", ref);
				const teammate = remoteTip();
				// The rollback target may have arrived while the guest was down, with no entry in its log.
				if (scenario === "torn reflog") git(folder, "fetch", "-q", "--no-tags", "--no-write-fetch-head", remote, `+${ref}:refs/remotes/origin/${branch}`);
				await writeFile(join(path, "draft"), "unsent");
				const result = await env.exec("cat draft > read-back", {}, BACKGROUND_CONTEXT);
				expect(remoteTip()).toBe(teammate);
				expect(git(path, "rev-parse", "HEAD")).toBe(head);
				expect(await readFile(join(path, "draft"), "utf8")).toBe("unsent");
				if (scenario === "conflict reflog" || scenario === "unreadable reflog") {
					expect(result.ok).toBe(false);
					expect(existsSync(join(path, "read-back"))).toBe(false);
					if (scenario === "unreadable reflog") expect(!result.ok && result.error.message).toContain("Nothing ran. Could not read the push outbox");
					expect(git(outbox, "rev-parse", ref)).toBe(queued);
					if (orphan) {
						expect(git(path, "rev-parse", recovered)).toBe(head);
						expect(!result.ok && result.error.message).toContain(recovered);
						expect(await pushOutcomeLog(history).owed(chat)).toEqual([]);
					}
					return;
				}
				expect(result).toMatchObject({ ok: true, value: { exitCode: 0 } });
				expect(await readFile(join(path, "read-back"), "utf8")).toBe("unsent");
				expect(await pushOutcomeLog(history).owed(chat)).toHaveLength(1);
				let output = "";
				await env.exec("true", { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT);
				expect(output).toContain(scenario === "torn reflog" ? `The host could not confirm the push to ${branch}.` : "Push refused.");
				expect(output).toContain("push again");
				expect(await pushOutcomeLog(history).owed(chat)).toEqual([]);
				if (scenario === "torn reflog") {
					expect(git(path, "rev-parse", recovered)).toBe(queued);
					expect(git(outbox, "rev-parse", ref)).toBe(teammate);
					await restarted.close();
					restarted = make(history);
					env = restarted.env(path, chat);
					expect((await env.exec("true", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
					expect(await pushOutcomeLog(history).owed(chat)).toEqual([]);
					expect(git(outbox, "rev-parse", ref)).toBe(teammate);
				}
				if (locked) {
					expect(output).toContain(".git/neuve-outbox/" + ref + ".lock");
					expect(output).toContain("stale");
					expect(await readFile(lock, "utf8")).toBe(scenario === "locked reflog" || complete ? "" : head + "\n");
					expect(git(outbox, "rev-parse", ref)).toBe(queued);
					expect(remoteTip()).toBe(teammate);
					if (complete) {
						await restarted.close();
						restarted = make(history);
						env = restarted.env(path, chat);
						output = "";
						const again = await env.exec("cat draft", { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT);
						expect(again).toMatchObject({ ok: true, value: { exitCode: 0 } });
						expect(output).toContain("unsent");
						expect(output).toContain(".git/neuve-outbox/" + ref + ".lock");
						expect(await readFile(lock, "utf8")).toBe("");
						expect(remoteTip()).toBe(teammate);
					}
					if (writer) {
						// A live writer finishes an update that even a plain push could publish.
						await writeFile(file, entry(head).slice(1), { flag: "a" });
						await rename(lock, join(outbox, ref));
						expect((await env.exec("true", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
						expect(git(remote, "rev-parse", ref)).toBe(teammate);
						git(path, "commit", "-q", "--allow-empty", "-m", "approved child");
					} else {
						await rm(lock);
						if (scenario === "locked update reflog") {
							await restarted.close();
							restarted = make(history);
							env = restarted.env(path, chat);
							const plain = await env.exec("git commit -q --allow-empty -m child && git push", {}, BACKGROUND_CONTEXT);
							expect(plain).toMatchObject({ ok: true, value: { exitCode: 0 } });
							expect(git(remote, "rev-parse", ref)).toBe(teammate);
						}
						if (publication) {
							await writeFile(hook, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
							output = "";
							const refused = await env.exec("git push", { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT);
							expect(refused).toMatchObject({ ok: true, value: { exitCode: 0 } });
							expect(output).toContain("The host could not push");
							expect(remoteTip()).toBe("");
							expect(existsSync(file)).toBe(false);
							await rm(hook);
						} else integrate();
					}
					output = "";
					const retry = await env.exec("git push", { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT);
					expect(retry).toMatchObject({ ok: true, value: { exitCode: 0 } });
					const sent = git(path, "rev-parse", "HEAD");
					if (publication) expect(sent).toBe(head);
					expect(remoteTip()).toBe(sent);
					expect(output).toContain(pushedLine(branch));
					expect(await readFile(join(path, "draft"), "utf8")).toBe("unsent");
					const next = Bun.spawnSync(["sh", "-c", OUTBOX_SCRIPT, "sh", path, sent], { stdout: "pipe" });
					expect(next.exitCode).toBe(0);
					expect(next.stdout.toString()).toBe("");
					return;
				}
				if (orphan) {
					expect(output).toContain(recovered);
					expect(git(path, "rev-parse", recovered)).toBe(queued);
					expect((await restarted.teardown(chat)).kept).toContain("another branch");
					expect(git(path, "rev-parse", recovered)).toBe(queued);
					return;
				}
				const plain = await env.exec("git commit -q --allow-empty -m child && git push", {}, BACKGROUND_CONTEXT);
				expect(plain).toMatchObject({ ok: true, value: { exitCode: scenario === "torn reflog" ? 1 : 0 } });
				expect(git(remote, "rev-parse", ref)).toBe(teammate);
				if (scenario === "missing reflog") {
					// The host rolled back to the queued tip. Two different children of it are both plain pushes.
					const sibling = await env.exec("git commit -q --amend --allow-empty -m sibling && git push", {}, BACKGROUND_CONTEXT);
					expect(sibling).toMatchObject({ ok: true, value: { exitCode: 0 } });
					expect(git(remote, "rev-parse", ref)).toBe(teammate);
					git(path, "update-ref", "HEAD", queued, git(path, "rev-parse", "HEAD"));
				}
				const correction = await env.exec("git commit -q --amend --allow-empty -m corrected && git push --force", {}, BACKGROUND_CONTEXT);
				expect(correction).toMatchObject({ ok: true, value: { exitCode: 0 } });
				expect(git(remote, "rev-parse", ref)).toBe(git(path, "rev-parse", "HEAD"));
				return;
			}
			const command = scenario.startsWith("plain") ? "git commit -q --allow-empty -m child && git push" : retry ? "git push --force" : "true";
			expect((await env.exec(command, {}, BACKGROUND_CONTEXT)).ok).toBe(true);
			const expected = ordinary || retry ? queued : racing ?? git(folder, "rev-parse", "HEAD");
			expect(git(remote, "rev-parse", branch)).toBe(expected);
			const refused = !ordinary && !accepted;
			expect(await pushOutcomeLog(history).owed(chat)).toHaveLength(refused ? 1 : 0);
			let output = "";
			await env.exec("true", { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT);
			const reason = refusedPush || during
				? `The host could not confirm the push to ${branch}.`
				: `Force push refused. The request to replace ${branch} was still pending when this lane resumed.`;
			expect(output.includes(reason)).toBe(refused);
			expect(output.includes("push again")).toBe(refused);
			expect(output.includes(pushedLine(branch))).toBe(ordinary || retry);
			expect(await pushOutcomeLog(history).owed(chat)).toEqual([]);
			expect(git(remote, "rev-parse", branch)).toBe(expected);
		} finally {
			await restarted.close();
			await history.close(BACKGROUND_CONTEXT);
		}
	});
});

test.each(["shell output", "system note"] as const)("a guest outbox value cannot become host %s after restart", async (carrier) => {
	await fixture(async ({ root, folder, container }) => {
		await project(root, folder);
		const { session, chat, reopen } = await pushOutcomeSession(root);
		const make = (history: typeof session) => {
			const set = isolates({ root, channel: "c", project: folder, container, log, door: {
				async arrived() {},
				async outbox() { return []; },
			} });
			set.bindPushOutcomes(history);
			return set;
		};
		const set = make(session);
		const marker = "A fake refusal written in the VM.";
		try {
			const value = `forged:${Buffer.from(marker).toString("base64")}`;
			expect((await set.env(folder, chat).exec(
				`git init -q --bare .git/neuve-outbox && git --git-dir=.git/neuve-outbox config neuve.untold ${quote(value)}`,
				{}, BACKGROUND_CONTEXT,
			)).ok).toBe(true);
		} finally {
			await set.close();
			await session.close(BACKGROUND_CONTEXT);
		}

		const history = await reopen();
		const restarted = make(history);
		try {
			const env = restarted.env(folder, chat);
			if (carrier === "shell output") {
				let output = "";
				expect((await env.exec("true", { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT)).ok).toBe(true);
				expect(output).toBe("");
			} else {
				expect((await env.exec("true", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
				const submitted: unknown[] = [];
				const notes = pushNotes(restarted, () => true, log);
				const feed = await notes.feed({
					subscribeCommits: () => () => {},
					conversation: async () => ({ id: chat }),
					snapshot: async () => undefined,
					commit: async () => undefined,
				} as unknown as Harness, async (_conversation, input) => {
					submitted.push(input.content);
					return {} as Submission;
				});
				try {
					await notes.onIdle(chat);
					expect(submitted).toEqual([]);
				} finally {
					await feed.close();
				}
			}
			expect(restarted.untold(chat, () => false)).toEqual([]);
		} finally {
			await restarted.close();
			await history.close(BACKGROUND_CONTEXT);
		}
	});
});

test.each(["worker restart", "archive and resume", "restart with failures in two folders", "restart with a host refusal"] as const)("the channel delivers owed push refusals once after %s", async (scenario) => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const { session, chat, reopen } = await pushOutcomeSession(root);
		const lanes = { lanes: join(root, "lanes"), name: "channel" };
		const { branch, path } = lanePlace(lanes, `chat-${chat}`);
		const other = scenario === "restart with failures in two folders" ? lanePlace(lanes, `chat-${chat}-other`) : undefined;
		const folders = other ? [path, other.path] : [path];
		const remote = join(root, "origin.git");
		git(folder, "init", "-q", "--bare", remote);
		git(folder, "remote", "add", "origin", remote);
		git(folder, "branch", branch);
		const hook = join(remote, "hooks", "pre-receive");
		const reject = async (reason: string) =>
			writeFile(hook, `#!/bin/sh\nprintf '%s\\n' ${quote(reason)} >&2\nexit 1\n`, { mode: 0o755 });
		const make = (history: typeof session) => {
			const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: {
				async arrived(arrival) { await bringIn(folder, "c", arrival); },
				outbox: outbox => forwardOutbox({ ...outbox, project: folder, channel: "c", lanes, log, holder: async () => outbox.chat }),
			} });
			set.bindPushOutcomes(history);
			return set;
		};
		const hostRefused = scenario === "restart with a host refusal";
		const push = `git push origin ${quote(`HEAD:refs/heads/${hostRefused ? "experiment" : branch}`)}`;
		const refused = hostRefused ? "Push refused. refs/heads/experiment is not this chat's pushable lane."
			: `The host could not push ${branch} to the project's remote:\nremote: The remote requires a signed commit.`;
		const owed = new Map<string, string>();
		const set = make(session);
		try {
			await reject(`The remote requires a signed commit.\nBearer private-remote-token\n${"preface\n".repeat(300)}Use the "release" key.`);
			const env = set.env(path, chat);
			expect((await env.exec("git commit -q --allow-empty -m unsigned", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
			for (let attempt = 0; attempt < 2; attempt++) {
				let output = "";
				expect((await env.exec(push, { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT)).ok).toBe(true);
				expect(output).toContain(refused);
			}
			expect((await env.exec(push, {}, BACKGROUND_CONTEXT)).ok).toBe(true);
			if (other) {
				git(folder, "branch", other.branch);
				await reject("The remote requires a different signer.");
				expect((await set.env(other.path, chat).exec(`git push origin ${quote(`HEAD:refs/heads/${other.branch}`)}`, {}, BACKGROUND_CONTEXT)).ok).toBe(true);
			}
			const waiting = set.untold(chat, () => false);
			expect(waiting).toHaveLength(folders.length);
			expect(waiting.every(({ text }) => text.length <= 2000)).toBe(true);
			for (const { cwd, text } of waiting) owed.set(cwd, text);
			expect(owed.get(path)).toContain(refused);
			if (!hostRefused) {
				expect(owed.get(path)).toContain('remote: Use the "release" key.');
				expect(owed.get(path)).toContain("Bearer <masked>");
				expect(owed.get(path)).not.toContain("private-remote-token");
			}
			if (other) expect(owed.get(other.path)).toContain("The remote requires a different signer.");
			expect(git(remote, "for-each-ref")).toBe("");
			if (scenario === "archive and resume") {
				expect((await set.teardown(chat)).kept).toBeUndefined();
				expect(await Bun.file(join(root, "..", "vm")).exists()).toBe(false);
				await rm(path, { recursive: true, force: true });
			}
		} finally {
			await set.close();
			await session.close(BACKGROUND_CONTEXT);
		}

		await rm(hook);
		for (const delivered of [false, true]) {
			const history = await reopen();
			const restarted = make(history);
			try {
				for (const cwd of folders) {
					let output = "";
					expect((await restarted.env(cwd, chat).exec("true", { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT)).ok).toBe(true);
					expect(output).toBe(delivered ? "" : owed.get(cwd));
				}
				expect(git(remote, "for-each-ref")).toBe("");
				expect(restarted.untold(chat)).toEqual([]);
				expect(await pushOutcomeLog(history).owed(chat)).toEqual([]);
			} finally {
				await restarted.close();
				await history.close(BACKGROUND_CONTEXT);
			}
		}
	});
});

test.each(["door", "arrival"] as const)("a worker restart retries a %s failure and tells it in full", async (stage) => {
	await fixture(async ({ root, folder, container }) => {
		const { git, mirror } = await project(root, folder);
		const door = stage === "door";
		const reason = "The project rejected the fetch.";
		const make = () => isolates({ root, channel: "c", project: folder, container, log, door: {
			async arrived(arrival) {
				if (!door) throw new Error(reason);
				await bringIn(folder, "c", arrival);
			},
		} });
		const set = make();
		const ref = set.ref(1, folder);
		const message = door ? "gitmodulesUrl" : `Your commits reached the door but were not brought into the host's project:\n${reason}`;
		try {
			const commit = door ? `${HOSTILE} && git add .gitmodules && git commit -qm hostile` : "git commit -q --allow-empty -m work";
			expect((await set.env(folder, 1).exec(commit, {}, BACKGROUND_CONTEXT)).ok).toBe(true);
			expect(set.untold(1, () => false)).toEqual([{ cwd: folder, id: expect.any(String), text: expect.stringContaining(message) }]);
			expect(git(folder, "for-each-ref", "--format=%(objectname)", ref)).toBe("");
			expect(git(mirror, "for-each-ref", "--format=%(objectname)", ref)).toBe(door ? "" : git(folder, "rev-parse", "HEAD"));
		} finally {
			await set.close();
		}

		const restarted = make();
		try {
			let output = "";
			expect((await restarted.env(folder, 1).exec("true", { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT)).ok).toBe(true);
			expect(output).toContain(message);
			expect(output).not.toContain("The commit push failed again.");
		} finally {
			await restarted.close();
		}
	});
});

/** Writes a .gitmodules whose url Git's fsck refuses, so the door refuses any push carrying it. */
const HOSTILE = `printf '[submodule "x"]\\n\\turl = --upload-pack=touch\\n' > .gitmodules`;

/** Makes `folder` a repository with one commit on main, and returns a Git runner and the mirror's path. */
async function project(root: string, folder: string) {
	await rm(join(folder, ".git"), { recursive: true });
	const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
	const git = (cwd: string, ...args: string[]) => {
		const done = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
		if (done.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${done.stderr}`);
		return done.stdout.toString().trim();
	};
	git(folder, "init", "-q", "-b", "main");
	git(folder, "config", "user.name", "Agent");
	git(folder, "config", "user.email", "agent@isolate.invalid");
	git(folder, "commit", "-q", "--allow-empty", "-m", "first");
	const mirror = join(root, "mirrors", `${createHash("sha256").update(folder).digest("hex").slice(0, 16)}.git`);
	process.env.MIRROR = mirror;
	return { git, mirror };
}

test.each(["return", "archive", "delete"] as const)("cleanup keeps the chat's landed commit until teardown (%s)", async next => {
	await fixture(async ({ root, folder, container }) => {
		const { git, mirror } = await project(root, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const options = { root, channel: "c", project: folder, lanes, container, log };
		const set = isolates({ ...options, door: { async arrived(arrival) { await bringIn(folder, "c", arrival); } } });
		const env = set.env(lane.path, 1);
		expect((await env.exec("git commit -q --allow-empty -m landed", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		const { head, work } = chatRefs("c", 1, lane.path);
		const landed = git(folder, "rev-parse", head);
		git(folder, "branch", "plan", landed);
		const other = chatRefs("another", 1, lane.path).head;
		git(folder, "update-ref", other, "HEAD");
		await set.idle(1);
		expect(await set.teardown(1, { action: "prune", unchanged: async () => true })).toEqual({});
		expect(git(mirror, "for-each-ref", "--format=%(refname)", "refs/neuve/agents", "refs/neuve/isolates")).toBe("");
		expect(await readdir(join(root, "clones"))).toEqual([]);
		expect(git(folder, "rev-parse", head, work + "^")).toBe(`${landed}\n${landed}`);
		await rm(lane.path, { recursive: true });
		if (next === "return") {
			expect((await env.exec("git status --short", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
			expect(git(lane.path, "rev-parse", "HEAD")).toBe(landed);
			await set.idle(1);
			expect(await set.teardown(1)).toEqual({});
		}
		await set.close();
		expect(await teardownChannel({ ...options, abandon: next === "delete" })).toEqual(new Map());
		expect(git(folder, "for-each-ref", "--format=%(refname)", "refs/neuve/agents")).toBe(other);
		expect(git(folder, "rev-parse", "plan")).toBe(landed);
	});
});

test("stopping an agent mid-commit saves its edit before removing the sandbox", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		await writeFile(join(folder, "note"), "original");
		git(folder, "add", "note");
		git(folder, "commit", "-qm", "note");
		git(folder, "branch", lane.branch);
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived(event) { await bringIn(folder, "c", event); } } });
		const stop = new AbortController();
		const command = "echo edited > note && mkdir -p .git/hooks .git/info && echo new > extra && echo extra >> .git/info/exclude && git add -f extra && printf '#!/bin/sh\\necho formatted > note\\ntest -e .git/index.lock && echo committing\\nsleep 20\\n' > .git/hooks/pre-commit && chmod +x .git/hooks/pre-commit && git commit -qam interrupted";
		await set.env(lane.path, 1).exec(command, {
			onOutput: text => { if (text.includes("committing")) stop.abort(); },
		}, withAbortSignal(stop.signal, BACKGROUND_CONTEXT));
		expect(stop.signal.aborted).toBe(true);
		expect(await set.teardown(1)).toEqual({});
		expect(git(folder, "show", `refs/neuve/snapshots/${lane.branch}:note`)).toBe("formatted");
		expect(git(folder, "show", `refs/neuve/snapshots/${lane.branch}:extra`)).toBe("new");
		expect(await readdir(join(root, "clones"))).toEqual([]);
		await set.close();
	});
});

test.each(["stopped", "sparse", "bisect", "notes", "private", "moved"] as const)("teardown releases a merged plan after an interrupted Git command (%s)", async kind => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const options = { root, channel: "c", project: folder, lanes, container, log };
		const set = isolates({ ...options, door: { async arrived(arrival) { await bringIn(folder, "c", arrival); } } });
		const command = kind === "stopped" ? "touch .git/index.lock"
			: kind === "sparse" ? "git sparse-checkout set --cone inside && touch .git/index.lock"
			: kind === "notes" ? "! GIT_EDITOR=false git notes add && test -f .git/NOTES_EDITMSG"
			: kind === "private" ? "git notes --ref=draft add -m review && git update-ref refs/worktree/keep HEAD && git update-ref refs/original/heads/main HEAD && git update-ref refs/pull/12/head HEAD"
			: "git bisect start --no-checkout HEAD HEAD~1";
		const result = await set.env(lane.path, 1).exec(`git commit -q --allow-empty -m landed && echo unsent > draft && ${command}`, {}, BACKGROUND_CONTEXT);
		expect(result).toMatchObject({ ok: true, value: { exitCode: 0 } });
		const landed = git(folder, "rev-parse", chatRefs("c", 1, lane.path).head);
		git(folder, "branch", "plan", landed);
		await set.idle(1);
		expect((await set.teardown(1, { action: "prune", unchanged: async () => true })).kept).toMatch(/needs a snapshot|BISECT|NOTES_EDITMSG|only to this checkout|outside the snapshot/);
		await set.close();
		const left = kind === "moved";
		const skipped: unknown[] = [];
		expect(await teardownChannel({ ...options, left, abandon: true, log(_, event, fields) {
			if (event === "isolate.snapshot.skipped") skipped.push(fields?.refs);
		} })).toEqual(new Map());
		if (kind === "private") expect(skipped).toEqual([["refs/notes/draft", "refs/original/heads/main", "refs/pull/12/head", "refs/worktree/keep"]]);
		const ref = `refs/neuve/snapshots/${left ? agentName("c", 1, lane.path) : lane.branch}`;
		expect(git(folder, "show", `${ref}:draft`)).toBe("unsent");
		expect(git(folder, "rev-parse", `${ref}^`)).toBe(landed);
		expect(await readdir(join(root, "clones"))).toEqual([]);
	});
});

test.each(["ref", "packed-refs"] as const)("an obsolete chat %s lock cannot block channel deletion after cleanup", async kind => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const { head } = chatRefs("c", 1, folder);
		git(folder, "update-ref", head, "HEAD");
		if (kind === "packed-refs") git(folder, "pack-refs", "--all");
		const lock = join(folder, ".git", kind === "ref" ? head + ".lock" : "packed-refs.lock");
		await writeFile(lock, "");
		const remove = () => teardownChannel({ root, channel: "c", project: folder, container, log, absent: true, abandon: true });
		expect(await remove()).toEqual(new Map());
		expect(git(folder, "rev-parse", head)).toBe(git(folder, "rev-parse", "HEAD"));
		await rm(lock);
		expect(await remove()).toEqual(new Map());
		expect(git(folder, "for-each-ref", head)).toBe("");
	});
});

test("cleanup refuses a running or replaced guest, prunes only clean work and leaves the worker ready to clone again", async () => {
	await fixture(async ({ root, folder, calls, container }) => {
		const { git } = await project(root, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		const env = set.env(lane.path, 1);
		const prune = (same = true) => set.teardown(1, { action: "prune", unchanged: async () => same });
		expect((await env.exec("git status --short", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect((await prune()).kept).toContain("no longer stopped");
		expect(await calls()).not.toContain("stop");
		await set.idle(1);
		expect((await prune(false)).kept).toContain("changed");
		expect(await calls()).not.toContain("delete");
		expect(await prune()).toEqual({});
		expect(await calls()).toContain("delete");
		await rm(lane.path, { recursive: true });
		expect((await env.exec("git status --short", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		await set.close();
	});
});

test.each(["teardown", "last send", "other folder", "newer commit"])("a plan leaving its sandbox restores only its own draft (%s)", async state => {
	await fixture(async ({ root, folder, container }) => {
		const { git, mirror } = await project(root, folder);
		await writeFile(join(folder, "README.md"), "original\n");
		git(folder, "add", "README.md");
		git(folder, "commit", "-qm", "base");
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const name = "build-notes";
		const lane = lanePlace(lanes, name);
		git(folder, "branch", lane.branch);
		const options = { root, channel: "c", project: folder, lanes, container, log };
		const set = isolates({ ...options, door: { async arrived({ ref }) { git(folder, "fetch", "-q", mirror, `+${ref}:${ref}`); } } });
		expect((await set.env(lane.path, 1).exec("echo edited > README.md && echo untracked > notes.txt", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		await set.close();
		if (state === "last send") expect((await teardown({ ...options, chat: 1, absent: true })).saved).toBe(true);
		else expect(await teardown({ ...options, chat: 1 })).toEqual({});
		const ref = `refs/neuve/snapshots/${lane.branch}`;
		const saved = git(folder, "rev-parse", ref);
		// The test container shares the host's filesystem. Only the guest has this clone.
		await rm(lane.path, { recursive: true });
		if (state === "newer commit") git(folder, "branch", "-f", lane.branch, git(folder, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "New work"));
		const place = { ...lanes, lanes: state === "other folder" ? join(root, "other") : lanes.lanes, project: folder, env: (cwd: string) => new NodeExecutionEnv({ cwd }) };
		const { path } = lanePlace(place, name);
		await buildWorktree(place, name, BACKGROUND_CONTEXT, undefined, { path });
		if (state === "other folder" || state === "newer commit") {
			expect(git(path, "status", "--porcelain")).toBe("");
			expect(git(folder, "rev-parse", ref)).toBe(saved);
		} else {
			expect(await readFile(join(path, "README.md"), "utf8")).toBe("edited\n");
			expect(await readFile(join(path, "notes.txt"), "utf8")).toBe("untracked\n");
			expect(git(folder, "for-each-ref", ref)).toBe("");
		}
	});
});

test("teardown sends a lane's uncommitted work and unlanded commits through the door as a snapshot, leaves nothing of the isolate, and the lane's next isolate restores it", async () => {
	await fixture(async ({ root, folder, calls, container }) => {
		const { git, mirror } = await project(root, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const base = git(folder, "rev-parse", "HEAD");
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		const env = set.env(lane.path, 1);
		expect((await env.exec("git commit -q --allow-empty -m unlanded && echo draft > notes.txt", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		const head = git(lane.path, "rev-parse", "HEAD");
		expect(git(mirror, "for-each-ref", "--format=%(refname)", "refs/neuve/agents")).not.toBe("");
		await set.idle(1);
		const file = set.env(lane.path, 1, true);
		const read = () => readThrough(file, join(lane.path, "notes.txt"), BACKGROUND_CONTEXT);
		expect(Buffer.from(await read()).toString()).toBe("draft\n");

		await set.idle(1);
		const unchanged = async () => true;
		expect((await set.teardown(1, { action: "prune", unchanged })).kept).toContain("snapshot");
		expect(await calls()).not.toContain("delete");
		expect(await set.teardown(1, { action: "purge", unchanged })).toEqual({});
		const afterTeardown = (await calls()).length;
		await expect(read()).rejects.toMatchObject({ status: 410 });
		expect((await calls()).slice(afterTeardown)).toEqual(["inspect"]);
		const ref = `refs/neuve/snapshots/${lane.branch}`;
		const snapshot = git(folder, "rev-parse", ref);
		expect(git(folder, "rev-parse", `${snapshot}^`)).toBe(head);
		expect(git(folder, "show", `${snapshot}:notes.txt`)).toBe("draft");
		expect(git(mirror, "for-each-ref", "--format=%(refname)", "refs/neuve/agents", "refs/neuve/isolates")).toBe("");
		expect(git(folder, "show", `${chatRefs("c", 1, lane.path).work}:notes.txt`)).toBe("draft");
		const checkPlan = planRecovery(folder, lanes, lane.path)!;
		expect(await checkPlan()).toContain(ref);
		expect(await planRecovery(folder, { ...lanes, name: "other" }, lane.path)!()).toBeUndefined();
		expect(git(folder, "rev-parse", `refs/heads/${lane.branch}`)).toBe(base);
		expect(await readdir(join(root, "clones"))).toEqual([]);
		expect(await readFile(join(root, "..", "vm"), "utf8").catch(() => "gone")).toBe("gone");

		// The VM's disk went with it; the next isolate of the lane clones it afresh.
		await rm(lane.path, { recursive: true });
		let output = "";
		expect((await env.exec("cat notes.txt && git log -1 --format=%s", { onOutput: (text) => { output += text; } }, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect(output).toBe("draft\nunlanded\n");
		expect(git(lane.path, "symbolic-ref", "--short", "HEAD")).toBe(lane.branch);
		expect(git(lane.path, "status", "--porcelain")).toBe("?? notes.txt");
		expect(await checkPlan()).toBeUndefined();
		expect(() => git(folder, "rev-parse", "--verify", ref)).toThrow();
		await set.close();
	});
});

/** Adds to `folder` a submodule at `graph`, from a repository of its own with one commit, the way a person sets one up. */
function submodule(git: (cwd: string, ...args: string[]) => string, folder: string, name = "graph") {
	const upstream = join(folder, "..", "graph-upstream");
	git(join(folder, ".."), "init", "-q", "-b", "main", upstream);
	git(upstream, "-c", "user.name=a", "-c", "user.email=a@b", "commit", "-q", "--allow-empty", "-m", "graph first");
	git(folder, "-c", "protocol.file.allow=always", "submodule", "add", "-q", "--name", name, upstream, "graph");
	git(folder, "commit", "-q", "-m", "graph");
	return git(folder, "rev-parse", "HEAD:graph");
}

test.each(["kept", "cleared"])("a submodule's work leaves as its own snapshot and the next sandbox restores both drafts with .gitmodules %s", async mapping => {
	await fixture(async ({ root, folder, container }) => {
		const { git, mirror } = await project(root, folder);
		submodule(git, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		const env = set.env(lane.path, 1);
		expect((await env.exec("git -C graph -c user.name=a -c user.email=a@b commit -q --allow-empty -m inner && echo wip > graph/work.txt", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		const inner = git(join(lane.path, "graph"), "rev-parse", "HEAD");
		if (mapping === "cleared") expect(await env.exec(": > .gitmodules", {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });

		expect(await set.teardown(1)).toEqual({});
		const ref = `refs/neuve/snapshots/${lane.branch}`;
		const modules = join(folder, ".git", "modules", "graph");
		const saved = git(modules, "rev-parse", ref);
		expect(git(modules, "rev-parse", `${saved}^`)).toBe(inner);
		expect(git(modules, "show", `${saved}:work.txt`)).toBe("wip");
		expect(git(folder, "rev-parse", `${git(folder, "rev-parse", ref)}:graph`)).toBe(saved);
		expect(git(join(mirror, "modules", "graph"), "for-each-ref", "--format=%(refname)", "refs/neuve")).toBe("");

		await rm(lane.path, { recursive: true });
		let output = "";
		expect((await env.exec("cat graph/work.txt && git -C graph log -1 --format=%s", { onOutput: (text) => { output += text; } }, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect(output).toBe("wip\ninner\n");
		if (mapping === "cleared") expect(await readFile(join(lane.path, ".gitmodules"), "utf8")).toBe("");
		for (const repository of [folder, modules]) expect(() => git(repository, "rev-parse", "--verify", ref)).toThrow();
		await set.close();
	});
});

for (const repo of [".", "graph"]) test(`teardown keeps a linked worktree outside the ${repo === "." ? "clone" : "submodule"} until its draft is collected`, async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		if (repo === "graph") submodule(git, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		const env = set.env(lane.path, 1);
		const run = async (command: string) => {
			expect(await env.exec(command, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		};
		await run(`git -C ${repo} worktree add -q --detach "$PWD/../linked" HEAD && echo draft > ../linked/note`);

		expect(await set.teardown(1)).toEqual({ kept: `Its clone of ${join(lane.path, repo)} has a linked worktree that a snapshot cannot save.` });
		expect(await readFile(join(root, "..", "vm"), "utf8")).toBe("stopped\n");
		expect(await readdir(join(root, "clones"))).toEqual([isolateName("c", 1)]);
		expect(git(folder, "for-each-ref", "refs/neuve/snapshots")).toBe("");

		await run(`mv ../linked/note ${repo}/note && git -C ${repo} worktree remove "$PWD/../linked"`);
		// Git can leave the administrative directory empty after a failed worktree add.
		await mkdir(git(join(lane.path, repo), "rev-parse", "--path-format=absolute", "--git-path", "worktrees"), { recursive: true });
		expect(await set.teardown(1)).toEqual({});
		expect(git(join(folder, repo), "show", `refs/neuve/snapshots/${lane.branch}:note`)).toBe("draft");
		await set.close();
	});
});

const saveInnerCommit = "echo draft > graph/note && git -C graph add note && git -C graph -c user.name=a -c user.email=a@b commit -qm draft && rm -rf graph";
for (const [change, command] of [
	["replaced by a file", saveInnerCommit + " && echo replacement > graph"],
	["replaced by a symlink", saveInnerCommit + " && ln -s . graph"],
	["deinitialized with a linked draft", 'git -C graph worktree add -q --detach "$PWD/../linked" HEAD && echo draft > ../linked/note && git submodule deinit -q -- graph'],
	["removed in a commit with a stash", "echo draft > graph/note && git -C graph add note && git -C graph -c user.name=a -c user.email=a@b stash -q && git rm -q graph && git commit -qm remove"],
] as const) test(`teardown keeps the Git repository of a submodule ${change}`, async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		submodule(git, folder, "vendor/graph");
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		expect(await set.env(lane.path, 1).exec(command, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });

		expect(await set.teardown(1)).toEqual({ kept: `Its clone of ${lane.path} has a submodule repository that a snapshot cannot save.` });
		expect(await readFile(join(root, "..", "vm"), "utf8")).toBe("stopped\n");
		expect(await readdir(join(root, "clones"))).toEqual([isolateName("c", 1)]);
		expect(git(folder, "for-each-ref", "refs/neuve/snapshots")).toBe("");
		if (change === "deinitialized with a linked draft") expect(await readFile(join(lane.path, "..", "linked", "note"), "utf8")).toBe("draft\n");
		else expect(git(lane.path, "--git-dir=.git/modules/vendor/graph", "--work-tree=.", "show", change === "removed in a commit with a stash" ? "stash:note" : "HEAD:note")).toBe("draft");
		await set.close();
	});
});

test("a submodule commit made in the isolate is kept by a snapshot when the lane's commit that points at it has landed", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		submodule(git, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		const env = set.env(lane.path, 1);
		expect((await env.exec("echo done > graph/part.txt && git -C graph add part.txt && git -C graph -c user.name=a -c user.email=a@b commit -q -m inner && git add graph && git -c user.name=a -c user.email=a@b commit -q -m bump", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		const inner = git(join(lane.path, "graph"), "rev-parse", "HEAD");
		git(folder, "fetch", "-q", "--no-recurse-submodules", lane.path, "HEAD");
		git(folder, "branch", "-f", lane.branch, "FETCH_HEAD");

		expect(await set.teardown(1)).toEqual({});
		const modules = join(folder, ".git", "modules", "graph");
		expect(git(modules, "for-each-ref", "--format=%(refname)", "--contains", inner)).toBe(`refs/neuve/snapshots/${lane.branch}`);

		await rm(lane.path, { recursive: true });
		let output = "";
		expect((await env.exec("git -C graph log -1 --format=%s", { onOutput: (text) => { output += text; } }, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect(output).toBe("inner\n");
		await set.close();
	});
});

test("a clone gets the submodules the person set up from their mirror, and an untouched one leaves nothing behind", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git, mirror } = await project(root, folder);
		const linked = submodule(git, folder, "vendor/graph");
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		expect((await set.env(lane.path, 1).exec("git submodule status", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect(git(join(lane.path, "graph"), "rev-parse", "HEAD")).toBe(linked);
		expect(await readFile(join(lane.path, ".git", "modules", "vendor/graph", "objects", "info", "alternates"), "utf8")).toBe(`${join(mirror, "modules", "vendor/graph", "objects")}\n`);

		expect(await set.teardown(1)).toEqual({});
		for (const repository of [folder, join(folder, ".git", "modules", "vendor/graph")]) {
			expect(git(repository, "for-each-ref", "--format=%(refname)", "refs/neuve")).toBe("");
		}
		await set.close();
	});
});

test("teardown keeps an isolate whose work the door refuses, and deletes nothing of it", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git, mirror } = await project(root, folder);
		const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived() {} } });
		const env = set.env(folder, 1);
		expect((await env.exec(`git commit -q --allow-empty -m second && ${HOSTILE}`, {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		const agents = git(mirror, "for-each-ref", "--format=%(refname) %(objectname)", "refs/neuve/agents");

		const { kept } = await set.teardown(1);
		expect(kept).toStartWith(`The work in its clone of ${folder} could not leave through the door:`);
		expect(kept).toContain("gitmodulesUrl");
		expect(await readFile(join(root, "..", "vm"), "utf8")).toBe("stopped\n");
		expect(git(mirror, "for-each-ref", "--format=%(refname) %(objectname)", "refs/neuve/agents")).toBe(agents);
		expect(git(folder, "for-each-ref", "--format=%(refname)", "refs/neuve/snapshots")).toBe("");
		expect(await readFile(join(root, "clones", "neuve-" + createHash("sha256").update("c").digest("hex").slice(0, 12) + "-1"), "utf8")).toBe(`${folder}\0`);
		await set.close();
	});
});

test("teardown keeps an isolate whose submodule or nested repository holds its own work, and says where, even under a name Git quotes", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived() {} } });
		expect((await set.env(folder, 1).exec("git init -q -b main vendor-é && git -C vendor-é -c user.name=Agent -c user.email=agent@isolate.invalid commit -q --allow-empty -m own && echo draft > vendor-é/notes.txt", {}, BACKGROUND_CONTEXT)).ok).toBe(true);

		expect(await set.teardown(1)).toEqual({ kept: `Its clone of ${folder} holds a submodule or nested repository with its own files at vendor-é.` });
		expect(await readFile(join(root, "..", "vm"), "utf8")).toBe("stopped\n");
		expect(git(folder, "for-each-ref", "--format=%(refname)", "refs/neuve/snapshots")).toBe("");
		expect(await readFile(join(folder, "vendor-é", "notes.txt"), "utf8")).toBe("draft\n");
		await set.close();
	});
});

test("a folder that is not a plan's lane is saved under the chat's own name, so no other chat's clone takes it up, even on a branch named gone", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		git(folder, "checkout", "-q", "-b", "gone");
		const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived() {} } });
		expect((await set.env(folder, 1).exec("echo draft > notes.txt", {}, BACKGROUND_CONTEXT)).ok).toBe(true);

		expect(await set.teardown(1)).toEqual({});
		expect(git(folder, "for-each-ref", "--format=%(refname)", "refs/neuve/snapshots")).toBe(`refs/neuve/snapshots/${agentName("c", 1, folder)}`);
		expect(git(folder, "show", `refs/neuve/snapshots/${agentName("c", 1, folder)}:notes.txt`)).toBe("draft");
		await set.close();
	});
});

test("a chat's own lane is saved under the chat's name, not the branch the host restores its lane folder from, and the chat's next isolate restores it", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "chat-1");
		git(folder, "branch", lane.branch);
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		const env = set.env(lane.path, 1);
		expect((await env.exec("echo draft > notes.txt", {}, BACKGROUND_CONTEXT)).ok).toBe(true);

		expect(await set.teardown(1)).toEqual({});
		expect(git(folder, "for-each-ref", "--format=%(refname)", "refs/neuve/snapshots")).toBe(`refs/neuve/snapshots/${agentName("c", 1, lane.path)}`);
		await rm(lane.path, { recursive: true });
		let output = "";
		expect((await env.exec("cat notes.txt", { onOutput: (text) => { output += text; } }, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect(output).toBe("draft\n");
		expect(git(folder, "for-each-ref", "--format=%(refname)", "refs/neuve/snapshots")).toBe("");
		await set.close();
	});
});

test("a missing or changing sparse index still sends edits without publishing omitted files as deletions", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived() {} } });
		const env = set.env(folder, 1);
		const work = set.work(1, folder);
		expect(await env.exec("git sparse-checkout set --cone inside && touch .git/index.lock", {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		expect(git(folder, "rev-parse", work + "^{tree}")).toBe(git(folder, "rev-parse", "HEAD^{tree}"));
		const command = [
			"mv .git/index.lock .git/empty-lock && git sparse-checkout disable",
			"mkdir outside && echo original > outside/note && git add outside && git commit -qm outside",
			"git sparse-checkout set --cone inside && echo first > note && mv .git/index .git/held-index",
		].join(" && ");
		expect(await env.exec(command, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		expect(git(folder, "show", work + ":outside/note")).toBe("original");
		expect(git(folder, "show", work + ":note")).toBe("first");
		expect((await set.teardown(1)).kept).toContain("git reset --mixed HEAD");
		expect(await env.exec("git reset --mixed HEAD && touch .git/index.lock && mkdir -p .git/hooks && printf '#!/bin/sh\\ntouch .git/ran-hook\\nexit 1\\n' > .git/hooks/post-checkout && chmod +x .git/hooks/post-checkout && echo second > note", {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		expect(git(folder, "show", work + ":outside/note")).toBe("original");
		expect(git(folder, "show", work + ":note")).toBe("second");
		await set.idle(1);
		expect((await set.teardown(1, { action: "prune", unchanged: async () => true })).kept).toContain("needs a snapshot");
		expect(await env.exec("test ! -e .git/ran-hook && mv .git/index.lock .git/held-lock", {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		expect(git(folder, "show", work + ":outside/note")).toBe("original");
		await set.close();
	});
});

test.each(["unstaged", "staged"])("teardown saves a file replaced by a folder and a folder replaced by a link (%s)", async state => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived() {} } });
		const command = [
			"mkdir cfg && echo old > cfg/a && echo old > tool && git add tool cfg && git commit -qm before",
			"rm tool cfg/a && rmdir cfg && mkdir tool && echo new > tool/index && ln -s tool cfg",
			state === "staged" ? "git add -A" : "true",
		].join(" && ");
		expect(await set.env(folder, 1).exec(command, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		expect(await set.teardown(1)).toEqual({});
		const saved = `refs/neuve/snapshots/${agentName("c", 1, folder)}`;
		expect(git(folder, "show", saved + ":tool/index")).toBe("new");
		expect(git(folder, "ls-tree", saved, "--", "cfg")).toStartWith("120000 ");
		expect(git(folder, "show", saved + ":cfg")).toBe("tool");
		await set.close();
	});
});

test.each([
	["registered", ""], ["registered", "touch graph/.DS_Store"],
	["registered", "mkdir graph/node_modules && touch graph/node_modules/pkg"],
	["registered", "mkdir graph/build"], ["registered", "touch graph/out.log"],
	["unlisted", "mkdir graph/build"], ["unlisted", "touch graph/.env"],
	["conflict", "touch graph/out.log"],
])("an uninitialized submodule keeps its link during sends and cleanup (%s, %s)", async (kind, command) => {
	await fixture(async ({ root, folder }) => {
		const { git } = await project(root, folder);
		const link = submodule(git, folder, "different");
		if (kind === "unlisted") {
			git(folder, "rm", "-q", ".gitmodules");
			git(folder, "commit", "-qm", "unlisted link");
		}
		const copy = join(folder, "..", "copy");
		git(folder, "clone", "-q", "--no-recurse-submodules", folder, copy);
		await writeFile(join(copy, ".git/info/exclude"), ".DS_Store\nnode_modules/\n.env\n");
		if (kind === "conflict") {
			git(copy, "config", "user.name", "Agent");
			git(copy, "config", "user.email", "agent@isolate.invalid");
			git(copy, "config", "--file", ".gitmodules", "submodule.different.url", "one");
			git(copy, "commit", "-qam", "one");
			git(copy, "switch", "-qc", "other", "HEAD^");
			git(copy, "config", "--file", ".gitmodules", "submodule.different.url", "two");
			git(copy, "commit", "-qam", "two");
			expect(() => git(copy, "merge", "main")).toThrow();
			expect(git(copy, "ls-files", "-u", "--", ".gitmodules")).not.toBe("");
			await writeFile(join(copy, "draft"), "saved");
		}
		expect(Bun.spawnSync(["sh", "-ec", command], { cwd: copy }).exitCode).toBe(0);
		const cleanup = snapshotScript(true);
		for (const script of kind === "conflict" ? [WORK_SCRIPT] : [WORK_SCRIPT, cleanup, snapshotScript(false)]) {
			const result = Bun.spawnSync(["sh", "-c", script, "snapshot", copy, join(folder, ".git")]);
			if (command === "touch graph/out.log" && script === cleanup) {
				expect(result.exitCode).toBe(3);
				expect(result.stderr.toString()).toContain("submodule folder graph");
				continue;
			}
			expect(result.exitCode).toBe(0);
			const snapshot = result.stdout.toString().trimEnd().split("\n").at(-1)!;
			expect(git(copy, "rev-parse", snapshot + ":graph")).toBe(link);
			if (kind === "conflict") expect(git(copy, "show", snapshot + ":draft")).toBe("saved");
		}
	});
});

test("a late line ending rule does not strand a staged file during final cleanup", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived() {} } });
		const command = [
			"printf 'a\\r\\nb\\r\\n' > run.bat && touch -t 200001010000 run.bat && git add run.bat",
			"echo '*.bat text eol=crlf' > .gitattributes && git add -A && git diff --quiet",
		].join(" && ");
		expect(await set.env(folder, 1).exec(command, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		expect(git(folder, "show", ":run.bat")).toBe("a\r\nb");
		expect(await set.teardown(1)).toEqual({});
		const ref = "refs/neuve/snapshots/" + agentName("c", 1, folder);
		expect(git(folder, "show", ref + ":run.bat")).toBe("a\nb");
		expect(git(folder, "show", ref + ":.gitattributes")).toBe("*.bat text eol=crlf");
		await set.close();
	});
});

test("a staged submodule outside the sparse selection survives final cleanup", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		submodule(git, folder);
		await mkdir(join(folder, "vendor"));
		git(folder, "mv", "graph", "vendor/graph");
		git(folder, "commit", "-qm", "move submodule");
		const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived() {} } });
		const command = [
			"git sparse-checkout set --cone src",
			"git -C vendor/graph -c user.name=a -c user.email=a@b commit -qm advanced --allow-empty",
			"git add --sparse vendor/graph",
		].join(" && ");
		expect(await set.env(folder, 1).exec(command, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		const staged = git(folder, "rev-parse", ":vendor/graph");
		expect(staged).not.toBe(git(folder, "rev-parse", "HEAD:vendor/graph"));
		expect(await set.teardown(1)).toEqual({});
		const ref = "refs/neuve/snapshots/" + agentName("c", 1, folder);
		expect(git(folder, "rev-parse", ref + ":vendor/graph")).toBe(staged);
		expect(git(join(folder, ".git/modules/graph"), "log", "-1", "--format=%s", staged)).toBe("advanced");
		await set.close();
	});
});

test.each([
	["purge", "before"], ["end", "before"], ["purge", "after"], ["end", "after"],
])("a submodule converted to plain files survives %s (files written %s cleanup)", async (action, when) => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		submodule(git, folder, "different");
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		const env = set.env(lane.path, 1);
		const convert = when === "after" ? "git rm -q --cached graph && rm -rf graph .git/modules"
			: "git rm -q --cached graph && rm -rf graph/.git .git/modules && git rm -qf .gitmodules && echo patched > graph/patch && git add -A";
		expect(await env.exec(convert, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		await set.idle(1);
		expect(await set.teardown(1, action === "purge" ? { action, unchanged: async () => true } : undefined)).toEqual({});
		const ref = "refs/neuve/snapshots/" + lane.branch;
		if (when === "before") expect(git(folder, "show", ref + ":graph/patch")).toBe("patched");
		else expect(git(folder, "ls-tree", ref, "--", "graph")).toBe("");
		await rm(lane.path, { recursive: true });
		const edit = when === "after" ? "test ! -e graph/.git && mkdir -p graph && echo again > graph/patch"
			: "test ! -e graph/.git && grep -qx patched graph/patch && echo again > graph/patch && git add -A";
		expect(await env.exec(edit, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		if (when === "before") expect(git(lane.path, "show", ":graph/patch")).toBe("again");
		await set.idle(1);
		expect(await set.teardown(1, action === "purge" ? { action, unchanged: async () => true } : undefined)).toEqual({});
		expect(git(folder, "show", ref + ":graph/patch")).toBe("again");
		await set.close();
	});
});

test.each(["deletion", "folder"])("undoing a restored submodule %s keeps the link through cleanup and the next commit", async kind => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const tip = submodule(git, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		const env = set.env(lane.path, 1);
		const run = async (command: string) => {
			expect(await env.exec(command, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		};
		const save = async (purge = false) => {
			await set.idle(1);
			expect(await set.teardown(1, purge ? { action: "purge", unchanged: async () => true } : undefined)).toEqual({});
			await rm(lane.path, { recursive: true });
		};
		try {
			const ref = "refs/neuve/snapshots/" + lane.branch;
			await run("rm -rf graph .git/modules" + (kind === "folder" ? " && git rm -q --cached graph && mkdir graph && echo old > graph/note" : ""));
			await save();
			if (kind === "folder") expect(git(folder, "show", ref + ":graph/note")).toBe("old");
			else expect(git(folder, "ls-tree", ref, "--", "graph")).toBe("");
			await run(kind === "folder" ? "git reset --hard HEAD && git clean -fdq" : "git restore .");
			expect(git(lane.path, "status", "--porcelain")).toBe("");
			await run("echo note > note");
			await save(kind === "deletion");
			expect(git(folder, "rev-parse", ref + ":graph")).toBe(tip);
			await run("git add -A && git -c user.name=a -c user.email=a@b commit -qm unrelated && echo follow-up >> note");
			expect(git(lane.path, "rev-parse", "HEAD:graph")).toBe(tip);
			await save();
			expect(git(folder, "rev-parse", ref + ":graph")).toBe(tip);
		} finally { await set.close(); }
	});
}, 60_000);

test.each(["file", "link", "cache", "clone"])("a restored submodule deletion stays unstaged and accepts a new %s", async kind => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const tip = submodule(git, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		const env = set.env(lane.path, 1);
		const purge = async () => {
			await set.idle(1);
			expect(await set.teardown(1, { action: "purge", unchanged: async () => true })).toEqual({});
			await rm(lane.path, { recursive: true });
		};
		try {
			expect(await env.exec("git rm -q --cached graph && rm -rf graph .git/modules", {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
			await purge();
			const edit = "test ! -e graph/.git && echo graph > .gitignore && git add .gitignore && git -c user.name=a -c user.email=a@b commit -qm unrelated";
			expect(await env.exec(edit, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
			expect(git(lane.path, "rev-parse", "HEAD:graph")).toBe(tip);
			const path = join(lane.path, "graph");
			if (kind === "file") await writeFile(path, "replacement");
			if (kind === "link") await symlink("target", path);
			if (kind === "cache") await mkdir(path, { recursive: true });
			if (kind === "clone") git(lane.path, "clone", "-q", "--no-local", join(folder, "graph"), "graph");
			if (kind === "clone" || kind === "cache") await writeFile(join(path, "note"), kind);
			await purge();
			const ref = "refs/neuve/snapshots/" + lane.branch;
			if (kind === "cache") expect(git(folder, "rev-parse", ref + ":graph")).toBe(tip);
			else if (kind === "clone") expect(git(join(folder, ".git/modules/graph"), "show", ref + ":note")).toBe(kind);
			else expect(git(folder, "show", ref + ":graph")).toBe(kind === "link" ? "target" : "replacement");
		} finally { await set.close(); }
	});
});

test.each(["purge", "end"])("a submodule linked to a separate checkout saves its commit and draft at %s", async action => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		submodule(git, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		try {
			const env = set.env(lane.path, 1);
			const change = "git clone -q --no-local graph ../separate && rm -rf graph .git/modules && ln -s ../separate graph"
				+ " && git -C graph -c user.name=a -c user.email=a@b commit -qm unpushed --allow-empty && echo draft > graph/note";
			expect(await env.exec(change, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
			const commit = git(join(lane.path, "graph"), "rev-parse", "HEAD");
			await set.idle(1);
			expect(await set.teardown(1, action === "purge" ? { action, unchanged: async () => true } : undefined)).toEqual({});
			const ref = "refs/neuve/snapshots/" + lane.branch;
			const repository = join(folder, ".git/modules/graph");
			expect(git(repository, "show", ref + ":note")).toBe("draft");
			expect(git(repository, "rev-parse", ref + "^")).toBe(commit);
			expect(git(folder, "rev-parse", ref + ":graph")).toBe(git(repository, "rev-parse", ref));
		} finally { await set.close(); }
	});
});

test.each(["file", "symlink"])("an undownloaded submodule replaced by a %s survives two sandbox exits", async kind => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		submodule(git, folder);
		git(folder, "submodule", "deinit", "-q", "--", "graph");
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		const env = set.env(lane.path, 1);
		const expected = kind === "file" ? "changed" : "../shared";
		const replace = kind === "file" ? "echo changed > graph" : "ln -s ../shared graph";
		expect(await env.exec("rmdir graph && " + replace, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		await set.idle(1);
		expect(await set.teardown(1, { action: "purge", unchanged: async () => true })).toEqual({});
		const ref = "refs/neuve/snapshots/" + lane.branch;
		expect(git(folder, "show", ref + ":graph")).toBe(expected);
		await rm(lane.path, { recursive: true });
		expect(await env.exec("echo second > note", {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		await set.idle(1);
		expect(await set.teardown(1)).toEqual({});
		expect(git(folder, "show", ref + ":graph")).toBe(expected);
		expect(git(folder, "show", ref + ":note")).toBe("second");
		await set.close();
	});
});

test.each(["file", "symlink"])("a removed gitlink keeps an ignored replacement %s until Git can save it", async kind => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		submodule(git, folder);
		git(folder, "submodule", "deinit", "-q", "--", "graph");
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		const env = set.env(lane.path, 1);
		const replace = kind === "file" ? "echo changed > graph" : "ln -s . graph";
		const command = "git rm -q --cached graph && rmdir graph && echo graph > .gitignore && " + replace;
		expect(await env.exec(command, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		await set.idle(1);
		expect((await set.teardown(1)).kept).toContain("staged for removal");
		expect(await env.exec("rm .gitignore", {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		await set.idle(1);
		expect(await set.teardown(1)).toEqual({});
		expect(git(folder, "show", `refs/neuve/snapshots/${lane.branch}:graph`)).toBe(kind === "file" ? "changed" : ".");
		await set.close();
	});
});

test("ending a sandbox keeps a staged submodule removal when its repository is still there", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		submodule(git, folder);
		const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived() {} } });
		const command = "git rm -q --cached graph && echo graph > .gitignore";
		expect(await set.env(folder, 1).exec(command, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		await set.idle(1);
		for (const cleanup of [undefined, { action: "purge" as const, unchanged: async () => true }]) {
			expect((await set.teardown(1, cleanup)).kept).toContain("staged for removal");
			expect(git(folder, "diff", "--cached", "--name-status")).toBe("D\tgraph");
			expect(git(join(folder, "graph"), "rev-parse", "HEAD")).toBe(git(folder, "rev-parse", "HEAD:graph"));
		}
		await set.close();
	});
});

test.each([
	["link removed", "git rm -q --cached graph && echo graph > .gitignore && git add .gitignore"],
	["mapping cleared", ": > .gitmodules && git add .gitmodules"],
	["mapping renamed", "git config -f .gitmodules --rename-section submodule.before submodule.after && git add .gitmodules"],
	["path changed", "git config -f .gitmodules submodule.before.path elsewhere && git add .gitmodules"],
	["url removed", "git config -f .gitmodules --unset submodule.before.url && git add .gitmodules"],
])("a sandbox keeps work in a submodule its latest commit cannot restore (%s)", async (scenario, change) => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		submodule(git, folder, "before");
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		process.env.MIRROR = join(root, "mirrors", isolateName("c", 1) + ".git");
		const standIn = runtimes.isolateRuntime(container);
		const runtime = spyOn(runtimes, "isolateRuntime").mockReturnValue(standIn);
		const cli = spyOn(runtimes, "containerCommand").mockReturnValue([container]);
		const recovery: unknown[] = [];
		const set = isolates({
			root, channel: "c", project: folder, lanes, container: { root }, door: { async arrived() {} },
			log(level, event, fields) { if (level === "warn" && event === "isolate.submodule.recovery") recovery.push(fields); },
			neuve: {
				command: [], admit: async () => undefined, reviews: () => [],
				async lane(chat, cwd) {
					if (chat === 1 && cwd === lane.path) return { branch: lane.branch, base: undefined, refs: { head: "" } };
				},
			},
		});
		try {
			const command = change + " && git -c user.name=a -c user.email=a@b commit -qm remove && echo kept > graph/draft";
			expect(await set.env(lane.path, 1).exec(command, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
			await set.idle(1);
			for (const action of ["prune", "purge"] as const) {
				expect((await set.teardown(1, { action, unchanged: async () => true })).kept).toContain("submodule");
				expect(await readFile(join(lane.path, "graph/draft"), "utf8")).toBe("kept\n");
			}
			expect(recovery).toEqual([]);
			if (scenario === "link removed") {
				for (const failure of ["delete", "lost-delete-reply"]) {
					process.env.HANG = failure;
					try { await expect(set.teardown(1)).rejects.toThrow("container delete failed"); }
					finally { process.env.HANG = ""; }
					expect(recovery).toHaveLength(failure === "delete" ? 0 : 1);
				}
			}
			expect(await set.teardown(1)).toEqual({});
			const repository = join(folder, ".git/modules/before");
			const ref = "refs/neuve/snapshots/" + lane.branch;
			const snapshot = git(repository, "rev-parse", ref);
			expect(recovery).toMatchObject([{ repository, ref, snapshot }]);
			expect(git(folder, "rev-parse", ref + ":graph")).toBe(snapshot);
			await rm(lane.path, { recursive: true });
			expect(await set.env(lane.path, 1).exec("git rev-parse HEAD", {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
			expect(git(repository, "show", ref + ":draft")).toBe("kept");
		} finally { runtime.mockRestore(); cli.mockRestore(); await set.close(); }
	});
});

test("cleanup keeps files in a listed submodule that lost its repository", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		submodule(git, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		const edit = "rm -rf graph/.git .git/modules && echo patched > graph/patch";
		expect(await set.env(lane.path, 1).exec(edit, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		await set.idle(1);
		for (const action of ["prune", "purge"] as const) {
			expect((await set.teardown(1, { action, unchanged: async () => true })).kept).toContain("submodule folder graph");
			expect(await readFile(join(lane.path, "graph/patch"), "utf8")).toBe("patched\n");
		}
		await set.close();
	});
});

test.each(["--sparse-index", "--no-sparse-index"])("a pending index cannot restore a discarded file outside the sparse selection (%s)", async mode => {
	await fixture(async ({ root, folder }) => {
		const { git } = await project(root, folder);
		const command = [
			"mkdir inside outside && echo base > outside/base && echo 'data*' > .gitignore && git add outside .gitignore && git commit -qm base",
			"git sparse-checkout set --cone " + mode + " inside && mkdir -p outside",
			"echo discard > outside/data1 && echo discard > outside/data2 && echo save > outside/data3 && cp .git/index .git/index.lock",
			"GIT_INDEX_FILE=.git/index.lock git add -f --sparse outside/data1 outside/data3 && GIT_INDEX_FILE=.git/index.lock git add -f -N --sparse outside/data2",
			"rm outside/data1 outside/data2",
		].join(" && ");
		expect(Bun.spawnSync(["sh", "-ec", command], { cwd: folder }).exitCode).toBe(0);
		const result = Bun.spawnSync(["sh", "-c", snapshotScript(false), "snapshot", folder, join(folder, ".git")]);
		expect(result.exitCode).toBe(0);
		const snapshot = result.stdout.toString().trimEnd().split("\n").at(-1)!;
		expect(git(folder, "ls-tree", "--name-only", snapshot, "--", "outside/")).toBe("outside/base\noutside/data3");
		expect(git(folder, "show", snapshot + ":outside/data3")).toBe("save");
	});
});

const starter = "git init -q starter && echo saved > starter/index && git -C starter add index && git -C starter -c user.name=a -c user.email=a@b commit -qm sample";
const committedStarter = `${starter} && git add starter && git commit -qm link`;

test.each([
	["executable", "echo saved > tool && git add tool && git commit -qm base && git config core.filemode false && git add --chmod=+x tool", "tool"],
	["renamed symlink", "ln -s saved old && git add old && git commit -qm base && git config core.symlinks false && rm old && git checkout -- old && git mv old next", "next"],
	["staged starter", `${starter} && git add -A && rm -rf starter/.git`, "starter/index"],
	["starter marked for addition", `${starter} && git add -N . && rm -rf starter/.git`, "starter/index"],
	["committed starter", `${committedStarter} && rm -rf starter/.git`, "starter/index"],
	["removed starter link", `${committedStarter} && git rm -q --cached starter && rm -rf starter/.git`, "starter/index"],
	["restaged starter files", `${committedStarter} && git rm -q --cached starter && rm -rf starter/.git && git add -A`, "starter/index"],
	["file replacing a sparse directory", "mkdir in out && echo base > out/a && echo keep > in/init && git add -A && git commit -qm base && git sparse-checkout set --cone --sparse-index in && test ! -e out && echo saved > out && echo saved > in/new && git add in/new", "out"],
	["ignored addition", "name=$(printf 'line\\n-odd') && echo 'line*' > .gitignore && echo saved > \"$name\" && git add -f -N -- \"$name\"", "line\n-odd"],
	["interrupted fetch", "mkdir -p .git/refs/remotes/origin && git commit-tree HEAD^{tree} -p HEAD -m remote > .git/refs/remotes/origin/main.lock", "draft"],
	["replacement folder", "echo old > tool && git add -N tool && rm tool && mkdir tool && echo saved > tool/index", "tool/index"],
	["pending file under a replaced folder", "mkdir src && echo old > src/note && cp .git/index .git/index.lock && GIT_INDEX_FILE=.git/index.lock git add src/note && mv src lib && ln -s lib src && echo saved > lib/note", "lib/note"],
	["replacement link", "mkdir src && echo old > src/note && git add -N src/note && mv src lib && ln -s lib src && echo saved > lib/note", "lib/note"],
	["line endings", "printf 'saved\\r\\n' > old && git add old && git commit -qm old && echo '* text=auto' > .gitattributes && git add .gitattributes && git commit -qm attrs && git mv old next", "next"],
	["file and tree tags", "blob=$(echo only | git hash-object -w --stdin) && git tag file \"$blob\" && printf '100644 blob %s\\tnote\\n' \"$blob\" | git mktree | xargs git tag -am tree tree", "draft"],
	["staged submodule", "git -C graph -c user.name=a -c user.email=a@b commit -qm inner --allow-empty && git add graph && echo saved > graph/note", "draft"],
])("ending a sandbox saves the last work on disk with %s", async (kind, command, file) => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		if (kind === "staged submodule") submodule(git, folder);
		const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived() {} } });
		const run = await set.env(folder, 1).exec(command + " && echo saved > draft", {}, BACKGROUND_CONTEXT);
		expect(run).toMatchObject({ ok: true, value: { exitCode: 0 } });
		if (file === "starter/index" || file === "out") expect(git(folder, "show", set.work(1, folder) + ":" + file)).toBe("saved");
		expect(await set.teardown(1)).toEqual({});
		const ref = "refs/neuve/snapshots/" + agentName("c", 1, folder);
		expect(git(folder, "show", ref + ":" + file)).toBe("saved");
		if (file === "out") expect(git(folder, "show", ref + ":in/new")).toBe("saved");
		if (kind === "executable") expect(git(folder, "ls-tree", ref, "--", file)).toStartWith("100755 ");
		if (kind === "renamed symlink") expect(git(folder, "ls-tree", ref, "--", file)).toStartWith("120000 ");
		if (kind === "replacement link" || kind === "pending file under a replaced folder") expect(git(folder, "show", ref + ":src")).toBe("lib");
		if (kind === "staged submodule") {
			const inner = git(folder, "rev-parse", ref + ":graph");
			expect(git(join(folder, ".git/modules/graph"), "show", inner + ":note")).toBe("saved");
		}
		await set.close();
	});
});

test.each([
	"git config diff.ignoreSubmodules all",
	"git config submodule.graph.ignore all",
	"git update-index --skip-worktree graph",
	"git update-index --assume-unchanged graph",
])("a staged submodule commit survives cleanup after %s", async setting => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		submodule(git, folder);
		const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived() {} } });
		const command = [
			"git -C graph switch -q --detach && echo only > graph/unique && git -C graph add unique",
			"git -C graph -c user.name=a -c user.email=a@b commit -qm pending && git add graph",
			"git -C graph switch -q --detach HEAD^",
			setting,
		].join(" && ");
		expect(await set.env(folder, 1).exec(command, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		const staged = git(folder, "rev-parse", ":graph");
		await set.idle(1);
		expect((await set.teardown(1, { action: "purge", unchanged: async () => true })).kept).toContain("staged changes");
		expect((await set.teardown(1)).kept).toContain("staged changes");
		expect(git(join(folder, "graph"), "show", staged + ":unique")).toBe("only");
		await set.close();
	});
});

test("ending a sandbox carries staged additions, edits and deletions outside the sparse selection", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived() {} } });
		const command = [
			"mkdir in out && echo keep > in/file && echo original > out/base && echo gone > out/delete && git add in out && git commit -qm base",
			"echo staged > out/base && echo staged > out/new && rm out/delete && git add -A",
			"git sparse-checkout set --cone --sparse-index in && test ! -e out",
		].join(" && ");
		expect(await set.env(folder, 1).exec(command, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		expect(await set.teardown(1)).toEqual({});
		const ref = "refs/neuve/snapshots/" + agentName("c", 1, folder);
		expect(git(folder, "show", ref + ":out/new")).toBe("staged");
		expect(git(folder, "show", ref + ":out/base")).toBe("staged");
		expect(git(folder, "ls-tree", ref, "--", "out/delete")).toBe("");
		await set.close();
	});
});

test("teardown saves a deletion in a sparse checkout without deleting the omitted sibling", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived() {} } });
		const command = [
			"mkdir inside outside && echo keep > inside/note && echo one > outside/a && echo two > outside/b && git add inside outside && git commit -qm outside",
			"git sparse-checkout set --cone --sparse-index inside && git update-index --no-skip-worktree -- outside/a",
			"touch -t 202001010100 inside/note",
		].join(" && ");
		expect(await set.env(folder, 1).exec(command, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		expect(git(folder, "ls-tree", "-r", "--name-only", set.work(1, folder), "--", "outside")).toBe("outside/b");
		await set.idle(1);
		const index = join(folder, ".git/index");
		const before = await readFile(index);
		expect((await set.teardown(1, { action: "prune", unchanged: async () => true })).kept).toContain("needs a snapshot");
		expect(await readFile(index)).toEqual(before);
		expect(await set.teardown(1)).toEqual({});
		const saved = `refs/neuve/snapshots/${agentName("c", 1, folder)}`;
		expect(git(folder, "ls-tree", "-r", "--name-only", saved, "--", "outside")).toBe("outside/b");
		await set.close();
	});
});

test.each(["--sparse-index", "--no-sparse-index"])("teardown keeps a sparse checkout with an edit outside its selected folders (%s)", async mode => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived() {} } });
		const env = set.env(folder, 1);
		const edit = [
			"mkdir inside outside",
			"echo original > outside/note && echo other > outside/other && echo inside > inside/file",
			"git add inside outside && git commit -qm folders",
			`git sparse-checkout set --cone ${mode} inside`,
			"git config --worktree sparse.expectFilesOutsideOfPatterns true",
			"test ! -e outside/note && mkdir outside && echo edited > outside/note",
			"echo changed > inside/file && echo added > outside/new",
		].join(" && ");
		const run = async (command: string) => {
			expect(await env.exec(command, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		};
		const ref = set.work(1, folder);
		await run(edit);
		expect(git(folder, "show", ref + ":inside/file")).toBe("changed");
		expect(git(folder, "show", ref + ":outside/note")).toBe("edited");
		expect(git(folder, "show", ref + ":outside/new")).toBe("added");
		expect(git(folder, "show", ref + ":outside/other")).toBe("other");
		await run("mv outside/new inside/new && git status --porcelain");
		expect(await set.teardown(1)).toEqual({ kept: `Its clone of ${folder} has changes outside the snapshot. Stop writing or check the sparse checkout before retrying.` });
		expect(git(folder, "for-each-ref", "--format=%(refname)", "refs/neuve/snapshots")).toBe("");
		await run("test \"$(cat outside/note)\" = edited && test ! -e outside/other && git sparse-checkout add outside");
		expect(git(folder, "show", ref + ":outside/note")).toBe("edited");
		expect(git(folder, "show", ref + ":outside/other")).toBe("other");
		await set.close();
	});
});

test.each([
	["for i in 1 2 3; do git commit -q --allow-empty -m step; done && git bisect start --no-checkout HEAD HEAD~3", "BISECT_LOG"],
	["git bisect start --no-checkout && rm .git/BISECT_LOG", "BISECT_START"],
	["cp .git/index .git/index.lock && echo staged > t && GIT_INDEX_FILE=.git/index.lock git add t && rm t", ".git/index.lock"],
	["git update-ref MERGE_AUTOSTASH HEAD", "MERGE_AUTOSTASH"],
	["git update-ref NOTES_MERGE_PARTIAL HEAD", "NOTES_MERGE_PARTIAL"],
	["git commit-tree 'HEAD^{tree}' -p HEAD -m draft > .git/refs/heads/draft.lock", ".git/refs/heads/draft.lock"],
	["git switch -q --detach && git commit-tree 'HEAD^{tree}' -p HEAD -m draft > .git/HEAD.lock", ".git/HEAD.lock"],
	["git tag draft \"$(echo only | git hash-object -w --stdin)\"", "tag"],
	["blob=$(echo only | git hash-object -w --stdin) && tree=$(printf '100644 blob %s\\tnote\\n' \"$blob\" | git mktree) && git tag -am draft draft \"$tree\"", "tag"],
	["mkdir .git/reftable && echo table > .git/reftable/tables.list.lock", ".git/reftable/tables.list.lock"],
	["git notes --ref=draft add -m kept && git pack-refs --all", "refs/notes/draft"],
	["echo draft > .git/NOTES_EDITMSG", "NOTES_EDITMSG"],
	["echo pending > draft && git add -N draft && mkdir -p .git/info && echo draft >> .git/info/exclude", "git add -N"],
	["echo draft > .gitignore && echo pending > draft && cp .git/index .git/index.lock && GIT_INDEX_FILE=.git/index.lock git add -f -N draft", ".git/index.lock"],
	["a=$(echo before | git hash-object -w --stdin) && b=$(echo kept | git hash-object -w --stdin) && git replace \"$a\" \"$b\"", "refs/replace/"],
])("a confirmed purge keeps a Git ref or lock outside the snapshot (%s)", async (command, marker) => {
	await fixture(async ({ root, folder, container }) => {
		await project(root, folder);
		const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived() {} } });
		expect(await set.env(folder, 1).exec(command, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		await set.idle(1);
		expect((await set.teardown(1, { action: "purge", unchanged: async () => true })).kept).toContain(marker);
		expect(await readFile(join(root, "..", "vm"), "utf8")).toBe("stopped\n");
		await set.close();
	});
});

for (const flag of ["--skip-worktree", "--assume-unchanged"]) {
	test.each(["index", "index.lock"])("cleanup keeps an ignored addition hidden by " + flag + " in %s", async source => {
		await fixture(async ({ root, folder, container }) => {
			const { git } = await project(root, folder);
			await writeFile(join(folder, ".gitignore"), "unsent\n");
			git(folder, "add", ".gitignore");
			git(folder, "commit", "-qm", "ignore local drafts");
			const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived() {} } });
			const prepare = source === "index" ? "" : "cp .git/index .git/index.lock && export GIT_INDEX_FILE=.git/index.lock && ";
			const command = `${prepare}echo private > unsent && git add -f -N unsent && git update-index ${flag} unsent`;
			expect(await set.env(folder, 1).exec(command, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
			await set.idle(1);
			for (const action of ["prune", "purge"] as const) {
				const result = await set.teardown(1, { action, unchanged: async () => true });
				expect(result.kept).toContain(source === "index" ? "git add -N" : "index.lock");
				expect(await readFile(join(folder, "unsent"), "utf8")).toBe("private\n");
			}
			expect(await set.teardown(1)).toEqual({});
			expect(git(folder, "show", "refs/neuve/snapshots/" + agentName("c", 1, folder) + ":unsent")).toBe("private");
			await set.close();
		});
	});
}

test("a stopped sandbox can drop empty and redundant locks without losing a tracked addition", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived() {} } });
		const env = set.env(folder, 1);
		const locks = "touch .git/refs/heads/empty.lock .git/HEAD.lock && echo gc > .git/gc.log.lock && cp .git/index .git/index.lock";
		expect(await env.exec(locks, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		await set.idle(1);
		expect(await set.teardown(1, { action: "prune", unchanged: async () => true })).toEqual({});
		await rm(join(folder, ".git/index.lock"));
		const pending = "echo work > draft && echo prepared > next && echo staged > forced && echo ignored > cache && git add -N draft && mkdir -p .git/info && printf 'draft\\nnext\\ncache\\nforced\\n' >> .git/info/exclude && cp .git/index .git/index.lock && GIT_INDEX_FILE=.git/index.lock git add -f -N next && GIT_INDEX_FILE=.git/index.lock git add -f forced && git rev-parse HEAD > .git/HEAD.lock && git rev-parse HEAD > .git/refs/heads/saved.lock";
		expect(await env.exec(pending, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		expect(await set.teardown(1)).toEqual({});
		const ref = `refs/neuve/snapshots/${agentName("c", 1, folder)}`;
		expect(git(folder, "show", ref + ":draft")).toBe("work");
		expect(git(folder, "show", ref + ":next")).toBe("prepared");
		expect(git(folder, "show", ref + ":forced")).toBe("staged");
		expect(git(folder, "ls-tree", "--name-only", ref, "cache")).toBe("");
		await set.close();
	});
});

test("a shallow checkout can discard prefetch refs but keeps an unpushed branch", async () => {
	await fixture(async ({ root, folder }) => {
		const { git } = await project(root, folder);
		git(folder, "branch", "older");
		git(folder, "commit", "-qm", "next", "--allow-empty");
		const copy = join(root, "shallow");
		git(folder, "clone", "-q", "--depth=1", pathToFileURL(folder).href, copy);
		git(copy, "update-ref", "refs/prefetch/remotes/origin/main", "HEAD");
		git(copy, "-c", "user.name=Agent", "-c", "user.email=agent@isolate.invalid", "tag", "-am", "release", "published", "HEAD");
		const snapshot = () => Bun.spawnSync(["sh", "-c", snapshotScript(true), "snapshot", copy, join(folder, ".git")]);
		expect(snapshot().exitCode).toBe(0);
		const tip = git(copy, "-c", "user.name=Agent", "-c", "user.email=agent@isolate.invalid", "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "private");
		git(copy, "branch", "draft", tip);
		expect(snapshot().stderr.toString()).toContain("commits on another branch");
		git(copy, "branch", "-D", "draft");
		git(copy, "-c", "user.name=Agent", "-c", "user.email=agent@isolate.invalid", "tag", "-am", "private", "unpublished", tip);
		expect(snapshot().stderr.toString()).toContain("commits on another branch");
	});
});

test("teardown keeps an isolate whose work only its own repository holds, and says why", async () => {
	const cases = [
		...["--assume-unchanged", "--skip-worktree"].map(flag => [
			`echo staged > draft && git add draft && git update-index ${flag} draft && echo later > draft`,
			"has staged changes a snapshot would lose. Commit them or back them up outside the sandbox before unstaging and retrying",
		]),
		["echo old > tool && git add -f tool && rm tool && mkdir tool && echo saved > tool/index", "has staged changes a snapshot would lose. Commit them or back them up outside the sandbox before unstaging and retrying"],
		["echo kept > draft && git add draft && echo later > draft && echo draft > .gitignore", "has staged changes a snapshot would lose. Commit them or back them up outside the sandbox before unstaging and retrying"],
		["echo kept > t && git add t && git commit -q -m t && git rm -q --cached t", "has a file staged for removal that is still on disk"],
		["echo kept > t && git add t && git stash -q", "has a stash"],
		["git checkout -q -b side && git commit -q --allow-empty -m side && git checkout -q main", "has commits on another branch, tag or private ref that the host's repository does not hold"],
		["git init -q -b main ../other && git -C ../other -c user.name=Other -c user.email=other@isolate.invalid commit -q --allow-empty -m other && git remote add other ../other && git fetch -q other && git branch -q side other/main", "has commits on another branch, tag or private ref that the host's repository does not hold"],
		["git tag kept \"$(git commit-tree 'HEAD^{tree}' -p HEAD -m kept)\"", "has commits on another branch, tag or private ref that the host's repository does not hold"],
		["mkdir tracked && echo file > tracked/note && git add tracked && git commit -qm tracked && git init -q tracked && git -C tracked -c user.name=Agent -c user.email=agent@isolate.invalid commit --allow-empty -qm hidden", "holds a submodule or nested repository with its own files at tracked"],
		["echo tmp/ > .gitignore && git add .gitignore && git commit -qm ignore && git init -q -b main tmp/r && git -C tmp/r -c user.name=Agent -c user.email=agent@isolate.invalid commit -q --allow-empty -m own", "holds a repository in an ignored folder at tmp/r"],
		["printf '%s\\n' -odd/ > .gitignore && git add .gitignore && git commit -qm ignore && git init -q -b main ./-odd/r && git -C ./-odd/r -c user.name=Agent -c user.email=agent@isolate.invalid commit -q --allow-empty -m own", "holds a repository in an ignored folder at -odd/r"],
	];
	for (const [command, why] of cases) {
		await fixture(async ({ root, folder, container }) => {
			const { git } = await project(root, folder);
			const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived() {} } });
			expect(await set.env(folder, 1).exec(command!, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });

			expect(await set.teardown(1)).toEqual({ kept: `Its clone of ${folder} ${why}.` });
			expect(await readFile(join(root, "..", "vm"), "utf8")).toBe("stopped\n");
			expect(git(folder, "for-each-ref", "--format=%(refname)", "refs/neuve/snapshots")).toBe("");
			await set.close();
		});
	}
});

test.each(["amended", "missing reflog", "inaccessible outbox", "chat ref", "head", "descendant", "host branch", "seeded", "forwarded", "absent", "plan lane"])("teardown protects queued work outside the lane snapshot (%s)", async scenario => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const lanes = { lanes: join(root, "lanes"), name: "channel" };
		const { path, branch } = lanePlace(lanes, scenario === "plan lane" ? "build-part" : "chat-1");
		const remote = join(root, "origin.git");
		const ref = "refs/heads/" + branch;
		const tracking = "refs/remotes/origin/" + branch;
		git(folder, "init", "-q", "--bare", remote);
		git(folder, "remote", "add", "origin", remote);
		git(folder, "branch", branch);
		if (scenario === "seeded") {
			git(folder, "commit", "-q", "--allow-empty", "-m", "published");
			git(folder, "push", "-q", "origin", "HEAD:" + ref);
		}
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: {
			async arrived(arrival) { await bringIn(folder, "c", arrival); },
			outbox: outbox => forwardOutbox({ ...outbox, project: folder, channel: "c", lanes, log, holder: async () => 1 }),
		} });
		try {
			const command = scenario === "forwarded" ? "git commit -qm sent --allow-empty && git push" : "true";
			expect(await set.env(path, 1).exec(command, {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
			const outbox = join(path, ".git", "neuve-outbox");
			if (scenario === "absent") {
				await rename(outbox, join(root, "absent"));
				expect(await set.teardown(1)).toEqual({});
				return;
			}
			if (scenario !== "seeded" && scenario !== "forwarded") {
				// Stop after a real guest push, before the host reads the outbox.
				git(path, "commit", "-q", "--allow-empty", "-m", "pending");
				git(path, "push", "-q");
			}
			const tip = git(outbox, "rev-parse", ref);
			expect(git(path, "rev-parse", tracking)).toBe(tip);
			if (scenario === "missing reflog") await rm(join(outbox, "logs", ref));
			if (scenario === "chat ref" || scenario === "host branch") {
				const held = scenario === "chat ref" ? set.ref(1, path) : "refs/heads/held";
				git(folder, "fetch", "-q", "--no-tags", "--no-write-fetch-head", path, "+HEAD:" + held);
			}
			if (scenario !== "head") git(path, "commit", "-q", "--allow-empty", ...(scenario === "descendant" ? [] : ["--amend"]), "-m", "current");
			const head = git(path, "rev-parse", "HEAD");
			const before = git(remote, "for-each-ref");
			if (scenario === "seeded" || scenario === "forwarded") expect(git(folder, "rev-parse", tracking)).toBe(tip);
			else expect(before).toBe("");
			if (scenario === "inaccessible outbox") {
				const directory = join(outbox, "refs", "heads", lanes.name);
				const prior = (await stat(directory)).mode;
				for (const mode of process.getuid?.() === 0 ? [] : [0o300, 0, 0o400]) {
					await chmod(directory, mode);
					try {
						expect(await set.teardown(1), mode.toString(8)).toEqual({ kept: expect.stringContaining("could not check its queued push") });
						expect(await readFile(join(root, "..", "vm"), "utf8")).toBe("stopped\n");
						expect(git(folder, "for-each-ref", "refs/neuve/snapshots")).toBe("");
					} finally {
						await chmod(directory, prior);
					}
				}
				await rename(outbox, join(root, "pending"));
				await symlink(join(root, "missing"), outbox);
				expect((await set.teardown(1)).kept).toContain("could not check its queued push");
				await rm(outbox);
				await rename(join(root, "pending"), outbox);
			}
			const result = await set.teardown(1);
			expect(git(remote, "for-each-ref")).toBe(before);
			if (scenario === "amended" || scenario === "missing reflog" || scenario === "inaccessible outbox" || scenario === "chat ref") {
				expect(result).toMatchObject({ kept: expect.stringContaining("queued push") });
				expect(git(outbox, "rev-parse", ref)).toBe(tip);
				expect(git(path, "rev-parse", "HEAD")).toBe(head);
				expect(await readdir(join(root, "clones"))).not.toEqual([]);
				if (scenario === "amended" || scenario === "missing reflog") {
					const recovered = "neuve-recovered-" + tip;
					let output = "";
					const env = set.env(path, 1);
					const read = await env.exec("git status --short", { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT);
					expect(read).toMatchObject({ ok: true, value: { exitCode: 0 } });
					expect(await set.teardown(1)).toMatchObject({ kept: expect.stringContaining("another branch") });
					for (const action of ["prune", "purge"] as const) {
						const cleanup = await set.teardown(1, { action, unchanged: async () => true });
						expect(cleanup.kept).toContain("another branch");
					}
					expect(output).toContain(recovered);
					expect(git(path, "rev-parse", recovered)).toBe(tip);
					expect(git(path, "rev-parse", "HEAD")).toBe(head);
					expect(git(remote, "for-each-ref")).toBe(before);
					const merged = await set.env(path, 1).exec("git merge --no-edit " + recovered, {}, BACKGROUND_CONTEXT);
					expect(merged).toMatchObject({ ok: true, value: { exitCode: 0 } });
					expect(await set.teardown(1)).toEqual({});
					const saved = git(folder, "for-each-ref", "--format=%(refname)", "refs/neuve/snapshots");
					expect(git(folder, "rev-parse", saved + "^^2")).toBe(tip);
					expect(git(remote, "for-each-ref")).toBe(before);
				}
			} else {
				expect(result).toEqual({});
				const saved = git(folder, "for-each-ref", "--format=%(refname)", "refs/neuve/snapshots");
				expect(git(folder, "rev-parse", saved + "^")).toBe(head);
				if (scenario === "descendant") expect(git(folder, "rev-parse", saved + "^^")).toBe(tip);
			}
		} finally {
			await set.close();
		}
	});
});

test("a side branch's commits that only the chat's own ref in the mirror holds, as after a failed last push, keep the isolate", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git, mirror } = await project(root, folder);
		const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived() {} } });
		const env = set.env(folder, 1);
		expect((await env.exec("git checkout -q -b side && git commit -q --allow-empty -m side", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		const ref = `refs/neuve/agents/${agentName("c", 1, folder)}`;
		const side = git(mirror, "rev-parse", ref);
		expect((await env.exec("git checkout -q main", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		git(mirror, "update-ref", ref, side);

		expect(await set.teardown(1)).toEqual({ kept: `Its clone of ${folder} has commits on another branch, tag or private ref that the host's repository does not hold.` });
		expect(git(mirror, "rev-parse", ref)).toBe(side);
		await set.close();
	});
});

test("teardown leaves nothing of a clone whose other branches the host's repository holds and whose ignored folders hold no repository", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		git(folder, "branch", "kept");
		const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived() {} } });
		const command = "echo node_modules/ > .gitignore && mkdir -p node_modules/a && echo x > node_modules/a/index.js && chmod 000 node_modules/a/index.js && git branch -q copy kept && git checkout -q -b merged && git commit -q --allow-empty -m merged && git checkout -q main && git merge -q --ff-only merged && git for-each-ref --format='%(refname)' refs/heads refs/tags";
		let output = "";
		expect((await set.env(folder, 1).exec(command, { onOutput: (text) => { output += text; } }, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect(output.trim().split("\n")).toEqual(["refs/heads/copy", "refs/heads/kept", "refs/heads/main", "refs/heads/merged"]);

		expect(await set.teardown(1)).toEqual({});
		await set.close();
	});
});

test("the notice for a snapshot left behind is said again after the worker restarts", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const ref = `refs/neuve/snapshots/${lane.branch}`;
		const make = () => isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		const first = make();
		expect((await first.env(lane.path, 1).exec("echo draft > notes.txt", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect(await first.teardown(1)).toEqual({});
		git(folder, "update-ref", `refs/heads/${lane.branch}`, git(folder, "commit-tree", `${lane.branch}^{tree}`, "-p", lane.branch, "-m", "newer"));
		await rm(lane.path, { recursive: true });
		expect((await first.env(lane.path, 1).exists(lane.path, BACKGROUND_CONTEXT)).ok).toBe(true);
		await first.close();

		const restarted = make();
		let output = "";
		expect((await restarted.env(lane.path, 1).exec("ls", { onOutput: (text) => { output += text; } }, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect(output).toContain(`It waits at ${ref} in the project's repository.`);
		await restarted.close();
	});
});

test("after a worker restarts, a clone restored from a snapshot whose ref a stopped restore left is not told the snapshot was left behind, though commits came after it", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const ref = `refs/neuve/snapshots/${lane.branch}`;
		const make = () => isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		const first = make();
		expect((await first.env(lane.path, 1).exec("echo draft > notes.txt", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect(await first.teardown(1)).toEqual({});
		const snapshot = git(folder, "rev-parse", ref);
		await rm(lane.path, { recursive: true });
		expect((await first.env(lane.path, 1).exists(lane.path, BACKGROUND_CONTEXT)).ok).toBe(true);
		git(folder, "update-ref", ref, snapshot, "");
		git(lane.path, "commit", "-q", "--allow-empty", "-m", "newer");
		await first.close();

		const restarted = make();
		let output = "";
		expect((await restarted.env(lane.path, 1).exec("cat notes.txt", { onOutput: (text) => { output += text; } }, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect(output).toBe("draft\n");
		await restarted.close();
	});
});

test("a teardown kept for one folder leaves no snapshot ref of another, so the next teardown saves that folder's newer work", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const [first, second] = [lanePlace(lanes, "build-a"), lanePlace(lanes, "build-b")];
		for (const lane of [first, second]) git(folder, "branch", lane.branch);
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		expect((await set.env(first.path, 1).exec("echo draft > notes.txt", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect((await set.env(second.path, 1).exec("git init -q -b main vendor && git -C vendor -c user.name=Agent -c user.email=agent@isolate.invalid commit -q --allow-empty -m own && echo own > vendor/notes.txt", {}, BACKGROUND_CONTEXT)).ok).toBe(true);

		expect((await set.teardown(1)).kept).toBe(`Its clone of ${second.path} holds a submodule or nested repository with its own files at vendor.`);
		expect(git(folder, "for-each-ref", "--format=%(refname)", "refs/neuve/snapshots")).toBe("");

		expect((await set.env(second.path, 1).exec("rm -rf vendor", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect((await set.env(first.path, 1).exec("echo later > notes.txt", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect(await set.teardown(1)).toEqual({});
		expect(git(folder, "show", `refs/neuve/snapshots/${first.branch}:notes.txt`)).toBe("later");
		await set.close();
	});
});

test("a snapshot ref left by a restore that stopped before deleting it is replaced by the clone's next teardown", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const ref = `refs/neuve/snapshots/${lane.branch}`;
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		const env = set.env(lane.path, 1);
		expect((await env.exec("echo draft > notes.txt", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect(await set.teardown(1)).toEqual({});
		const first = git(folder, "rev-parse", ref);
		await rm(lane.path, { recursive: true });
		expect((await env.exec("echo more >> notes.txt", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		git(folder, "update-ref", ref, first, "");

		expect(await set.teardown(1)).toEqual({});
		expect(git(folder, "rev-parse", ref)).not.toBe(first);
		expect(git(folder, "show", `${ref}:notes.txt`)).toBe("draft\nmore");
		await set.close();
	});
});

// Git can report success when it couldn't search a tracked directory or enumerate refs.
const hidden = 'git branch private/side "$(git commit-tree HEAD^{tree} -p HEAD -m hidden)"';
const nested = "git init -q -b main nested && git -C nested -c user.name=Agent -c user.email=agent@isolate.invalid commit --allow-empty -qm hidden";
for (const [work, command, paths, saved] of [
	["clones and drafts", "mkdir drafts cache && echo saved > drafts/notes && echo cache/ > .gitignore && echo private > .git/info/exclude && echo secret > private", [
		[".", 0], ["..", 0], ["drafts", 0], ["cache", 0], ["drafts/notes", 0], [".git/info/exclude", 0],
	], ["drafts/notes", "saved"]],
	["tracked work", "mkdir tracked && echo old > tracked/note && git add tracked && git commit -qm tracked && echo edited > tracked/note", [
		["tracked", 0o644], ["tracked/note", 0], [".git/index", 0],
	], ["tracked/note", "edited"]],
	["a stash", "echo stash > note && git add note && git stash -q", [[".git/refs/stash", 0]]],
	["a linked worktree", "git worktree add -q --detach ../linked HEAD && echo draft > ../linked/note", [[".git/worktrees", 0], [".git/worktrees/linked", 0]]],
	["an unpushed branch", hidden, [[".git/refs/heads/private/side", 0], [".git/refs/heads/private", 0], [".git/refs/heads/private", 0o644]]],
	["packed refs", `${hidden} && git pack-refs --all --prune`, [[".git/packed-refs", 0]]],
	["a tag", 'git tag hidden "$(git commit-tree HEAD^{tree} -p HEAD -m hidden)"', [[".git/refs/tags/hidden", 0]]],
	["a new nested repository", nested, [["nested/.git", 0], ["nested/.git/HEAD", 0], ["nested/.git/refs", 0], ["nested/.git/objects", 0]]],
	["a recorded nested repository", `${nested} && git add nested && git commit -qm nested && echo edited > nested/note`, [
		["nested", 0], ["nested", 0o644], ["nested/.git", 0],
	]],
	["an ignored repository", "echo cache/ > .gitignore && git init -q cache/repo && echo edited > cache/repo/note", [["cache/repo", 0], ["cache", 0o644]]],
] as const) test.skipIf(process.getuid?.() === 0)(`teardown retains the VM when it cannot read ${work}`, async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		const result = await set.env(lane.path, 1).exec(command, {}, BACKGROUND_CONTEXT);
		expect(result).toMatchObject({ ok: true, value: { exitCode: 0 } });
		await set.idle(1);
		for (const [path, mode] of paths) {
			const target = join(lane.path, path);
			const prior = (await stat(target)).mode;
			await chmod(target, mode);
			try {
				expect((await set.teardown(1)).kept, `${path} at mode ${mode.toString(8)}`).toContain(lane.path);
				expect(await readFile(join(root, "..", "vm"), "utf8")).toBe("stopped\n");
				expect(git(folder, "for-each-ref", "refs/neuve/snapshots")).toBe("");
			} finally {
				await chmod(target, prior);
			}
		}
		if (saved) {
			expect(await set.teardown(1)).toEqual({});
			const ref = `refs/neuve/snapshots/${lane.branch}`;
			expect(git(folder, "show", `${ref}:${saved[0]}`)).toBe(saved[1]);
			expect(git(folder, "ls-tree", ref, "--", "private")).toBe("");
		}
		await set.close();
	});
});

test("teardown can skip a listed clone that never landed on disk", async () => {
	await fixture(async ({ root, folder, container }) => {
		await project(root, folder);
		await writeFile(join(root, "..", "vm"), "stopped\n");
		await mkdir(join(root, "clones"));
		await writeFile(join(root, "clones", isolateName("c", 1)), join(folder, "missing") + "\0");
		expect(await teardown({ root, channel: "c", project: folder, chat: 1, container, log })).toEqual({});
	});
});

test("a failed last send from the project keeps its edited submodule when the host still has the mirror", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git, mirror } = await project(root, folder);
		submodule(git, folder);
		const options = { root, channel: "c", project: folder, container, log };
		const set = isolates({ ...options, door: { async arrived(event) { await bringIn(folder, "c", event); } } });
		const refs = chatRefs("c", 1, folder);
		expect(await set.env(folder, 1).exec("echo sent > note && echo draft > graph/work.txt", {}, BACKGROUND_CONTEXT)).toMatchObject({ ok: true, value: { exitCode: 0 } });
		process.env.HANG = "lost";
		await set.idle(1);
		await set.close();
		expect(git(folder, "for-each-ref", refs.work)).toBe("");
		expect(git(mirror, "show", refs.work + ":note")).toBe("sent");
		for (const left of [true, "legacy"] as const) {
			const kept = await teardownChannel({ ...options, absent: true, abandon: true, left });
			expect(kept.get(1)).toContain("submodule");
			expect(await readFile(join(root, "clones", isolateName("c", 1)), "utf8")).toContain(folder);
		}
		process.env.HANG = "";
		expect(await teardownChannel(options)).toEqual(new Map());
		const ref = `refs/neuve/snapshots/${agentName("c", 1, folder)}`;
		expect(git(join(folder, ".git", "modules", "graph"), "show", ref + ":work.txt")).toBe("draft");
		expect(git(folder, "show", ref + ":note")).toBe("sent");
	});
});

test("an edited submodule keeps its chat when the drive vanishes before idle", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		submodule(git, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const options = { root, channel: "c", project: folder, lanes, container, log };
		const set = isolates({ ...options, door: { async arrived(event) { await bringIn(folder, "c", event); } } });
		expect((await set.env(lane.path, 1).exec("echo draft > graph/work.txt", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		process.env.HANG = "lost";
		await set.idle(1);
		await set.close();
		for (const left of [false, true]) {
			const kept = await teardownChannel({ ...options, container: { store: join(root, "unmounted") }, absent: true, abandon: true, left });
			expect(kept.get(1)).toContain("submodule");
		}
		expect(await readFile(join(root, "clones", isolateName("c", 1)), "utf8")).toContain(lane.path);
		process.env.HANG = "";
		expect(await teardownChannel(options)).toEqual(new Map());
		expect(git(join(folder, ".git", "modules", "graph"), "show", `refs/neuve/snapshots/${lane.branch}:work.txt`)).toBe("draft");
	});
});

test("a budget refusal before cloning can be cleaned up once the engine accepts removal", async () => {
	await fixture(async ({ root, folder, container, calls }) => {
		await project(root, folder);
		const options = { root, channel: "c", project: folder, container, log };
		const set = isolates({ ...options, async checkStorage(created) { if (created) throw new Error("Budget exceeded"); } });
		process.env.HANG = "delete";
		expect((await set.env(folder, 1).exec("false", {}, BACKGROUND_CONTEXT)).ok).toBe(false);
		await set.close();
		expect(await calls()).toContain("delete");
		expect(await calls()).not.toContain("exec");
		process.env.HANG = "";
		expect(await teardownChannel(options)).toEqual(new Map());
		expect(existsSync(join(root, "..", "vm"))).toBe(false);
	});
});

test.each(["before idle", "after refused cleanup", "after older cleanup"])("a lost drive does not strand a read-only turn (%s)", async loss => {
	await fixture(async ({ root, folder, container }) => {
		const { git, mirror } = await project(root, folder);
		const options = { root, channel: "c", project: folder, container, log };
		const set = isolates({ ...options, door: { async arrived(event) { await bringIn(folder, "c", event); } } });
		const env = set.env(folder, 1);
		const refs = chatRefs("c", 1, folder);
		if (loss === "after refused cleanup") {
			await writeFile(join(folder, "README.md"), "hello");
			git(folder, "add", "README.md");
			git(folder, "commit", "-qm", "base");
			expect((await env.readTextFile(join(folder, "README.md"), BACKGROUND_CONTEXT)).ok).toBe(true);
		} else {
			expect((await env.exec("ls", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
			if (loss === "before idle") process.env.HANG = "lost";
			await set.idle(1);
		}
		await set.close();
		if (loss === "before idle") {
			expect(git(folder, "for-each-ref", refs.work)).toBe("");
		} else {
			process.env.HANG = "delete";
			await expect(teardown({ ...options, chat: 1 })).rejects.toThrow("container delete failed");
			if (loss === "after older cleanup") {
				// An actual empty commit must survive even when it has the same tree and parent as a teardown snapshot.
				const empty = git(mirror, "-c", "user.name=Agent", "-c", "user.email=agent@test.invalid", "commit-tree", `${refs.head}^{tree}`, "-p", refs.head, "-m", "intentional");
				git(mirror, "update-ref", refs.head, empty);
				expect((await teardownChannel({ ...options, absent: true, abandon: true })).get(1)).toContain("reached the host");
				expect(git(mirror, "rev-parse", refs.head)).toBe(empty);
				// Earlier guests sent the teardown snapshot to their commit ref.
				git(mirror, "update-ref", refs.head, refs.work);
			}
		}
		expect(git(mirror, "rev-parse", `${refs.work}^{tree}`)).toBe(git(folder, "rev-parse", "HEAD^{tree}"));
		expect(await teardownChannel({ ...options, absent: true, abandon: true })).toEqual(new Map());
		expect(git(folder, "for-each-ref", "refs/neuve/snapshots")).toBe("");
		expect(git(mirror, "for-each-ref", refs.head, refs.work)).toBe("");
	});
});

test.each(["second save", "delete", "lost-delete-reply", "offline"])("an interrupted cleanup preserves edits and retires a discarded draft (%s)", async failure => {
	await fixture(async ({ root, folder, container }) => {
		const { git, mirror } = await project(root, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const first = lanePlace(lanes, "build-a"), second = lanePlace(lanes, "build-b");
		const options = { root, channel: "c", project: folder, lanes, container, log };
		const set = isolates({ ...options, door: { async arrived({ ref }) { git(folder, "fetch", "-q", mirror, `+${ref}:${ref}`); } } });
		for (const lane of [first, second]) {
			git(folder, "branch", lane.branch);
			expect((await set.env(lane.path, 1).exec("echo sent > notes.txt", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		}
		await set.close();
		expect((await teardown({ ...options, chat: 1, absent: true })).saved).toBe(true);
		const ref = `refs/neuve/snapshots/${first.branch}`, other = `refs/neuve/snapshots/${second.branch}`;
		const sent = git(folder, "rev-parse", ref), earlier = git(folder, "rev-parse", other);
		await writeFile(join(first.path, "notes.txt"), "unsent");
		if (failure === "second save") {
			git(folder, "update-ref", other, "HEAD");
			expect((await teardown({ ...options, chat: 1 })).kept).toContain("earlier snapshot");
			git(folder, "update-ref", other, earlier, "HEAD");
			await rm(join(second.path, "notes.txt"));
		} else {
			await rm(join(second.path, "notes.txt"));
			process.env.HANG = failure;
			await expect(teardown({ ...options, chat: 1 })).rejects.toThrow("container delete failed");
			process.env.HANG = "";
		}
		if (failure === "second save" || failure === "delete") {
			expect(git(folder, "rev-parse", ref)).toBe(sent);
			expect(git(folder, "rev-parse", other)).toBe(earlier);
		} else {
			expect(git(folder, "show", `${ref}:notes.txt`)).toBe("unsent");
		}
		if (failure !== "lost-delete-reply") await writeFile(join(first.path, "notes.txt"), "later");
		expect(await teardown({ ...options, chat: 1 })).toEqual({});
		expect(git(folder, "show", `${ref}:notes.txt`)).toBe(failure === "lost-delete-reply" ? "unsent" : "later");
		expect(git(folder, "for-each-ref", other)).toBe("");
	});
});

test("a teardown that fails after starting a stopped VM stops it again", async () => {
	await fixture(async ({ root, folder, container }) => {
		await project(root, folder);
		const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived() {} } });
		expect((await set.env(folder, 1).exec("true", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		await set.idle(1);
		expect(await readFile(join(root, "..", "vm"), "utf8")).toBe("stopped\n");
		process.env.HANG = "delete";

		await expect(teardown({ root, channel: "c", project: folder, chat: 1, container, log })).rejects.toThrow("the VM is busy");
		expect(await readFile(join(root, "..", "vm"), "utf8")).toBe("stopped\n");
		await set.close();
	});
});

test("a snapshot left behind by newer commits on its branch is kept, and the first shell call each time the isolate starts says where", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const ref = `refs/neuve/snapshots/${lane.branch}`;
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		const env = set.env(lane.path, 1);
		expect((await env.exec("echo draft > notes.txt", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect(await set.teardown(1)).toEqual({});
		const snapshot = git(folder, "rev-parse", ref);
		git(folder, "update-ref", `refs/heads/${lane.branch}`, git(folder, "commit-tree", `${lane.branch}^{tree}`, "-p", lane.branch, "-m", "newer"));
		await rm(lane.path, { recursive: true });

		let output = "";
		expect((await env.exec("ls", { onOutput: (text) => { output += text; } }, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect(output).toContain(`The work saved when an isolate of this folder was last torn down was not restored here, because ${lane.branch} has moved on since. It waits at ${ref} in the project's repository.`);
		expect(output).not.toContain("notes.txt");
		expect(git(folder, "rev-parse", ref)).toBe(snapshot);
		output = "";
		expect((await env.exec("true", { onOutput: (text) => { output += text; } }, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect(output).toBe("");
		await set.idle(1);
		expect((await env.exec("true", { onOutput: (text) => { output += text; } }, BACKGROUND_CONTEXT)).ok).toBe(true);
		expect(output).toContain(`It waits at ${ref} in the project's repository.`);
		await set.close();
	});
});

test("a folder whose path holds a newline is saved, not taken for two folders that are gone", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const lanes = { lanes: join(folder, "..", "la\nnes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		expect((await set.env(lane.path, 1).exec("echo draft > notes.txt", {}, BACKGROUND_CONTEXT)).ok).toBe(true);

		expect(await set.teardown(1)).toEqual({});
		expect(git(folder, "show", `refs/neuve/snapshots/${lane.branch}:notes.txt`)).toBe("draft");
		await set.close();
	});
});

test("a VM whose folders the host never listed is kept, not deleted with its work", async () => {
	await fixture(async ({ root, folder, container }) => {
		await project(root, folder);
		await writeFile(join(root, "..", "vm"), "stopped\n");
		expect(await teardown({ root, channel: "c", project: folder, chat: 1, container, log })).toEqual({
			kept: "The host has no list of the folders cloned into it, so their work can't be saved.",
		});
		expect(await readFile(join(root, "..", "vm"), "utf8")).toBe("stopped\n");
	});
});

test("a lane's commits that never landed leave in a snapshot even when nothing is uncommitted", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		expect((await set.env(lane.path, 1).exec("git commit -q --allow-empty -m unlanded", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		const head = git(lane.path, "rev-parse", "HEAD");

		expect(await set.teardown(1)).toEqual({});
		const snapshot = git(folder, "rev-parse", `refs/neuve/snapshots/${lane.branch}`);
		expect(git(folder, "rev-parse", `${snapshot}^`)).toBe(head);
		expect(git(folder, "rev-parse", `${snapshot}^{tree}`)).toBe(git(folder, "rev-parse", `${head}^{tree}`));
		await set.close();
	});
});

test("archiving tears down a channel's isolates, leaving no snapshot when every commit is on a branch and nothing is uncommitted", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived() {} } });
		expect((await set.env(folder, 1).exec("git status --porcelain", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		await set.close();

		const vm = join(root, "..", "vm");
		const states: string[] = [];
		expect(await teardownChannel({ root, channel: "c", project: folder, container, log,
			admit: async () => {
				states.push((await readFile(vm, "utf8")).trim());
				return { async release() { states.push(await readFile(vm, "utf8").catch(() => "gone")); } };
			},
		})).toEqual(new Map());
		expect(git(folder, "for-each-ref", "--format=%(refname)", "refs/neuve")).toBe("");
		expect(states).toEqual(["stopped", "gone"]);
	});
});

test("a teardown without Apple's container saves what the chat sent and keeps its VM, and the teardown with it back replaces that with the VM's own work and leaves nothing", async () => {
	await fixture(async ({ root, folder, calls, container }) => {
		const { git, mirror } = await project(root, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		// The door brings each arrival into the project, as the channel's worker does.
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived({ ref }) { git(folder, "fetch", "-q", mirror, `+${ref}:${ref}`); } } });
		expect((await set.env(lane.path, 1).exec("git commit -q --allow-empty -m unlanded && echo draft > notes.txt", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		const head = git(lane.path, "rev-parse", "HEAD");
		await set.close();
		const asked = (await calls()).length;
		// The channel left its isolates, so the lane's work waits under the chat's own name, apart from the snapshot that archiving the lane's folder leaves under its branch.
		const options = { root, channel: "c", project: folder, lanes, left: true, container, log };
		const ours = `refs/neuve/snapshots/${lane.branch}`;
		git(folder, "update-ref", ours, git(folder, "commit-tree", `${head}^{tree}`, "-p", head, "-m", "the folder's own work"));
		const folders = git(folder, "rev-parse", ours);

		expect(await teardownChannel({ ...options, absent: true })).toEqual(new Map([[1, "Its VM can only be removed with Apple's container, which isn't running."]]));
		expect((await calls()).length).toBe(asked);
		const ref = `refs/neuve/snapshots/${agentName("c", 1, lane.path)}`;
		const sent = git(folder, "rev-parse", ref);
		expect(git(folder, "rev-parse", `${sent}^`)).toBe(head);
		expect(git(folder, "show", `${sent}:notes.txt`)).toBe("draft");
		for (const repository of [folder, mirror]) expect(git(repository, "for-each-ref", "--format=%(refname)", "refs/neuve/agents")).toBe("");
		// The VM's clones start from its own refs in the mirror, which stay with it.
		expect(git(mirror, "for-each-ref", "--format=%(refname)", "refs/neuve/isolates")).not.toBe("");
		expect(await readdir(join(root, "clones"))).toHaveLength(1);
		expect(await readFile(join(root, "..", "vm"), "utf8")).toBe("stopped\n");

		// The VM held an edit it never sent, as when the container stopped during a call.
		await writeFile(join(lane.path, "notes.txt"), "later\n");
		expect(await teardownChannel(options)).toEqual(new Map());
		expect(git(folder, "rev-parse", `${ref}^`)).toBe(head);
		expect(git(folder, "show", `${ref}:notes.txt`)).toBe("later");
		expect(git(folder, "rev-parse", ours)).toBe(folders);
		for (const repository of [folder, mirror]) expect(git(repository, "for-each-ref", "--format=%(refname)", "refs/neuve/agents", "refs/neuve/isolates")).toBe("");
		expect(await readdir(join(root, "clones"))).toEqual([]);
		expect(await readFile(join(root, "..", "vm"), "utf8").catch(() => "gone")).toBe("gone");
	});
});

test("once a channel left its isolates, a teardown saves nothing under the chat's name for work its lane's folder was archived with", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "chat-1");
		git(folder, "branch", lane.branch);
		const set = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
		expect((await set.env(lane.path, 1).exec("git commit -q --allow-empty -m moved && echo draft > notes.txt", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
		await set.close();
		// As leaving moved the commits and the draft to the lane's folder, and archiving it saved them under its branch.
		const head = git(lane.path, "rev-parse", "HEAD");
		git(folder, "fetch", "-q", lane.path, `HEAD:${lane.branch}`);
		git(lane.path, "add", "notes.txt");
		const saved = git(folder, "commit-tree", git(lane.path, "write-tree"), "-p", head, "-m", "the lane's own snapshot");
		git(lane.path, "reset", "-q");
		git(folder, "update-ref", `refs/neuve/snapshots/${lane.branch}`, saved);

		expect(await teardownChannel({ root, channel: "c", project: folder, lanes, left: true, container, log })).toEqual(new Map());
		expect(git(folder, "for-each-ref", "--format=%(refname)", "refs/neuve/snapshots")).toBe(`refs/neuve/snapshots/${lane.branch}`);
		expect(await leftBehind({ root, channel: "c", project: folder })).toEqual(new Map());
	});
});

test("a host that starts stops the VMs of its channel that an earlier host left running", async () => {
	await fixture(async ({ root, folder, calls, container }) => {
		await writeFile(join(root, "..", "vm"), "running\n");
		const set = isolates({ root, channel: "c", project: folder, container, log });
		await set.recover();
		expect(await readFile(join(root, "..", "vm"), "utf8")).toBe("stopped\n");
		expect(await calls()).toEqual(["list", "stop"]);
		await set.recover();
		expect(await calls()).toEqual(["list", "stop", "list"]);
	});
});

// Codex's pre-execution hook reports the chat folder even when its remote process starts elsewhere.
test("the Codex relay checks a different command folder before forwarding the start", async () => {
	await fixture(async ({ root, folder, container }) => {
		const bin = join(root, "bin");
		await mkdir(bin);
		// Record each request before acknowledging it. Closing the socket can stop the relay immediately.
		await writeFile(join(bin, "codex"), String.raw`#!/bin/sh
while IFS= read -r line; do
	printf '%s\n' "$line" >> "$ROOT/forwarded" && printf '%s\n' "$line"
done
`);
		await chmod(join(bin, "codex"), 0o755);
		const other = join(folder, "..", "sibling folder");
		const checked: string[] = [];
		const pending = Promise.withResolvers<void>();
		const stopped = Promise.withResolvers<void>();
		const set = isolates({ root, channel: "c", project: folder, container, log,
			checkCommand: async (chat, lane, command, cwd, call, signal) => {
				expect([chat, lane, cwd, call]).toEqual([1, folder, other, "shell"]);
				checked.push(command);
				if (command === "wait") {
					signal.addEventListener("abort", () => stopped.resolve(), { once: true });
					pending.resolve();
					await stopped.promise;
					return;
				}
				if (command === "error") throw new Error("Permission check unavailable");
				return command === "pwd" ? undefined : "Use the assigned folder.";
			},
		});
		const { url, token } = await set.executor(folder, 1);
		const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } } as unknown as string[]);
		const send = (id: number, cwd: string, command: string, shell = "/bin/bash") => {
			const reply = new Promise<string>(resolve => socket.addEventListener("message", event => resolve(String(event.data)), { once: true }));
			socket.send(JSON.stringify({ id, method: "process/start", params: {
				processId: String(id), cwd, argv: [shell, "-lc", command], metadata: { toolCallId: "shell" },
			} }));
			return reply.then(text => JSON.parse(text));
		};
		try {
			await new Promise(resolve => { socket.onopen = resolve; });
			expect((await send(1, pathToFileURL(folder).href, "pwd")).method).toBe("process/start");
			expect(await send(2, pathToFileURL(other).href, "touch outside")).toMatchObject({
				id: 2, error: { code: -32602, message: "Use the assigned folder." },
			});
			expect((await send(3, "invalid", "pwd")).error.code).toBe(-32602);
			expect((await send(4, pathToFileURL(other).href, "pwd", "unknown")).error.code).toBe(-32602);
			expect((await send(5, pathToFileURL(other).href, "pwd")).method).toBe("process/start");
			expect((await send(6, pathToFileURL(other).href, "error")).error.code).toBe(-32602);
			void send(7, pathToFileURL(other).href, "wait");
			await pending.promise;
			socket.close();
			await stopped.promise;
			expect(checked).toEqual(["touch outside", "pwd", "error", "wait"]);
			const forwarded = (await readFile(join(root, "forwarded"), "utf8")).trim().split("\n");
			expect(forwarded.map(line => JSON.parse(line).id)).toEqual([1, 5]);
		} finally {
			socket.close();
			await set.close();
		}
	});
});

test("Codex's relay requires its token and sends commits when a command exits", async () => {
	await fixture(async ({ root, folder, container }) => {
		await rm(join(folder, ".git"), { recursive: true });
		const commit = (args: string) => `git -c user.name=agent -c user.email=agent@isolate.invalid ${args}`;
		Bun.spawnSync(["sh", "-c", `git init -q -b main && ${commit("commit -q --allow-empty -m first")}`], { cwd: folder });
		// A stand-in execution server: each request runs a command that commits, then says it exited.
		const bin = join(root, "bin");
		await mkdir(bin);
		await writeFile(join(bin, "codex"), `#!/bin/sh\nwhile IFS= read -r line; do\n\tcd "${folder}" && ${commit("commit -q --allow-empty -m relayed")}\n\techo '{"method":"process/exited","params":{"processId":"p","seq":1,"exitCode":0,"sandboxDenied":false}}'\ndone\n`);
		await chmod(join(bin, "codex"), 0o755);
		const arrived: Arrival[] = [];
		const set = isolates({ root, channel: "c", project: folder, container, log, door: { async arrived(arrival) { arrived.push(arrival); } } });
		const { url, token } = await set.executor(folder, 1);
		expect((await fetch(url.replace("ws:", "http:"), { headers: { authorization: "Bearer wrong", upgrade: "websocket" } })).status).toBe(401);
		const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } } as unknown as string[]);
		const received: string[] = [];
		socket.onmessage = (event) => received.push(String(event.data));
		await new Promise((resolve) => { socket.onopen = resolve; });
		socket.send(JSON.stringify({ id: 1, method: "process/start", params: {} }));
		while (received.length === 0) await Bun.sleep(10);
		expect(received).toEqual(['{"method":"process/exited","params":{"processId":"p","seq":1,"exitCode":0,"sandboxDenied":false}}']);
		while (arrived.length === 0) await Bun.sleep(10);
		const head = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: folder }).stdout.toString().trim();
		expect(arrived[0]!.after).toBe(head);
		socket.close();
		await set.close();
	});
});

test("terminating a Codex process before its exit leaves the push notice owed", async () => {
	await fixture(async ({ root, folder, container }) => {
		await project(root, folder);
		const bin = join(root, "bin");
		await mkdir(bin);
		await writeFile(join(bin, "codex"), `#!/bin/sh
while IFS= read -r line; do
	case "$line" in
		*process/start*) echo '{"method":"process/exited","params":{"processId":"p","seq":1,"exitCode":0}}' ;;
		*process/terminate*) echo '{"id":2,"result":{"running":true}}' ;;
	esac
done
`, { mode: 0o755 });
		const arriving = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let reject = true;
		const set = isolates({ root, channel: "c", project: folder, container, log, door: {
			async arrived() {
				if (reject) throw new Error("The project rejected the fetch.");
				arriving.resolve();
				await release.promise;
			},
		} });
		try {
			const env = set.env(folder, 1);
			expect((await env.exec("true", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
			const owed = set.untold(1, () => false);
			expect(owed).toHaveLength(1);
			reject = false;
			const { url, token } = await set.executor(folder, 1);
			const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } } as unknown as string[]);
			const received: string[] = [];
			socket.onmessage = event => received.push(String(event.data));
			await new Promise(resolve => { socket.onopen = resolve; });
			socket.send(JSON.stringify({ id: 1, method: "process/start", params: { processId: "p" } }));
			await arriving.promise;
			socket.send(JSON.stringify({ id: 2, method: "process/terminate", params: { processId: "p" } }));
			while (!received.length) await Bun.sleep(10);
			expect(JSON.parse(received[0]!)).toEqual({ id: 2, result: { running: true } });
			release.resolve();
			while (received.length < 2) await Bun.sleep(10);
			expect(JSON.parse(received[1]!)).toMatchObject({ method: "process/exited", params: { processId: "p", seq: 1 } });
			expect(set.untold(1, () => false)).toEqual(owed);
			let output = "";
			await env.exec("true", { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT);
			expect(output).toContain(owed[0]!.text);
			expect(set.untold(1)).toEqual([]);
		} finally {
			release.resolve();
			await set.close();
		}
	});
});

test.each(["receive", "arrival"] as const)("the Codex relay reports and replays a failed %s in the same command", async (stage) => {
	await fixture(async ({ root, folder, container }) => {
		const { mirror } = await project(root, folder);
		const bin = join(root, "bin");
		await mkdir(bin);
		await writeFile(join(bin, "codex"), `#!/bin/sh
cd "${folder}"
while IFS= read -r line; do
	case "$line" in
		*'"method":"process/read"'*)
			echo '{"id":2,"result":{"chunks":[{"seq":1,"stream":"stdout","chunk":"aGkK"}],"nextSeq":4,"exited":true,"exitCode":0,"closed":true,"failure":null,"sandboxDenied":false}}' ;;
		*)
			git commit -q --allow-empty -m relayed
			echo '{"method":"process/output","params":{"processId":"p","seq":1,"stream":"stdout","chunk":"aGkK"}}'
			echo '{"method":"process/closed","params":{"processId":"p","seq":3}}'
			echo '{"method":"process/exited","params":{"processId":"p","seq":2,"exitCode":0,"sandboxDenied":false}}' ;;
	esac
done
`);
		await chmod(join(bin, "codex"), 0o755);
		const set = isolates({ root, channel: "c", project: folder, container, log, door: {
			async arrived() { throw new Error("The project rejected the fetch."); },
		} });
		try {
			expect((await set.env(folder, 1).exists(folder, BACKGROUND_CONTEXT)).ok).toBe(true);
			if (stage === "receive") await writeFile(join(mirror, "door-hooks"), "");
			const { url, token } = await set.executor(folder, 1);
			const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } } as unknown as string[]);
			const received: string[] = [];
			socket.onmessage = (event) => received.push(String(event.data));
			await new Promise((resolve) => { socket.onopen = resolve; });
			socket.send(JSON.stringify({ id: 1, method: "process/start", params: {} }));
			while (received.length < 3) await Bun.sleep(10);
			const inserted = JSON.parse(received[1]!);
			expect(inserted).toMatchObject({ method: "process/output", params: { processId: "p", seq: 2, stream: "stdout" } });
			expect(Buffer.from(inserted.params.chunk, "base64").toString()).toBe(stage === "receive"
				? "\nYour commits did not reach the host:\nThe door's checks are missing, so it takes no push.\n"
				: "\nYour commits reached the door but were not brought into the host's project:\nThe project rejected the fetch.\n");
			while (received.length < 4) await Bun.sleep(10);
			const first = { seq: 1, stream: "stdout", chunk: "aGkK" };
			expect(received.map((line) => JSON.parse(line))).toEqual([
				{ method: "process/output", params: { processId: "p", ...first } },
				inserted,
				{ method: "process/exited", params: { processId: "p", seq: 3, exitCode: 0, sandboxDenied: false } },
				{ method: "process/closed", params: { processId: "p", seq: 4 } },
			]);
			socket.send(JSON.stringify({ id: 2, method: "process/read", params: { processId: "p", afterSeq: 0 } }));
			while (received.length < 5) await Bun.sleep(10);
			expect(JSON.parse(received[4]!)).toEqual({
				id: 2, result: {
					chunks: [first, { seq: 2, stream: "stdout", chunk: inserted.params.chunk }],
					nextSeq: 5, exited: true, exitCode: 0, closed: true, failure: null, sandboxDenied: false,
				},
			});
			socket.close();
		} finally {
			await set.close();
		}
	});
});

test.each(["late refusal", "refusal then success", "late success then refusal", "consecutive late refusals", "late forward failure", "late forward success", "late forward failure through idle", "late forward failure cleared by a note", "late host refusal cleared by a note", "untold after idle", "a lasting refusal gives one note across turns", "matching full failures after progress", "refusal carried with next progress", "refusal told by proxy before progress"] as const)(
	"the Codex relay keeps push output after its deadline (%s)",
	async (outcome) => {
		await fixture(async ({ root, folder, container }) => {
			const { git } = await project(root, folder);
			const hostRefused = outcome === "late host refusal cleared by a note";
			const forwarding = outcome.startsWith("late forward") || hostRefused;
			const forwardNoted = outcome === "late forward failure cleared by a note" || hostRefused;
			const lateSuccess = outcome === "late success then refusal";
			const repeats = outcome === "consecutive late refusals";
			const previouslyReported = outcome === "a lasting refusal gives one note across turns";
			const matchingFailures = outcome === "matching full failures after progress";
			const proxyTold = outcome === "refusal told by proxy before progress";
			const recovering = outcome === "refusal then success" || repeats;
			const stalled = repeats || matchingFailures ? 3 : 1;
			const stall = join(root, "stall");
			const outboxPath = join(folder, ".git", "neuve-outbox");
			await writeFile(container, STAND_IN.replace('\t\t[ "$1" = codex ]', `		if [ "$7" = HEAD ]; then
			while [ -f "${stall}" ]; do sleep 0.02; done
		fi
		[ "$1" = codex ]`));
			const bin = join(root, "bin");
			await mkdir(bin);
			await writeFile(join(bin, "codex"), `#!/bin/sh
cd "${folder}"
p=0
while IFS= read -r line; do
	p=$((p + 1))
	${hostRefused ? `git push -q ${quote(outboxPath)} HEAD:refs/heads/experiment`
		: lateSuccess ? "git commit -q --allow-empty -m arrived" : forwarding || previouslyReported || matchingFailures ? ":" : `if [ "$p" = 1 ]; then ${HOSTILE} && git add .gitmodules && git commit -qm hostile; ${recovering ? `elif [ "$p" = ${stalled + 1} ]; then git reset --hard -q HEAD^; ` : ""}fi`}
	chunk=aGkK
	${proxyTold ? `if [ "$p" = 2 ]; then
		chunk="$(neuve query --revision HEAD --question status 2>&1 | base64 | tr -d '\\n')"
		: > ${quote(stall)}
	fi` : ":"}
	printf '{"method":"process/output","params":{"processId":"%s","seq":1,"stream":"stdout","chunk":"%s"}}\\n' "$p" "$chunk"
	printf '{"method":"process/exited","params":{"processId":"%s","seq":2,"exitCode":0,"sandboxDenied":false}}\\n' "$p"
done
`, { mode: 0o755 });
			const release = Promise.withResolvers<void>();
			const forwardingStarted = Promise.withResolvers<void>();
			let refusals = 0;
			const remoteFailed = outcome.startsWith("late forward failure");
			const forwardLine = hostRefused ? `Push refused. refs/heads/experiment is not this chat's pushable lane. Its commit is on the local branch neuve-recovered-${git(folder, "rev-parse", "HEAD")}.`
				: remoteFailed ? "The host could not push main to the project's remote." : pushedLine("main");
			const arrivalReasons = ["The project rejected the fetch.", "The project could not update its ref."];
			let arrivals = 0;
			let forwarded = false;
			const history = forwardNoted ? await pushOutcomeSession(root) : undefined;
			const chat = history?.chat ?? ROOT_CONVERSATION_ID;
			const set = isolates({ root, channel: "c", project: folder, container, log: (_, event, fields) => {
				if (event === "isolate.push" && fields?.refused) refusals++;
			}, ...(proxyTold && { neuve: {
				command: ["false"],
				admit: () => undefined,
				reviews: () => [],
				async lane() { return { branch: "main", base: undefined, refs: chatRefs("c", chat, folder) }; },
			} }), door: {
				async arrived(arrival) {
					if (matchingFailures) throw new Error(arrivalReasons[++arrivals === 2 ? 1 : 0]);
					await bringIn(folder, "c", arrival);
				},
				async outbox(outbox) {
					if (forwarded) return [];
					forwarded = true;
					forwardingStarted.resolve();
					await release.promise;
					if (hostRefused) return forwardOutbox({ ...outbox, project: folder, channel: "c", log, holder: async () => chat });
					if (remoteFailed) await outbox.refused?.(forwardLine);
					return [forwardLine];
				},
			} });
			if (history) set.bindPushOutcomes(history.session);
			let closeFeed: (() => Promise<void>) | undefined;
			try {
				const env = set.env(folder, chat);
				expect((await (matchingFailures ? env.exists(folder, BACKGROUND_CONTEXT) : env.exec("true", {}, BACKGROUND_CONTEXT))).ok).toBe(true);
				let firstRefusal = "";
				if (previouslyReported) {
					await env.exec(`${HOSTILE} && git add .gitmodules && git commit -qm hostile`, {
						onOutput: text => { firstRefusal += text; },
					}, BACKGROUND_CONTEXT);
					expect(firstRefusal).toContain("gitmodulesUrl");
					let repeat = "";
					await env.exec("true", { onOutput: text => { repeat += text; } }, BACKGROUND_CONTEXT);
					expect(repeat.trim()).toBe("The commit push failed again.");
				}
				if (forwarding) {
					git(folder, "init", "-q", "--bare", outboxPath);
					if (!hostRefused) git(folder, "push", "-q", outboxPath, "HEAD:refs/heads/main");
				} else await writeFile(stall, "");
				const { url, token } = await set.executor(folder, chat);
				const received: string[] = [];
				const connect = async () => {
					const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } } as unknown as string[]);
					socket.onmessage = (event) => received.push(String(event.data));
					await new Promise((resolve) => { socket.onopen = resolve; });
					return socket;
				};
				let socket = await connect();
				const started = performance.now();
				for (let id = 1; id <= stalled; id++) socket.send(JSON.stringify({ id, method: "process/start", params: { processId: String(id) } }));
				if (forwarding) await forwardingStarted.promise;
				while (received.length < stalled * 3 && performance.now() - started < 3500) await Bun.sleep(10);
				expect(performance.now() - started).toBeGreaterThanOrEqual(1900);
				expect(performance.now() - started).toBeLessThan(3500);
				expect(received).toHaveLength(stalled * 3);
				const [stdout, progress, exit] = received.map((line) => JSON.parse(line)).filter((event) => event.params.processId === "1");
				expect(Buffer.from(stdout.params.chunk, "base64").toString()).toBe("hi\n");
				expect(Buffer.from(progress.params.chunk, "base64").toString()).toBe("\nYour commits are still being sent to the host.\n");
				expect(exit).toMatchObject({ method: "process/exited", params: { processId: "1", seq: 3, exitCode: 0 } });

				if (outcome === "refusal carried with next progress" || proxyTold) {
					await rm(stall);
					while (!set.untold(chat, () => false).length) await Bun.sleep(10);
					const [failure] = set.untold(chat, () => false);
					expect(failure!.text).toContain("gitmodulesUrl");
					if (!proxyTold) await writeFile(stall, "");
					socket.send(JSON.stringify({ id: 2, method: "process/start", params: { processId: "2" } }));
					while (received.length < 6) await Bun.sleep(10);
					if (proxyTold) {
						const proxy = Buffer.from(JSON.parse(received[3]!).params.chunk, "base64").toString();
						expect(proxy).toContain(failure!.text);
						expect(proxy).toContain("The commit push failed again.");
						expect(proxy).toContain("neuve: This chat's HEAD has not reached the host.");
					}
					expect(Buffer.from(JSON.parse(received[4]!).params.chunk, "base64").toString()).toBe(
						(proxyTold ? "" : failure!.text) + "\nYour commits are still being sent to the host.\n",
					);

					const idle = set.idle(chat);
					await rm(stall);
					await idle;
					expect(refusals).toBeGreaterThanOrEqual(proxyTold ? 3 : 2);
					expect(set.untold(chat)).toEqual([]);
					return;
				}

				const retainedSuccess = outcome === "late forward success";
				const takeAfterIdle = outcome === "untold after idle" || outcome === "late forward failure through idle";
				const submitted: unknown[] = [];
				const expectedFailures = matchingFailures
					? arrivalReasons.map((reason) => `\nYour commits reached the door but were not brought into the host's project:\n${reason}\n`)
					: [forwardNoted ? `\n${forwardLine}\n` : firstRefusal];
				let idle: Promise<void> | undefined;
				let notes: ReturnType<typeof pushNotes> | undefined;
				if (previouslyReported || matchingFailures || forwardNoted) {
					notes = pushNotes(set, () => true, log);
					const feed = await notes.feed({
						subscribeCommits: () => () => {},
						conversation: async () => ({ id: chat }),
						snapshot: async () => undefined,
						commit: async () => undefined,
					} as unknown as Harness, async (_conversation, input) => {
						expect(set.untold(chat, () => false).map(({ text }) => text)).toEqual(expectedFailures);
						if (history) {
							expect(await Bun.file(join(root, "..", "vm")).text()).toBe("stopped\n");
							expect((await pushOutcomeLog(history.session).owed(chat)).map(({ text }) => text)).toEqual(expectedFailures);
						}
						submitted.push(input.content);
						return {} as Submission;
					});
					closeFeed = feed.close;
					idle = notes.onIdle(chat);
				} else if (takeAfterIdle || retainedSuccess) idle = set.idle(chat);
				await rm(stall, { force: true });
				release.resolve();
				await idle;
				if (previouslyReported || matchingFailures || forwardNoted) {
					const quoted = expectedFailures.map((text) => text.trim()).join("\n\n").replace(/^/gm, "> ");
					expect(submitted).toEqual([`[Neuve system note] A push of your commits failed after your turn ended. Its output:\n${quoted}\n\nTell the person what failed.`]);
					if (history) expect(await pushOutcomeLog(history.session).owed(chat)).toEqual([]);
					if (hostRefused) {
						expect(git(outboxPath, "for-each-ref")).toBe("");
						await notes!.onIdle(chat);
						expect(submitted).toHaveLength(1);
					}
					if (previouslyReported) {
						socket = await connect();
						const offset = received.length;
						await writeFile(stall, "");
						socket.send(JSON.stringify({ id: 2, method: "process/start", params: { processId: "1" } }));
						while (received.length < offset + 3) await Bun.sleep(10);
						expect(Buffer.from(JSON.parse(received[offset + 1]!).params.chunk, "base64").toString())
							.toBe("\nYour commits are still being sent to the host.\n");
						const ended = notes!.onIdle(chat);
						await rm(stall);
						await ended;
						expect(submitted).toHaveLength(1);
					}
				} else if (takeAfterIdle) {
					expect(set.untold(chat)).toEqual([{ cwd: folder, id: expect.any(String), text: expect.stringContaining(remoteFailed ? forwardLine : "gitmodulesUrl") }]);
				} else if (outcome === "late refusal") {
					let output = "";
					await env.exec("true", { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT);
					expect(output).toContain("gitmodulesUrl");
					expect(output.trimEnd()).toEndWith("The commit push failed again.");
				} else if (lateSuccess) {
					await env.exec("true", {}, BACKGROUND_CONTEXT);
					let output = "";
					await env.exec(`${HOSTILE} && git add .gitmodules && git commit -qm hostile`, {
						onOutput: text => { output += text; },
					}, BACKGROUND_CONTEXT);
					expect(output).toContain("Your commits did not reach the host:");
					expect(output).toContain("gitmodulesUrl");
					expect(output).not.toContain("Your commits reached the host.");
				} else {
					if (retainedSuccess) {
						expect([...set.untold(chat)]).toEqual([]);
						socket = await connect();
					}
					while (recovering && refusals < stalled) await Bun.sleep(10);
					if (repeats) expect(set.untold(chat, () => false).map(({ text }) => text)).toEqual([expect.stringContaining("gitmodulesUrl")]);
					const offset = received.length;
					socket.send(JSON.stringify({ id: stalled + 1, method: "process/start", params: {} }));
					while (received.length < offset + 3) await Bun.sleep(10);
					const output = Buffer.from(JSON.parse(received[offset + 1]!).params.chunk, "base64").toString();
					if (recovering) {
						expect(output).toContain("gitmodulesUrl");
						expect(output.trimEnd()).toEndWith("Your commits reached the host.");
					} else expect(output.trim()).toBe(forwardLine);
					if (repeats) expect(output.match(/The commit push failed again\./g)).toHaveLength(1);
					expect(JSON.parse(received[offset + 2]!)).toMatchObject({ method: "process/exited", params: { processId: retainedSuccess ? "1" : String(stalled + 1), seq: 3, exitCode: 0 } });
				}
				expect(set.untold(chat)).toEqual([]);
				socket.close();
			} finally {
				release.resolve();
				await rm(stall, { force: true });
				await closeFeed?.();
				await set.close();
				await history?.session.close(BACKGROUND_CONTEXT);
			}
		});
	},
);

test.each(["finishes", "stalls"])("shutdown stops the guest after an idle draft save %s", async (outcome) => {
	await fixture(async ({ root, folder, container, calls }) => {
		const { git } = await project(root, folder);
		const lanes = { lanes: join(folder, "..", "lanes"), name: "one" };
		const lane = lanePlace(lanes, "build-part");
		git(folder, "branch", lane.branch);
		const arrived = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		let saved: string | undefined;
		const warnings: unknown[] = [];
		const set = isolates({ root, channel: "c", project: folder, lanes, container,
			log(level, event, fields) { if (level === "warn") warnings.push({ event, ...fields }); },
			admit: async () => ({ release() {
				saved = git(folder, "for-each-ref", "--format=%(objectname)", set.work(1, lane.path));
			} }),
			door: { async arrived() { arrived.resolve(); await release.promise; } },
		});
		const note = join(lane.path, "note");
		expect((await set.env(lane.path, 1).writeFile(note, "draft", BACKGROUND_CONTEXT)).ok).toBe(true);
		const idle = [set.idle(1)];
		try {
			await arrived.promise;
			if (outcome === "finishes") {
				idle.push(set.idle(1));
				// Cross the server's two-second stop deadline without charging Git for host load.
				vi.useFakeTimers();
				try {
					const closing = set.close(10_000);
					vi.advanceTimersByTime(2_250);
					release.resolve();
					await closing;
				} finally {
					vi.useRealTimers();
				}
				expect(saved && git(folder, "show", `${saved}:note`)).toBe("draft");
				expect(warnings).toEqual([]);
			} else {
				const started = performance.now();
				await expect(set.close(1_000)).rejects.toThrow(/draft.*reopen/i);
				expect(performance.now() - started).toBeLessThan(1_500);
				expect(warnings).toContainEqual(expect.objectContaining({ event: "isolate.cut", chat: 1, reason: expect.stringMatching(/draft.*reopen/i) }));
				expect(saved).toBe("");
			}
			expect((await calls()).filter(call => call === "stop")).toHaveLength(1);
		} finally {
			release.resolve();
			await Promise.all(idle);
		}
		if (outcome === "stalls") {
			const next = isolates({ root, channel: "c", project: folder, lanes, container, log, door: { async arrived() {} } });
			try {
				expect(await next.env(lane.path, 1).readTextFile(note, BACKGROUND_CONTEXT)).toEqual({ ok: true, value: "draft" });
				await next.idle(1);
				expect(git(folder, "show", `${next.work(1, lane.path)}:note`)).toBe("draft");
			} finally {
				await next.close();
			}
		}
	});
});

test("idle leaves the VM running when a new relay connects while its push is pending", async () => {
	await fixture(async ({ root, folder, container, calls }) => {
		await project(root, folder);
		const bin = join(root, "bin");
		await mkdir(bin);
		await writeFile(join(bin, "codex"), `#!/bin/sh
while IFS= read -r line; do
	echo '{"method":"process/output","params":{"processId":"p","seq":1,"stream":"stdout","chunk":"aGkK"}}'
done
`, { mode: 0o755 });
		const arriving = Promise.withResolvers<void>();
		const release = Promise.withResolvers<void>();
		const set = isolates({ root, channel: "c", project: folder, container, log, door: {
			async arrived() { arriving.resolve(); await release.promise; },
		} });
		try {
			expect((await set.env(folder, 1).exists(folder, BACKGROUND_CONTEXT)).ok).toBe(true);
			const ended = set.idle(1);
			await arriving.promise;
			const { url, token } = await set.executor(folder, 1);
			const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } } as unknown as string[]);
			const output = new Promise((resolve) => { socket.onmessage = (event) => resolve(event.data); });
			await new Promise((resolve) => { socket.onopen = resolve; });
			socket.send(JSON.stringify({ id: 1, method: "process/start", params: {} }));
			expect(await output).toContain('"process/output"');
			release.resolve();
			await ended;
			expect(await calls()).not.toContain("stop");
			expect(socket.readyState).toBe(WebSocket.OPEN);
			const closed = new Promise((resolve) => { socket.onclose = resolve; });
			socket.close();
			await closed;
			await set.idle(1);
			expect((await calls()).at(-1)).toBe("stop");
		} finally {
			release.resolve();
			await set.close();
		}
	});
});

test("overlapping idles both read the outbox before the VM stops once", async () => {
	await fixture(async ({ root, folder, container, calls }) => {
		await project(root, folder);
		await writeFile(container, STAND_IN.replace('\t\t[ "$1" = codex ]', `		case "$3" in
			*'cd "$1" && outbox=.git/neuve-outbox'*)
				echo outbox-read >> "$STATE/calls"
				[ "$(cat "$STATE/vm")" = running ] || exit 1 ;;
		esac
		[ "$1" = codex ]`));
		const arrivals = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		const releases = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
		let index = 0;
		const outboxErrors: unknown[] = [];
		const set = isolates({ root, channel: "c", project: folder, container, log: (_, event, fields) => {
			if (event === "isolate.outbox.unread") outboxErrors.push(fields);
		}, door: {
			async arrived() {
				const i = index++;
				arrivals[i]!.resolve();
				await releases[i]!.promise;
			},
			outbox: async () => [],
		} });
		let first: Promise<void> | undefined;
		let second: Promise<void> | undefined;
		try {
			expect((await set.env(folder, 1).exists(folder, BACKGROUND_CONTEXT)).ok).toBe(true);
			first = set.idle(1);
			await arrivals[0]!.promise;
			second = set.idle(1);
			releases[0]!.resolve();
			await arrivals[1]!.promise;
			await first;
			expect(await calls()).not.toContain("stop");
			releases[1]!.resolve();
			await second;
			expect((await calls()).filter((call) => call === "outbox-read" || call === "stop")).toEqual(["outbox-read", "outbox-read", "stop"]);
			expect(outboxErrors).toEqual([]);
			expect(set.untold(1)).toEqual([]);
		} finally {
			for (const release of releases) release.resolve();
			await Promise.allSettled([first, second]);
			await set.close();
		}
	});
});

test("an unreadable Codex exit still pushes and its terminal read is forwarded", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git } = await project(root, folder);
		const bin = join(root, "bin");
		await mkdir(bin);
		const exit = '{"method":"process/exited","params":{"processId":"p","exitCode":0}}';
		const read = '{"id":2,"result":{"chunks":[],"nextSeq":2,"exited":true,"exitCode":0,"closed":true,"failure":null,"sandboxDenied":false}}';
		await writeFile(join(bin, "codex"), `#!/bin/sh
cd "${folder}"
p=p
while IFS= read -r line; do
	case "$line" in
		*'"method":"process/read"'*) echo '${read}' ;;
		*) if [ "$p" = p ]; then
				git commit -q --allow-empty -m relayed
				echo '${exit}'
				p=q
			else
				echo '{"method":"process/exited","params":{"processId":"q","seq":1,"exitCode":0,"sandboxDenied":false}}'
			fi ;;
	esac
done
`, { mode: 0o755 });
		const arrived = Promise.withResolvers<void>();
		const logged: string[] = [];
		const set = isolates({ root, channel: "c", project: folder, container, log: (_, event) => { logged.push(event); }, door: {
			async arrived(arrival) { await bringIn(folder, "c", arrival); arrived.resolve(); },
		} });
		try {
			const { url, token } = await set.executor(folder, 1);
			const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } } as unknown as string[]);
			const received: string[] = [];
			socket.onmessage = (event) => received.push(String(event.data));
			await new Promise((resolve) => { socket.onopen = resolve; });
			socket.send(JSON.stringify({ id: 1, method: "process/start", params: {} }));
			socket.send(JSON.stringify({ id: 2, method: "process/read", params: { processId: "p", afterSeq: 0 } }));
			while (received.length < 2) await Bun.sleep(10);
			expect(received).toEqual([exit, read]);
			await arrived.promise;
			expect(logged).toContain("isolate.executor.exit.unreadable");
			expect(git(folder, "rev-parse", set.ref(1, folder))).toBe(git(folder, "rev-parse", "HEAD"));
			socket.send(JSON.stringify({ id: 3, method: "process/start", params: {} }));
			while (received.length < 3) await Bun.sleep(10);
			expect(received[2]).toBe('{"method":"process/exited","params":{"processId":"q","seq":1,"exitCode":0,"sandboxDenied":false}}');
			socket.close();
		} finally {
			await set.close();
		}
	});
});

test("the Codex relay closes an oversized execution server message with its reason", async () => {
	await fixture(async ({ root, folder, container }) => {
		await project(root, folder);
		await mkdir(join(root, "bin"));
		await writeFile(join(root, "bin", "codex"), "#!/bin/sh\nhead -c 67108865 /dev/zero\n", { mode: 0o755 });
		const set = isolates({ root, channel: "c", project: folder, container, log });
		try {
			const { url, token } = await set.executor(folder, 1);
			const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } } as unknown as string[]);
			const closed = new Promise<CloseEvent>(resolve => { socket.onclose = resolve; });
			socket.onopen = () => socket.send('{"method":"initialize"}');
			const { code, reason } = await closed;
			expect({ code, reason }).toEqual({ code: 1009, reason: "a line too long to be one message" });
		} finally {
			await set.close();
		}
	});
}, 20_000);

test("a reconnect that asks to resume Codex's earlier session is told it is unknown, and starts no VM", async () => {
	await fixture(async ({ root, folder, container, calls }) => {
		const set = isolates({ root, channel: "c", project: folder, container, log });
		const { url, token } = await set.executor(folder, 1);
		const socket = new WebSocket(url, { headers: { authorization: `Bearer ${token}` } } as unknown as string[]);
		const received: string[] = [];
		socket.onmessage = (event) => received.push(String(event.data));
		await new Promise((resolve) => { socket.onopen = resolve; });
		socket.send(JSON.stringify({ id: 1, method: "initialize", params: { clientName: "codex-environment", resumeSessionId: "s1" } }));
		while (received.length === 0) await Bun.sleep(10);
		expect(JSON.parse(received[0]!)).toEqual({ id: 1, error: { code: -32600, message: "unknown session id s1" } });
		expect(await calls()).not.toContain("run");
		socket.close();
		await set.close();
	});
});

test("neuve answers only for the calling clone and its commits, including a commit in the same shell call", async () => {
	await fixture(async ({ root, folder, container }) => {
		const { git, mirror } = await project(root, folder);
		const lanes = { lanes: join(root, "lanes"), name: "channel" };
		const { branch, path } = lanePlace(lanes, "chat-1");
		git(folder, "branch", "-m", "trunk");
		const fork = git(folder, "rev-parse", "trunk");
		git(folder, "branch", branch);
		git(folder, "commit", "-q", "--allow-empty", "-m", "Trunk advances");
		const base = git(folder, "rev-parse", "trunk");
		const cli = join(root, "cli.ts");
		const receipt = join(root, "received");
		await writeFile(cli, `
			import { appendFileSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
			const args = process.argv.slice(2);
			if (args[0] === "--version") {
				const active = ${JSON.stringify(join(root, "active"))};
				writeFileSync(active, "", { flag: "wx" });
				await Bun.sleep(200);
				unlinkSync(active);
			}
			const lane = JSON.parse(process.env.NEUVE_ISOLATE_LANE || "null");
			const files = args.flatMap((arg, i) => ["--file", "--scope"].includes(arg) ? [args[i+1]] : []);
			const stdin = args.includes("--stdin") ? await Bun.stdin.text() : null;
			const record = {
				args, lane, files, stdin, contents: files.map(file => readFileSync(file, "hex")),
				project: process.cwd(), chat: process.env.NEUVE_ACE_CHAT, held: process.env.NEUVE_POOLS_HELD, guest: process.env.ONLY_IN_VM,
				arrived: lane && Bun.spawnSync(["git", "rev-parse", lane.headRef]).stdout.toString().trim(),
			};
			appendFileSync(${JSON.stringify(receipt)}, JSON.stringify(record) + "\\n");
			process.stdout.write("answer " + ${JSON.stringify(path)} + "/plan.md " + files.join(" ") + "\\n");
			process.stdout.write(process.cwd() + "/.git/neuve/records.sqlite\\n");
			process.stdout.write("https://user:hidden-value@example.org/path?token=hidden-value\\n");
			process.stderr.write("diagnostic Bearer hidden-value\\n");
			process.exitCode = 7;
		`);
		const calls: unknown[] = [];
		let admissions = 0;
		const set = isolates({
			root, channel: "c", project: folder, lanes, container,
			log: (_level, event, fields) => { if (event === "isolate.neuve") calls.push(fields); },
			door: { async arrived(arrival) { await bringIn(folder, "c", arrival); } },
			neuve: {
				command: [process.execPath, cli],
				async admit() { admissions++; return undefined; },
				reviews: chat => chat === 1 ? [2, 3] : [],
				async lane(chat, cwd) {
					if (chat === 1 && cwd === path) return { branch, base: "refs/heads/trunk", refs: { head: set.ref(1, path) } };
				},
			},
		});
		const env = set.env(path, 1);
		const other = git(folder, "commit-tree", "HEAD^{tree}", "-p", fork, "-m", "Other lane");
		const otherRef = set.ref(2, lanePlace(lanes, "chat-2").path);
		git(folder, "update-ref", otherRef, other);
		const proof = ["proof", "record", "trunk..HEAD", "--kind", "log", "--claim", "private claim", "--requirement", "works"];
		const query = ["query", "--revision", "HEAD", "--question", "private question"];
		const allowed = [
			[...proof, "--file", "proof.log", "--revision", "HEAD", "--scope-item", "condition", "--path", "file"],
			[...proof, "--stdin"], [...proof, "--text", "observation"],
			["proof", "list", base.slice(0, 10) + "..HEAD", "--path", "file", "--json"],
			[...query, "--scope", "plan.md", "--branch", branch, "--max-results", "4", "--max-context-bytes", "900",
				"--relationship-plan", "[]", "--refresh-cache", "--json"],
			["review", "HEAD~1..HEAD", "--detach", "--branch", branch],
			["review", "show", "origin/trunk..HEAD", "--json"], ["review", "show"],
			["review", "show", "--run", "01M7ASMQ4STG89S7A1ZKEWKBCA"],
			["vent", "private vent"],
			["--help"], ["query", "--help"], ["proof", "--help"], ["proof", "record", "--help"], ["review", "show", "--help"],
		];
		const refused = [
			["run", "id"], ["review", "main..HEAD"], ["anything"], ["query", "--unknown"], ["review show", "--help"], ["jobs", "--", "--repo"],
			["jobs"], ["jobs", "inspect", "1"], ["worker", "status"], ["jobs", "--help"], ["worker", "status", "--help"],
			["proof", "list", other + "..HEAD"], ["proof", "list", "HEAD~1.." + other],
			[...proof, "--text", "observation", "--revision", other],
			["query", "--revision", other, "--question", "read"],
			["run", "--help"], ["review", "desk", "--help"], ["worker", "--help"], ["jobs", "--repo", "/tmp"],
			[...proof, "--session=someone"], [...proof, "--repo", folder], ["worker", "start"], ["review", "desk"],
			["review", "recompose"], ["jobs", "inspect", "1", "--store", folder],
			["review", "trunk..HEAD", "--branch", "channel/chat-2"], [...query, "--branch=channel/chat-2"],
			["proof", "list", "trunk..HEAD", "--reviews=99"], ["proof", "list", "refs/neuve/agents/another..HEAD"], ["query", "--question=--repo", "--revision", "HEAD"], ["query", "--revision", "channel/chat-2", "--question", "read"],
			["review", "trunk..HEAD~1"], ["review", "trunk..HEAD", "--branch", "other", "--branch", branch],
			...["../other", "/etc/hosts", "link", ".git/config", ".env", ".env.local", "ignored"].flatMap(file =>
				[[...proof, "--file", file], [...query, "--scope", file]]),
		];
		try {
			expect((await env.exists(path, BACKGROUND_CONTEXT)).ok).toBe(true);
			git(mirror, "fetch", "--quiet", "--no-tags", folder, otherRef + ":" + otherRef);
			let output = "";
			const commands = [
				"set -e", "export ONLY_IN_VM=private NEUVE_ACE_CHAT=forged NEUVE_ISOLATE_LANE='{\"reviews\":[99]}'",
				"git fetch -q origin " + quote(otherRef), 'test "$(git rev-parse FETCH_HEAD)" = ' + other,
				"printf data > file", "git add file", "git commit -qm change",
				"printf changed > file", "printf log > proof.log", "printf plan > plan.md",
				"touch .env .env.local ignored", "echo ignored > .gitignore", "ln -s /etc/passwd link",
				...allowed.map(args => (args.includes("--stdin") ? "printf observation | " : "") +
					"neuve " + args.map(quote).join(" ") + ' || test "$?" = 7'),
				"(neuve --version || test $? = 7) & first=$!",
				"neuve --version || test $? = 7", 'wait "$first"',
				...refused.map(args => "neuve " + args.map(quote).join(" ") + ' && exit 99 || test "$?" = 1'),
			];
			const result = await env.exec(commands.join("\n"), { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT);
			expect(result).toMatchObject({ ok: true, value: { exitCode: 0 } });
			expect(output).toContain("answer " + path + "/plan.md");
			expect(output).toContain("https://<masked>@example.org/path?token=<masked>");
			expect(output).not.toContain(folder + "/.git/neuve");
			expect(output).toContain("diagnostic Bearer <masked>");
			expect(output).not.toContain("hidden-value");
			expect(output.match(/The file is missing or leaves its folder/g)).toHaveLength(2);
			expect(output.match(/The commit is outside this lane's history on the host/g)).toHaveLength(4);
			const records = (await readFile(receipt, "utf8")).trim().split("\n").map(line => JSON.parse(line));
			const expected = [...allowed, ["--version"], ["--version"]];
			expect(records).toHaveLength(expected.length);
			expect(admissions).toBe(expected.length);
			const head = git(path, "rev-parse", "HEAD");
			expect(head).not.toBe(fork);
			expect(git(folder, "rev-parse", branch)).toBe(fork);
			for (const [i, record] of records.entries()) {
				expect(record).toMatchObject({ project: folder, chat: "c/1" });
				expect(record.guest).toBeUndefined();
				expect(record.held.split(",")).toContain("agent");
				expect(record.args[0]).toBe(expected[i][0]);
				for (const file of record.files) {
					expect(output).not.toContain(file);
					expect(await Bun.file(file).exists()).toBe(false);
				}
			}
			expect(records[0]).toMatchObject({
				arrived: head, contents: ["6c6f67"],
				lane: { branch, headRef: set.ref(1, path), worktree: { head, dirty: true } },
			});
			expect(records[0].args[2]).toBe(base + ".." + head);
			expect(records[1].stdin).toBe("observation");
			expect(records[3].args[2]).toBe(base + ".." + head);
			expect(records[3].lane.reviews).toEqual([2, 3]);
			expect(records[0].lane.reviews).toBeUndefined();
			expect(records[4].contents).toEqual(["706c616e"]);
			expect(records[4].lane.scope).toEqual(["plan.md"]);
			expect(records[4].args).toContain(head);
			expect(records[5]).toMatchObject({ lane: { branch, headRef: set.ref(1, path) } });
			expect(records[5].args[1]).toBe(fork + ".." + head);
			expect(calls).toHaveLength(expected.length + refused.length);
			expect(calls[expected.length]).toMatchObject({ command: "run", code: 1 });
			expect(calls.at(-1)).toMatchObject({ chat: 1, code: 1, refused: expect.any(String) });
			expect(JSON.stringify(calls)).not.toContain("private");
		} finally {
			await set.close();
		}
	});
}, 60_000);

test.each(["disconnected", "aborted"] as const)("the %s neuve proxy leaves its push notice for one delivered reply", async (mode) => {
	await fixture(async ({ root, folder, container }) => {
		await project(root, folder);
		const entered = Promise.withResolvers<AbortSignal>();
		const release = Promise.withResolvers<void>();
		const answered = Promise.withResolvers<void>();
		const refs = chatRefs("c", 1, folder);
		let reject = true;
		const set = isolates({ root, channel: "c", project: folder, container, log: (_, event) => {
			if (event === "isolate.neuve") answered.resolve();
		}, door: {
			async arrived(arrival) {
				await bringIn(folder, "c", arrival);
				if (reject) throw new Error("The project rejected the fetch.");
			},
		}, neuve: {
			command: ["true"],
			async admit(_, { signal }) { entered.resolve(signal!); await release.promise; return undefined; },
			reviews: () => [],
			async lane() { return { branch: "main", base: undefined, refs }; },
		} });
		const env = set.env(folder, 1);
		const command = ["neuve", "query", "--revision", "HEAD", "--question", "status"];
		try {
			expect((await env.exec("true", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
			const owed = set.untold(1, () => false);
			expect(owed).toHaveLength(1);
			reject = false;
			const shim = Bun.spawn([join(root, "shims", "neuve"), ...command.slice(1)], {
				cwd: folder, env: { ...process.env, TMPDIR: join(root, "..") }, stdin: "ignore", stdout: "ignore", stderr: "ignore",
			});
			const signal = await entered.promise;
			if (mode === "disconnected") shim.kill("SIGKILL");
			else {
				await set.idle(1);
				expect(signal.aborted).toBe(true);
			}
			await shim.exited;
			release.resolve();
			await answered.promise;
			expect((await env.exec("true", {}, BACKGROUND_CONTEXT)).ok).toBe(true);
			expect(set.untold(1, () => false)).toEqual(owed);

			let output = "";
			expect(await env.exec(command.join(" "), { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT))
				.toMatchObject({ ok: true, value: { exitCode: 0 } });
			expect(output.split(owed[0]!.text)).toHaveLength(2);
			await set.idle(1);
			expect(set.untold(1)).toEqual([]);
		} finally {
			release.resolve();
			await set.close();
		}
	});
});

test("a shell command with a neuve proxy says the repeat line once", async () => {
	await fixture(async ({ root, folder, container }) => {
		await project(root, folder);
		const set = isolates({ root, channel: "c", project: folder, container, log, door: {
			async arrived() {},
		}, neuve: {
			command: ["true"],
			admit: () => undefined,
			reviews: () => [],
			async lane() { return { branch: "main", base: undefined, refs: chatRefs("c", 1, folder) }; },
		} });
		const env = set.env(folder, 1);
		try {
			let output = "";
			const onOutput = (text: string) => { output += text; };
			await env.exec(`${HOSTILE} && git add .gitmodules && git commit -qm hostile`, { onOutput }, BACKGROUND_CONTEXT);
			expect(output).toContain("gitmodulesUrl");
			output = "";
			expect(await env.exec("neuve query --revision HEAD --question status", { onOutput }, BACKGROUND_CONTEXT))
				.toMatchObject({ ok: true, value: { exitCode: 1 } });
			expect(output).toContain("neuve: This chat's HEAD has not reached the host.");
			expect(output.match(/The commit push failed again\./g)).toHaveLength(1);
		} finally {
			await set.close();
		}
	});
});

test("hosted guest commands cannot access controller reviews or feedback", async () => {
	const previous = config.hosted;
	config.hosted = true;
	try {
		const cwd = process.cwd();
		const unexpected = () => { throw new Error("Reached the controller"); };
		const source = {
			chat: 1, channel: "c", project: cwd, clone: cwd, log, signal: new AbortController().signal,
			files: new NodeExecutionEnv({ cwd }), guest: [], run: unexpected, push: unexpected,
			host: { command: ["false"], admit: unexpected, reviews: unexpected, lane: unexpected },
		};
		for (const argv of [["review", "HEAD~1..HEAD"], ["review", "show", "HEAD~1..HEAD"], ["vent", "message"]]) {
			const result = await answerNeuve({ argv, cwd }, source);
			expect(result.code).toBe(1);
			expect(result.stderr).toContain("unavailable in a hosted workspace");
		}
		for (const argv of [["query"], ["proof", "record", "HEAD~1..HEAD"], ["proof", "list", "HEAD~1..HEAD"]]) {
			const result = await answerNeuve({ argv, cwd }, { ...source, host: { ...source.host, lane: async () => undefined } });
			expect(result.stderr).toContain("Use this chat's own work lane");
		}
	} finally {
		if (previous === undefined) delete config.hosted; else config.hosted = previous;
	}
});

test.each(["commit binding", "admission", "oversized output"] as const)("neuve tells the kept push failure before a %s refusal", async (stage) => {
	await fixture(async ({ root, folder }) => {
		const { git } = await project(root, folder);
		const lanes = { lanes: join(root, "lanes"), name: "channel" };
		const { branch, path } = lanePlace(lanes, "chat-1");
		git(folder, "worktree", "add", "-q", "-b", branch, path);
		const binding = stage === "commit binding";
		const oversized = stage === "oversized output";
		const refs = chatRefs("c", 1, path);
		if (!binding) git(folder, "update-ref", refs.head, git(path, "rev-parse", "HEAD"));

		const result = await answerNeuve({ argv: ["query", "--revision", "HEAD", "--question", "status"], cwd: path }, {
			chat: 1, channel: "c", project: folder, clone: path, log, signal: new AbortController().signal,
			files: new NodeExecutionEnv({ cwd: path }),
			guest: [],
			async run(argv) {
				const { exitCode, stdout, stderr } = Bun.spawnSync(argv);
				return { code: exitCode, stdout: stdout.toString(), stderr: stderr.toString() };
			},
			async push(_clone, say) {
				say("\nYour commits did not reach the host:\nThe door refused the push. Bearer private-token\n");
				if (oversized) say("x".repeat(MAX_LINE));
			},
			host: {
				command: ["true"],
				async admit() { if (stage === "admission") throw new BudgetRefused(); },
				reviews: () => [],
				async lane() { return { branch, base: undefined, refs }; },
			},
		});
		const error = binding ? "This chat's HEAD has not reached the host."
			: oversized ? "The command output is too large." : "Machine budget refused the request. Try again.";
		expect(result.code).toBe(1);
		expect(result.stderr.endsWith(`neuve: ${error}\n`)).toBe(true);
		const notice = "\nYour commits did not reach the host:\nThe door refused the push. Bearer <masked>\n";
		if (oversized) {
			expect(result.stderr.startsWith(notice)).toBe(true);
			const line = JSON.stringify({ neuve: Number.MAX_SAFE_INTEGER, reply: result }) + "\n";
			expect(Buffer.byteLength(line)).toBeLessThanOrEqual(MAX_LINE);
		} else expect(result.stderr).toBe(notice + `neuve: ${error}\n`);
	});
});

test("neuve inherits its own chat's slot, waits for another chat's slot and returns it on exit", async () => {
	await fixture(async ({ root, folder, container }) => {
		await project(root, folder);
		const budget = new Scheduler(1);
		const slot: Request = {
			owner: repositoryOwner(folder),
			priority: { class: "interactive", position: "new", stage: 0 },
			resource: { kind: "pool", pool: "agent", job: { pid: process.pid, command: "neuve --version", cwd: folder, since: Date.now() } },
		};
		const blocker = await budget.admit(slot);
		let holder = 1;
		const waiting = Promise.withResolvers<void>();
		let admission: unknown;
		const set = isolates({
			root, channel: "c", project: folder, container, log,
			neuve: {
				command: [process.execPath],
				reviews: () => [],
				async lane() { return undefined; },
				admit: neuveAdmission(chat => chat === holder, input => {
					admission = input;
					return budget.admit(slot, input.signal, () => waiting.resolve());
				}),
			},
		});
		try {
			let output = "";
			const env = set.env(folder, 1);
			const version = () => env.exec("neuve --version", { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT);
			const inherited = await Promise.race([version(), waiting.promise]);
			expect(inherited).toMatchObject({ ok: true, value: { exitCode: 0 } });
			expect(admission).toBeUndefined();
			expect(output).toBe(Bun.version + "\n");
			holder = 2;
			output = "";
			const running = version();
			await Promise.race([waiting.promise, running.then(() => { throw new Error("Command finished before admission"); })]);
			expect(admission).toMatchObject({
				pool: "agent", owner: slot.owner, command: ["neuve", "--version"], cwd: folder, held: process.env.NEUVE_POOLS_HELD,
			});
			expect(output).toBe("");
			await blocker.release();
			expect(await running).toMatchObject({ ok: true, value: { exitCode: 0 } });
			expect(output).toBe(Bun.version + "\n");
			expect(budget.jobs()).toEqual([]);
		} finally {
			await set.close();
		}
	});
}, 20_000);

test("the socket names the oversized field and the same shell can still run neuve", async () => {
	await fixture(async ({ root, folder, container }) => {
		await project(root, folder);
		const set = isolates({
			root, channel: "c", project: folder, container, log,
			neuve: {
				command: [process.execPath],
				reviews: () => [],
				async admit() { return undefined; },
				async lane() { throw new Error("Proof reached the host"); },
			},
		});
		try {
			const socketRequests = `
				import { connect } from "node:net";
				import { tmpdir } from "node:os";
				import { join } from "node:path";
				for (const [text, padding] of [["x".repeat(8388608), 0], ["é".repeat(20000), 6330000]]) {
					const socket = connect(join(tmpdir(), "neuve.sock"));
					socket.write(JSON.stringify({ argv: ["vent", text], cwd: process.cwd() }) + " ".repeat(padding) + "\\n");
					let reply = "";
					for await (const chunk of socket) reply += chunk;
					const { stdout, stderr, code } = JSON.parse(reply);
					if (code !== 1 || stdout) process.exit(99);
					process.stderr.write(stderr);
				}
			`;
			let output = "";
			const result = await set.env(folder, 1).exec([
				"head -c 8388608 /dev/zero | tr '\\000' x | neuve proof record HEAD~1..HEAD --stdin",
				'test "$?" = 1 || exit 99',
				"head -c 1048577 /dev/zero | tr '\\000' x | neuve proof record HEAD~1..HEAD --stdin",
				'test "$?" = 1 || exit 99',
				'neuve vent "$(head -c 65536 /dev/zero | tr \'\\000\' x)"',
				'test "$?" = 1 || exit 99',
				"bun -e " + quote(socketRequests) + " || exit 99",
				"neuve --version",
			].join("\n"), { onOutput: text => { output += text; } }, BACKGROUND_CONTEXT);
			expect(result).toMatchObject({ ok: true, value: { exitCode: 0 } });
			const proof = "neuve: Proof text can be at most 1 MiB.\n";
			const command = "neuve: The command is too large. It can be at most 64 KiB.\n";
			expect(output).toBe(proof.repeat(2) + command.repeat(3) + Bun.version + "\n");
		} finally {
			await set.close();
		}
	});
}, 20_000);
