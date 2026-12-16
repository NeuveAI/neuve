import { readFile } from "node:fs/promises";
import { z } from "zod";

/** Bind mounts, images and saved clones belong to this machine, even with a remote Docker context. */
export const docker = ["docker", "--host=unix:///var/run/docker.sock"];
export const localContainer = process.platform === "linux" ? "docker" : "container";
export const containerCommand = (container: string) => container === "docker" ? docker : [container];

type Call = (args: string[]) => Promise<string>;
type Result = { code: number; stdout: string; stderr: string };
const labels = z.record(z.string(), z.string());
const apple = z.object({
	configuration: z.object({ id: z.string().min(1), labels: labels.default({}) }),
	status: z.object({ state: z.string() }),
});

// Docker's full inspection includes the container's environment. Ask only for ownership and state.
const format = '{"name":{{json .Name}},"labels":{{json .Config.Labels}},"runtime":{{json .HostConfig.Runtime}},"state":{{json .State.Status}}}';
const metadata = z.object({ name: z.string(), labels: labels.nullable(), runtime: z.string(), state: z.string() });
function inspectDocker(line: string) {
	const { name, labels, runtime, state } = metadata.parse(JSON.parse(line));
	if (runtime !== "kata") throw new Error(`Refusing ${name}: it does not use Kata Containers.`);
	return { configuration: { id: name.replace(/^\//, ""), labels: labels ?? {} }, status: { state } };
}

/** The guest image and exec protocol are shared. Only VM lifecycle commands and receipts differ. */
export function isolateRuntime(container: string = localContainer) {
	const kata = container === "docker";
	const cli = containerCommand(container);
	const inspect = (names: string[]) => ["container", "inspect", "--format", format, ...names];
	const missing = (message: string) => kata ? /no such container:/i.test(message) : /not found/i.test(message);
	return {
		cli,
		name: kata ? "Kata Containers" : "Apple's container",
		run: [...cli, "run", ...(kata ? ["--runtime=kata", "--cpus=2"] : [])],
		build: (image: string, recipe: string) => [...cli, "build", "-t", image, ...(kata ? ["--file", `${recipe}/Containerfile`] : []), recipe],
		remove: (name: string) => [kata ? "rm" : "delete", "--force", name],
		missing,
		async state(name: string, channel: string, chat: number, run: (argv: string[]) => Promise<Result>) {
			const result = await run([...cli, ...(kata ? inspect([name]) : ["inspect", name])]);
			if (result.code !== 0) {
				if (missing(result.stderr)) return "missing";
				throw new Error(`${container} inspect failed: ${result.stderr.trim() || `exit ${result.code}`}`);
			}
			if (!kata) return z.object({ status: apple.shape.status }).parse(JSON.parse(result.stdout)[0]).status.state;
			const { configuration: info, status } = inspectDocker(result.stdout);
			if (info.id !== name || info.labels["neuve.channel"] !== channel || info.labels["neuve.chat"] !== String(chat)) {
				throw new Error(`Refusing ${name}: its labels do not match this chat.`);
			}
			return status.state;
		},
		async list(call: Call, channel?: string) {
			if (!kata) return z.array(apple).parse(JSON.parse(await call(["list", "--all", "--format", "json"]) || "[]"));
			const names = await call(["ps", "--all", "--filter", channel ? `label=neuve.channel=${channel}` : "label=neuve.channel",
				"--filter", "label=neuve.chat", "--format", "{{.Names}}"]);
			const owned = names.split(/\s+/).filter(name => /^neuve-[a-f0-9]{12}-[1-9]\d*$/.test(name));
			if (!owned.length) return [];
			return (await call(inspect(owned))).trim().split("\n").map(inspectDocker);
		},
		/** A Docker runtime name is an administrator-defined alias. Check the kernel before serving a chat. */
		async verify(name: string, call: Call) {
			if (!kata) return;
			const path = "/proc/sys/kernel/random/boot_id";
			const host = (await readFile(path, "utf8")).trim();
			const guest = (await call(["exec", name, "cat", path])).trim();
			if (!z.uuid().safeParse(guest).success || guest === host) {
				throw new Error("Docker did not start a separate guest kernel. Check the kata runtime.");
			}
		},
	};
}
