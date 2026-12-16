import { Identity } from "@neuve/records-core/capture";
import { parseCliArgs, unknownCommandRefusal, usageFailure } from "@neuve/runtime/failure";

/** Reads the inherited chat at module load, before host setup removes it from the process. */
export const inheritedAceChat = process.env[Identity.ACE_CHAT_VARIABLE];

const OPTIONS = {
	project: { type: "string" },
	name: { type: "string" },
	model: { type: "string" },
	effort: { type: "string" },
	hosted: { type: "string" },
	local: { type: "boolean" },
	compute: { type: "boolean" },
	chat: { type: "string" },
	after: { type: "string" },
	once: { type: "boolean" },
	timeout: { type: "string" },
	port: { type: "string" },
	all: { type: "boolean" },
	plans: { type: "boolean" },
	choice: { type: "string" },
	builds: { type: "boolean" },
	team: { type: "boolean" },
	detach: { type: "boolean" },
	yes: { type: "boolean" },
	now: { type: "boolean" },
	channel: { type: "string" },
	trace: { type: "string" },
	level: { type: "string" },
	since: { type: "string" },
	grep: { type: "string" },
	lines: { type: "string", short: "n" },
	follow: { type: "boolean", short: "f" },
	json: { type: "boolean" },
	loopback: { type: "boolean" },
	demo: { type: "string" },
	help: { type: "boolean", short: "h" },
	version: { type: "boolean" },
} as const;

const COMMANDS = [
	"agents", "answer", "archive", "ask", "backup", "chat", "delete", "desktop",
	"directory", "export", "fork", "help", "import", "info", "key", "kill",
	"logs", "ls", "model", "models", "move", "new", "open", "plan", "project", "routing",
	"rename", "restore", "say", "serve", "stop", "tab", "tabs", "unarchive",
	"watch", "web",
];

const durationUnit = { s: 1e3, m: 6e4, h: 36e5, d: 864e5 };

export function durationMs(value: string): number | undefined {
	const match = /^(\d+)([smhd])$/.exec(value);
	if (match) return Number(match[1]) * durationUnit[match[2] as keyof typeof durationUnit];
}

export type WatchOnce = { after: number; duration: string; milliseconds: number };

export function parseHostArgs(args: readonly string[], name: string, extensions: readonly string[] = []) {
	const parsed = parseCliArgs(name, { args, allowPositionals: true, options: OPTIONS });
	const [command] = parsed.positionals;
	const known = [...COMMANDS, ...extensions];
	if (command && !parsed.values.help && !parsed.values.version && !known.includes(command))
		throw unknownCommandRefusal(command, name, known);
	if (parsed.values.port !== undefined && !parsed.values.help && !parsed.values.version) {
		const port = Number(parsed.values.port);
		if (!/^\d+$/.test(parsed.values.port) || port > 65535 || (port === 0 && command !== "serve"))
			throw usageFailure("Invalid host port");
	}
	const { after: value, once, timeout, help, version, json, detach } = parsed.values;
	if (!help && !version && command === "ask" && json && !detach)
		throw usageFailure(`${name} ask --json requires --detach.`);
	if (help || version || (value === undefined && !once && timeout === undefined))
		return { ...parsed, after: undefined, wait: undefined };
	if (command !== "watch") {
		const option = value !== undefined ? "--after" : once ? "--once" : "--timeout";
		throw usageFailure(`${option} applies only to ${name} watch.`);
	}
	if (timeout !== undefined && !once) throw usageFailure("--timeout requires --once.");
	if (value === undefined) throw usageFailure("--once requires --after.");
	const after = Number(value);
	if (!/^\d+$/.test(value) || !Number.isSafeInteger(after))
		throw usageFailure("--after needs a nonnegative entry ID.");
	if (!once) return { ...parsed, after, wait: undefined };
	const duration = timeout === undefined ? "30m" : /^\d+$/.test(timeout) ? `${timeout}s` : timeout;
	const milliseconds = durationMs(duration);
	if (milliseconds === undefined || milliseconds < 1 || milliseconds > 2_147_483_647)
		throw usageFailure("--timeout takes a positive duration such as 10m or 2h, or seconds up to 2147483.");
	return { ...parsed, after, wait: { after, duration, milliseconds } satisfies WatchOnce };
}
