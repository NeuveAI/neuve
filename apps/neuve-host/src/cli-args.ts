import { parseCliArgs, unknownCommandRefusal, usageFailure } from "@neuve/runtime/failure";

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
	"logs", "ls", "model", "models", "move", "new", "open", "plan", "project",
	"rename", "restore", "say", "serve", "stop", "tab", "tabs", "unarchive",
	"watch", "web",
];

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
	const value = parsed.values.after;
	if (value === undefined || parsed.values.help || parsed.values.version)
		return { ...parsed, after: undefined };
	if (command !== "watch") throw usageFailure(`--after applies only to ${name} watch.`);
	const after = Number(value);
	if (!/^\d+$/.test(value) || !Number.isSafeInteger(after))
		throw usageFailure("--after needs a nonnegative entry ID.");
	return { ...parsed, after };
}
