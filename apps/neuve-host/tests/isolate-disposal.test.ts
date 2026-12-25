import { expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { disposeWorkspaceIsolates, isolateDisposalWarning } from "../src/isolate-disposal";
import { isolateRuntime, localContainer } from "../src/isolate-runtime";
import { isolateName } from "../src/isolate";
import { stageAppleDisk, storeLabel } from "../src/vm-disks";

const disposeApple = (home: string, run: (args: string[]) => Promise<string>) =>
	disposeWorkspaceIsolates(home, run, isolateRuntime("container"));

const channel = "0123456789abcdef";
const other = "fedcba9876543210";
const vm = (owner: string, chat: string, id = isolateName(owner, Number(chat)), state = "stopped") => ({
	configuration: { id, labels: { "neuve.channel": owner, "neuve.chat": chat } }, status: { state },
});
async function fixture(work: (home: string) => Promise<void>) {
	const home = await mkdtemp(join(tmpdir(), "isolate-disposal-"));
	try {
		const path = join(home, "channels", channel);
		await mkdir(path, { recursive: true });
		await writeFile(join(path, "channel.json"), JSON.stringify({ version: 2, id: channel, archived: true }));
		const db = new DatabaseSync(join(path, "channel.sqlite"));
		db.exec("PRAGMA journal_mode=WAL");
		db.exec("CREATE TABLE conversations (id INTEGER PRIMARY KEY); INSERT INTO conversations VALUES (1), (2)");
		db.close();
		await mkdir(join(home, "isolates", "clones"), { recursive: true });
		await writeFile(join(home, "isolates", "clones", isolateName(channel, 3)), "");
		await writeFile(join(home, "isolates", "clones", isolateName(other, 3)), "");
		await work(home);
	} finally { await rm(home, { recursive: true, force: true }); }
}

test("validation disposal requires the selected store and removes only its dedicated disk", async () => {
	await fixture(async home => {
		const store = await realpath(await mkdtemp(join(home, "Neuve VMs-")));
		await writeFile(join(home, "channels", channel, "channel.json"), JSON.stringify({ version: 2, id: channel, vmStore: store }));
		const entry = vm(channel, "1");
		const base = join(store, entry.configuration.id);
		await mkdir(base, { mode: 0o700 });
		const disk = join(base, "rootfs.ext4");
		await writeFile(disk, "vm");
		await writeFile(join(base, "unrelated"), "keep");
		const deleted: string[] = [];
		const dispose = () => disposeApple(home, async args => {
			if (args[0] === "list") return JSON.stringify([entry]);
			deleted.push(args[2]!);
			return "";
		});
		expect((await dispose()).issues).toHaveLength(1);
		expect(deleted).toEqual([]);
		expect(await readFile(disk, "utf8")).toBe("vm");
		Object.assign(entry.configuration.labels, { "neuve.store": storeLabel(store) });
		expect((await dispose()).issues).toEqual([]);
		expect(deleted).toEqual([entry.configuration.id]);
		await expect(readFile(disk)).rejects.toThrow();
		expect(await readFile(join(base, "unrelated"), "utf8")).toBe("keep");
	});
});

test("validation disposal retries an interrupted disk copy only for a channel in this workspace", async () => {
	await fixture(async home => {
		const store = await realpath(await mkdtemp(join(home, "Neuve VMs-")));
		await writeFile(join(home, "channels", channel, "channel.json"), JSON.stringify({ version: 2, id: channel, vmStore: store }));
		const interrupted = async (id: string) => {
			const name = isolateName(id, 1);
			await stageAppleDisk(store, name);
			const disk = join(store, name, ".starting", "rootfs.ext4");
			await writeFile(disk, "partial");
			return disk;
		};
		const owned = await interrupted(channel), unrelated = await interrupted(other);
		expect((await disposeApple(home, async () => "[]")).issues).toEqual([]);
		await expect(readFile(owned)).rejects.toThrow();
		expect(await readFile(unrelated, "utf8")).toBe("partial");
	});
});

test("disposal reconciles exact labels and names, including archived chats, stopped VMs and creation before clone registration", async () => {
	await fixture(async home => {
		const entries = [vm(channel, "1"), vm(channel, "2", undefined, "running"), vm(channel, "3"), vm(channel, "99"),
			vm(other, "1"), vm(channel, "1", `${isolateName(channel, 1)}-similar`), vm(other, "1", isolateName(channel, 1)),
			vm(channel, "01"), vm(channel, "-1"), vm(channel, "0"), vm(channel, "1.5"), vm(channel, "9007199254740992")];
		const deleted: string[] = [];
		const result = await disposeApple(home, async args => {
			if (args[0] === "list") {
				expect(args).toEqual(["list", "--all", "--format", "json"]);
				return JSON.stringify(entries);
			}
			expect(args.slice(0, 2)).toEqual(["delete", "--force"]);
			deleted.push(args[2]!);
			return "";
		});
		expect(deleted).toEqual([1, 2, 3, 99].map(chat => isolateName(channel, chat)));
		expect(result).toEqual({ remaining: [], unconfirmed: [], issues: [] });
	});
});

for (const failure of ["service unavailable", "Executable not found in $PATH", "command timed out", "malformed JSON", "malformed listing"]) {
	test(`${failure} produces named unconfirmed candidates, never asserted leftovers`, async () => {
		await fixture(async home => {
			const commands: string[][] = [];
			const result = await disposeApple(home, async args => {
				commands.push(args);
				if (failure === "malformed JSON") return "not JSON";
				if (failure === "malformed listing") return JSON.stringify([{ configuration: { labels: {} } }]);
				throw new Error(failure);
			});
			expect(commands).toHaveLength(1);
			expect(result.remaining).toEqual([]);
			expect(result.unconfirmed.map(item => item.name).sort()).toEqual([1, 2, 3].map(chat => isolateName(channel, chat)).sort());
			expect(isolateDisposalWarning(result)).toContain("Container not confirmed removed:");
			expect(isolateDisposalWarning(result)).not.toContain("confirmed to remain:");
		});
	});
}

test("partial failure continues, freshly confirms remaining VMs, and treats already absent as success", async () => {
	await fixture(async home => {
		const deleted: string[] = [];
		let listCalls = 0;
		const result = await disposeApple(home, async args => {
			if (args[0] === "list") return JSON.stringify(++listCalls === 1 ? [vm(channel, "1"), vm(channel, "2"), vm(channel, "3")] : [vm(channel, "1")]);
			deleted.push(args[2]!);
			if (args[2] !== isolateName(channel, 3)) throw new Error("delete failed");
			return "";
		});
		expect(deleted).toHaveLength(3);
		expect(result.remaining).toEqual([{ name: isolateName(channel, 1), reason: "Container deletion failed: delete failed" }]);
		expect(result.unconfirmed).toEqual([]);
		expect(isolateDisposalWarning(result)).toContain(`Container confirmed to remain: ${isolateName(channel, 1)}`);
	});
});

test("failed verification after deletion reports uncertainty and continues other removals", async () => {
	await fixture(async home => {
		let calls = 0;
		const deleted: string[] = [];
		const result = await disposeApple(home, async args => {
			if (args[0] === "list") {
				if (++calls > 1) throw new Error("service lost");
				return JSON.stringify([vm(channel, "1"), vm(channel, "2")]);
			}
			deleted.push(args[2]!);
			if (args[2] === isolateName(channel, 1)) throw new Error("delete interrupted");
			return "";
		});
		expect(deleted).toHaveLength(2);
		expect(result.remaining).toEqual([]);
		expect(result.unconfirmed[0]?.reason).toContain("service lost");
	});
});

test("an empty listing and repeated disposal are harmless", async () => {
	await fixture(async home => {
		for (let i = 0; i < 2; i++) {
			const result = await disposeApple(home, async args => { expect(args[0]).toBe("list"); return "[]"; });
			expect(isolateDisposalWarning(result)).toBeUndefined();
		}
	});
});

test("real command boundary handles a missing executable and kills a hung CLI within its deadline", async () => {
	await fixture(async home => {
		const before = process.env.PATH;
		const bin = join(home, "bin");
		await mkdir(bin);
		try {
			process.env.PATH = bin;
			const missing = await disposeWorkspaceIsolates(home);
			expect(missing.unconfirmed).toHaveLength(3);
			expect(missing.issues[0]).toContain("Executable not found");
			await writeFile(join(bin, localContainer), "#!/bin/sh\nexec /bin/sleep 30\n", { mode: 0o700 });
			const start = Date.now();
			const timed = await disposeWorkspaceIsolates(home);
			expect(Date.now() - start).toBeLessThan(15_000);
			expect(timed.unconfirmed).toHaveLength(3);
			expect(timed.issues[0]).toContain("timed out");
		} finally {
			if (before === undefined) delete process.env.PATH;
			else process.env.PATH = before;
		}
	});
}, 20_000);

test("legacy private channel records are included; mismatched records and invalid clone identities never establish ownership", async () => {
	await fixture(async home => {
		await writeFile(join(home, "channels", channel, "channel.json"), JSON.stringify({ id: channel, version: 1, archived: true }));
		await mkdir(join(home, "channels", other));
		await writeFile(join(home, "channels", other, "channel.json"), JSON.stringify({ id: channel, version: 2 }));
		for (const name of [isolateName(channel, 0), isolateName(channel, 1).replace(/-1$/, "-01"), `${isolateName(channel, 3)}-extra`]) {
			await writeFile(join(home, "isolates", "clones", name), "");
		}
		const deleted: string[] = [];
		const result = await disposeApple(home, async args => {
			if (args[0] === "list") return JSON.stringify([vm(channel, "1"), vm(other, "1")]);
			deleted.push(args[2]!);
			return "";
		});
		expect(deleted).toEqual([isolateName(channel, 1)]);
		expect(result.issues.join("\n")).toContain("Invalid channel record");
		const unavailable = await disposeApple(home, async () => { throw new Error("offline"); });
		expect(unavailable.unconfirmed.map(item => item.name).sort()).toEqual([1, 2, 3].map(chat => isolateName(channel, chat)).sort());
		const command = process.platform === "linux" ? "docker --host=unix:///var/run/docker.sock rm" : "container delete";
		expect(isolateDisposalWarning(unavailable)).toContain(`${command} --force '${isolateName(channel, 1)}'`);
	});
});
