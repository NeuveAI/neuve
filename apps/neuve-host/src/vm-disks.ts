import { randomUUID } from "node:crypto";
import { access, constants, lstat, mkdir, mkdtemp, open, realpath, rename, rm, stat, symlink } from "node:fs/promises";
import { basename, dirname, isAbsolute, join } from "node:path";
import { z } from "zod";

const prefix = "Neuve VMs-";

/** A picker selects a parent. Only the private directory we create under it ever holds guest data. */
export async function makeStore(folder: string, previous?: string): Promise<string> {
	if (previous && dirname(previous) === folder) return checkStore(previous);
	const store = await mkdtemp(join(folder, prefix));
	try {
		await checkStore(store);
		if (process.platform === "darwin") {
			// Apple's sparse block device is hundreds of GiB even for an empty guest.
			const probe = await open(join(store, ".sparse"), "wx", 0o600);
			try {
				await probe.truncate(1024 * 1024);
				if ((await probe.stat()).blocks * 512 >= 1024 * 1024) {
					throw new Error("Choose an APFS volume or a mounted APFS disk image for microVMs.");
				}
			} finally {
				await probe.close();
				await rm(join(store, ".sparse"));
			}
		}
		return store;
	} catch (error) {
		await rm(store, { recursive: true, force: true });
		throw error;
	}
}

/** An unmounted or substituted volume must never silently start an empty guest. */
export async function checkStore(store: string): Promise<string> {
	try {
		const info = await lstat(store);
		if (isAbsolute(store) && basename(store).startsWith(prefix) && info.isDirectory()
			&& info.uid === process.getuid?.() && !(info.mode & 0o077) && await realpath(store) === store) {
			await access(store, constants.R_OK | constants.W_OK | constants.X_OK);
			return store;
		}
	} catch {}
	throw new Error(`The microVM folder at ${dirname(store)} is unavailable. Reconnect the drive and check its permissions.`);
}

type Call = (args: string[]) => Promise<string>;
const system = z.object({ paths: z.object({ appRoot: z.string().refine(isAbsolute) }) });

/** The running service supplies its root. Other workspaces and its shared images stay in place. */
export async function appleContainers(call: Call): Promise<string> {
	const { paths } = system.parse(JSON.parse(await call(["system", "status", "--format", "json"])));
	return join(await realpath(paths.appRoot), "containers");
}

const appleRoot = (containers: string, name: string) => join(containers, name, "rootfs.ext4");
const externalRoot = (store: string, name: string) => join(store, name, "rootfs.ext4");

/**
 * Apple's container materializes its sparse ext4 disk on first boot. Only a new guest running
 * sleep may be placed, stopped, before any chat attaches. Replace the original atomically after
 * a complete sparse copy. A failed copy leaves the engine's original intact.
 */
export async function placeAppleDisk(store: string, name: string, call: Call, signal?: AbortSignal): Promise<void> {
	const source = appleRoot(await appleContainers(call), name);
	const target = externalRoot(await checkStore(store), name);
	const link = source + "." + randomUUID();
	const original = await lstat(source);
	if (!original.isFile() || await realpath(source) !== source) throw new Error("Unexpected Apple container disk layout.");
	await mkdir(dirname(target), { mode: 0o700 });
	try {
		const copy = Bun.spawn(["/bin/cp", "-c", source, target], {
			stdin: "ignore", stdout: "ignore", stderr: "pipe", ...(signal ? { signal } : {}),
		});
		const [message, code] = await Promise.all([new Response(copy.stderr).text(), copy.exited]);
		if (code !== 0 || (await lstat(target)).size !== original.size) {
			throw new Error(`Could not place the microVM disk. ${message.trim()}`);
		}
		await symlink(target, link);
		await rename(link, source);
	} catch (error) {
		await rm(link, { force: true });
		await rm(dirname(target), { recursive: true, force: true });
		throw error;
	}
}

export async function appleDisk(containers: string, name: string, store?: string) {
	const block = appleRoot(containers, name);
	const path = await realpath(block);
	if (store && path !== externalRoot(await checkStore(store), name)) {
		throw new Error("The microVM disk does not match the channel’s storage folder.");
	}
	const info = await stat(path);
	if (!info.isFile()) throw new Error("The microVM disk is unavailable.");
	return { info, folder: dirname(dirname(path)), external: path !== block };
}

/** A Kata guest gets its own empty work and cache directories, never a host checkout. */
export async function kataVolumes(store: string, name: string, lanes?: string) {
	const base = join(await checkStore(store), name);
	await mkdir(base, { mode: 0o700 });
	const mounts: string[] = [];
	try {
		for (const [part, target] of [["cache", "/root/.cache"], ["lanes", lanes]] as const) {
			if (!target) continue;
			const source = join(base, part);
			await mkdir(source, { mode: 0o700 });
			if (source.includes(":") || target.includes(":")) throw new Error("Choose a folder without a colon for Kata.");
			mounts.push("--volume", `${source}:${target}:rw`);
		}
		return mounts;
	} catch (error) {
		await rm(base, { recursive: true, force: true });
		throw error;
	}
}
