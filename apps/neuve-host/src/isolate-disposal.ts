import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { quote } from "@ace/channel/git";
import { openAsItStands } from "@neuve/records-core/read-only";
import { isolateRuntime } from "./isolate-runtime";
import { isolateName } from "./isolate";
import { discardGuest, markRemoval, pendingGuests, storeLabel } from "./vm-disks";

const chatId = (value: string) => /^[1-9]\d*$/.test(value) && Number.isSafeInteger(Number(value));
const detail = (error: unknown) => error instanceof Error ? error.message : String(error);
const absent = (error: unknown) => error instanceof Error && "code" in error && error.code === "ENOENT";

export type IsolateDisposal = {
	remaining: { name: string; reason: string }[];
	unconfirmed: { name: string; reason: string }[];
	issues: string[];
};

const local = isolateRuntime();
async function runContainer(args: string[]): Promise<string> {
	const child = Bun.spawn([...local.cli, ...args], {
		env: process.env, stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 10_000, killSignal: "SIGKILL",
	});
	const [code, stdout, stderr] = await Promise.all([
		child.exited, new Response(child.stdout).text(), new Response(child.stderr).text(),
	]);
	if (code !== 0) throw new Error(stderr.trim() || `container ${args[0]} failed (exit ${code}, possibly timed out).`);
	return stdout;
}

/** Disposes only a stopped validation workspace's isolates, before its private state is removed.
 * Ordinary channel teardown must save work instead; this boundary intentionally disposes scratch.
 */
export async function disposeWorkspaceIsolates(home: string, run = runContainer, runtime = local): Promise<IsolateDisposal> {
	const result: IsolateDisposal = { remaining: [], unconfirmed: [], issues: [] };
	const candidates = new Set<string>();
	const channels = new Set<string>();
	const stores = new Map<string, string>();
	const directory = join(home, "channels");
	try {
		for (const entry of await readdir(directory, { withFileTypes: true })) {
			if (!entry.isDirectory() || !/^[a-f0-9]{16}$/.test(entry.name)) continue;
			const path = join(directory, entry.name);
			try {
				const file = join(path, "channel.json");
				if (!(await lstat(file)).isFile()) throw new Error("Expected a private channel record, not a link.");
				const record = JSON.parse(await readFile(file, "utf8"));
				if (record.id !== entry.name || ![undefined, 1, 2].includes(record.version)) throw new Error("Invalid channel record.");
				if (record.vmStore !== undefined) {
					if (typeof record.vmStore !== "string" || !record.vmStore) throw new Error("Invalid sandbox storage folder.");
					stores.set(entry.name, record.vmStore);
				}
				channels.add(entry.name);
				const storage = join(path, "channel.sqlite");
				const info = await lstat(storage).catch(error => { if (!absent(error)) throw error; });
				if (info?.isFile()) {
					const { database } = openAsItStands(storage);
					try {
						const rows = database.prepare("SELECT CAST(id AS TEXT) AS id FROM conversations").all() as { id: string }[];
						for (const { id } of rows) {
							if (chatId(id)) candidates.add(isolateName(entry.name, Number(id)));
						}
					} finally { database.close(); }
				}
			} catch (error) { result.issues.push(`Could not read ownership state for channel ${entry.name}: ${detail(error)}`); }
		}
	} catch (error) {
		if (!absent(error)) result.issues.push(`Could not read workspace channels: ${detail(error)}`);
	}
	try {
		for (const name of await readdir(join(home, "isolates", "clones"))) {
			const chat = name.slice(name.lastIndexOf("-") + 1);
			if (chatId(chat) && [...channels].some(channel => isolateName(channel, Number(chat)) === name)) candidates.add(name);
		}
	} catch (error) {
		if (!absent(error)) result.issues.push(`Could not read workspace clone lists: ${detail(error)}`);
	}

	if (!channels.size) return result;
	const list = () => runtime.list(run);
	const owned = new Map<string, string | undefined>();
	const listed = new Set<string>();
	try {
		for (const { configuration: { id, labels } } of await list()) {
			listed.add(id);
			const channel = labels["neuve.channel"];
			const chat = labels["neuve.chat"];
			if (!channel || !channels.has(channel) || !chat || !chatId(chat) || id !== isolateName(channel, Number(chat))) continue;
			const store = stores.get(channel);
			if (labels["neuve.store"] !== storeLabel(store)) {
				result.issues.push(`Storage does not match the channel for ${id}.`);
				continue;
			}
			owned.set(id, store);
		}
	} catch (error) {
		const reason = `Could not list containers: ${detail(error)}`;
		result.issues.push(reason);
		for (const name of candidates) result.unconfirmed.push({ name, reason });
		return result;
	}
	for (const [name, store] of owned) {
		if (store) {
			try { await markRemoval(store, name, runtime.kata); }
			catch (error) {
				result.issues.push(`Could not verify storage for ${name}: ${detail(error)}`);
				continue;
			}
		}
		try {
			await run(runtime.remove(name));
		} catch (error) {
			const reason = `Container deletion failed: ${detail(error)}`;
			// A failed delete may have raced an earlier removal. Only a fresh listing can say it remains.
			try {
				if ((await list()).some(({ configuration }) => configuration.id === name)) result.remaining.push({ name, reason });
			} catch (inspection) {
				result.unconfirmed.push({ name, reason: `${reason} Could not confirm absence: ${detail(inspection)}` });
			}
			continue;
		}
		if (store) {
			try { await discardGuest(store, name, runtime.kata); }
			catch (error) { result.issues.push(`Could not remove private storage for ${name}: ${detail(error)}`); }
		}
	}
	for (const store of new Set(stores.values())) {
		try {
			for (const name of await pendingGuests(store)) {
				const chat = name.slice(name.lastIndexOf("-") + 1);
				if (listed.has(name) || !chatId(chat) || ![...stores].some(([id, path]) => path === store && isolateName(id, Number(chat)) === name)) continue;
				await discardGuest(store, name, runtime.kata);
			}
		} catch (error) { result.issues.push(`Could not finish private storage cleanup: ${detail(error)}`); }
	}
	return result;
}

export function isolateDisposalWarning(result: IsolateDisposal): string | undefined {
	const remove = (name: string) => [...local.cli, ...local.remove(quote(name))].join(" ");
	const lines = [
		...result.issues,
		...result.remaining.map(({ name, reason }) => `Container confirmed to remain: ${name}. ${reason} Remove manually: ${remove(name)}`),
		...result.unconfirmed.map(({ name, reason }) => `Container not confirmed removed: ${name}. ${reason} Check and, if present, remove: ${remove(name)}`),
	];
	if (lines.length) return `Workspace container cleanup incomplete:\n${lines.join("\n")}`;
}
