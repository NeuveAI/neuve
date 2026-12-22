import { readFile } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { dirname, join } from "node:path";
import { localDocker } from "@neuve/runtime/local-docker";
import { z } from "zod";
import {
	appleContainers, appleDisk, cancelRemoval, checkStore, discardGuest, guestFolder, kataVolumes, markRemoval,
	pendingGuest, pendingGuests, publishGuest, stageAppleDisk, storeLabel,
} from "./vm-disks";

export const localContainer = process.platform === "linux" ? "docker" : "container";
/** Hosted guests have their own Git export, even on a workspace using the native VM runtime. */
export type Container = string | { root: string; acceleration?: "kvm"; store?: string } | { store: string };
export const hostedContainer = (container: Container): container is Extract<Container, { root: string }> =>
	typeof container === "object" && "root" in container;
const engine = (container: Container) => typeof container === "string" ? container : hostedContainer(container) && container.acceleration || localContainer;
export const containerCommand = (container: Container) => hostedContainer(container) && container.acceleration
	? ["/usr/bin/python3", "-I", "/opt/neuve/guest/guest.py", container.root, container.acceleration,
		...(container.store ? ["--storage", container.store] : [])]
	: engine(container) === "docker" ? localDocker : [engine(container)];

type Guest = {
	name: string;
	memory: string;
	channel: string;
	chat: number;
	image: string;
	lanes?: string;
	project?: string;
	mounts: { source: string; target: string }[];
};
type Call = (args: string[], signal?: AbortSignal) => Promise<string>;
type Result = { code: number; stdout: string; stderr: string };
const labels = z.record(z.string(), z.string());
const machine = z.object({
	configuration: z.object({ id: z.string().min(1), labels: labels.default({}) }),
	status: z.object({ state: z.string() }),
});

// Docker's full inspection includes the container's environment. Ask only for ownership and state.
const format = '{"name":{{json .Name}},"labels":{{json .Config.Labels}},"runtime":{{json .HostConfig.Runtime}},"state":{{json .State.Status}}}';
const dockerMissing = /(?:^|: )no such container: (\S+)$/i;
const metadata = z.object({ name: z.string(), labels: labels.nullable(), runtime: z.string(), state: z.string() });
function inspectDocker(line: string) {
	const { name, labels, runtime, state } = metadata.parse(JSON.parse(line));
	if (runtime !== "kata") throw new Error(`Refusing ${name}: it does not use Kata Containers.`);
	return { configuration: { id: name.replace(/^\//, ""), labels: labels ?? {} }, status: { state } };
}

/** The guest image and exec protocol are shared. Only VM lifecycle commands and receipts differ. */
export function isolateRuntime(container: Container = localContainer) {
	const kata = engine(container) === "docker";
	const kvm = hostedContainer(container) && container.acceleration === "kvm";
	const store = typeof container === "object" ? container.store : undefined;
	const location = kvm ? undefined : storeLabel(store);
	const cli = containerCommand(container);
	const inspect = (names: string[]) => ["container", "inspect", "--format", format, ...names];
	const missing = (message: string) => kvm ? message.trim() === "Guest not found" : kata ? dockerMissing.test(message.trim()) : /not found/i.test(message);
	return {
		cli,
		kvm,
		kata,
		store,
		name: kvm ? "QEMU with KVM" : kata ? "Kata Containers" : "Apple's container",
		/** Remove only a newly created, empty guest after a failed boot. A name collision is never ours. */
		async create(root: string, guest: Guest, call: Call, signal?: AbortSignal) {
			const { name, memory, channel, chat, image, mounts } = guest;
			if (store) await checkStore(store);
			const args = [
				"--name", name, "--memory", memory,
				"--label", `neuve.channel=${channel}`, "--label", `neuve.chat=${chat}`,
				...(location ? ["--label", `neuve.store=${location}`] : []),
				...(kata && store ? await kataVolumes(store, name, guest.lanes) : []),
				...mounts.flatMap(({ source, target }) => ["-v", `${source}:${target}:ro`]), image, "sleep", "infinity",
			];
			if (!kata && !kvm) {
				const place = store ? await stageAppleDisk(store, name) : undefined;
				await call(["run", "--detach", ...args]);
				if (store && place) {
					try {
						await call(["stop", "--time", "1", name]);
						await place(call, signal);
						await call(["start", name]);
						await publishGuest(store, name);
					} catch (error) {
						await call(this.remove(name), AbortSignal.timeout(10_000))
							.then(() => this.discard(name)).catch(() => {});
						throw error;
					}
				}
				return;
			}
			// Docker otherwise copies the user's proxy settings, including credentials, into new guests.
			let id: string;
			try {
				id = kvm ? await call(["create", name, JSON.stringify(guest)]).then(() => name) : z.string().regex(/^[a-f0-9]{64}$/).parse((await call([
					"--config", join(root, "docker"), "create", "--runtime=kata", "--pull=never",
					`--cpus=${Math.min(2, availableParallelism())}`, ...args,
				])).trim());
			} catch (error) {
				if (kata && store) await this.discard(name);
				throw error;
			}
			try {
				await call(["start", id]);
				await this.verify(id, call);
				if (kata && store && guest.project) {
					// Provision the guest's own home and clone parent once, before an agent can attach.
					await call(["exec", "--user", "0:0", id, "sh", "-ec", [
						'ln -s /neuve/server/neuve /usr/local/bin/neuve',
						'install -d -o "$1" -g "$2" /home/neuve',
						'mkdir -p -- "$3" && chown "$1:$2" -- "$3"',
						'getent passwd "$1" >/dev/null || echo "neuve:x:$1:$2::/home/neuve:/bin/sh" >>/etc/passwd',
					].join("\n"), "sh", String(process.getuid!()), String(process.getgid!()), dirname(guest.project)]);
				}
				if (kata && store) await publishGuest(store, name);
			} catch (error) {
				await call(this.remove(id), AbortSignal.timeout(10_000)).then(() => this.discard(name)).catch(() => {});
				throw error;
			}
		},
		build: (image: string, recipe: string) => [...cli, "build", "-t", image, ...(kata ? ["--builder", "default", "--file", `${recipe}/Containerfile`] : []), recipe],
		remove: (name: string) => kvm ? ["remove", name] : [kata ? "rm" : "delete", "--force", name],
		async pending() {
			return store && !kvm ? pendingGuests(store) : [];
		},
		async removing(name: string) {
			if (store && !kvm) await markRemoval(store, name, kata);
		},
		async retained(name: string) {
			if (store && !kvm) await cancelRemoval(store, name);
		},
		/** Native engines remove their own bundle only. KVM removes the whole guest with its disk. */
		async discard(name: string) {
			if (store && !kvm) await discardGuest(store, name, kata);
		},
		missing,
		async state(name: string, channel: string, chat: number, run: (argv: string[]) => Promise<Result>) {
			if (store) await checkStore(store);
			const result = await run([...cli, ...(kata ? inspect([name]) : ["inspect", name])]);
			if (result.code !== 0) {
				if (missing(result.stderr)) return store && !kvm && pendingGuest(store, name) ? "residue" : "missing";
				throw new Error(`${this.name} inspect failed: ${result.stderr.trim() || `exit ${result.code}`}`);
			}
			const { configuration: info, status } = kata ? inspectDocker(result.stdout) : machine.parse(JSON.parse(result.stdout)[0]);
			if (info.id !== name || info.labels["neuve.channel"] !== channel || info.labels["neuve.chat"] !== String(chat)
				|| info.labels["neuve.store"] !== location) {
				throw new Error(`Refusing ${name}: its labels do not match this chat.`);
			}
			if (store && !kvm) {
				await guestFolder(store, name, kata);
				const starting = pendingGuest(store, name) === "starting";
				if (!kata) await appleDisk(await appleContainers(async args => (await run([...cli, ...args])).stdout), name, store, starting);
				if (starting) return "unplaced";
				await cancelRemoval(store, name);
			}
			return status.state;
		},
		async list(call: Call, channel?: string) {
			if (!kata) {
				const args = kvm ? (channel ? ["list", channel] : ["list"]) : ["list", "--all", "--format", "json"];
				return z.array(machine).parse(JSON.parse(await call(args)));
			}
			const names = await call(["ps", "--all", "--filter", channel ? `label=neuve.channel=${channel}` : "label=neuve.channel",
				"--filter", "label=neuve.chat", "--format", "{{.Names}}"]);
			const candidates = new Set(names.split(/\s+/).filter(name => /^neuve-[a-f0-9]{12}-[1-9]\d*$/.test(name)));
			// Docker fails the whole inspection if another workspace removes even one listed guest.
			while (candidates.size) {
				let lines: string;
				try {
					lines = await call(inspect([...candidates]));
				} catch (error) {
					if (!(error instanceof Error)) throw error;
					for (const line of error.message.trim().split("\n")) {
						const gone = dockerMissing.exec(line)?.[1];
						if (!gone || !candidates.delete(gone)) throw error;
					}
					continue;
				}
				return lines.trim().split("\n").map(inspectDocker);
			}
			return [];
		},
		/** A runtime label cannot establish kernel isolation. Check each Linux guest before serving a chat. */
		async verify(name: string, call: Call) {
			if (!kata && !kvm) return;
			const path = "/proc/sys/kernel/random/boot_id";
			const host = (await readFile(path, "utf8")).trim();
			const guest = (await call(["exec", name, "cat", path])).trim();
			if (!z.uuid().safeParse(guest).success || guest === host) {
				throw new Error(`${this.name} did not start a separate guest kernel.`);
			}
		},
	};
}
