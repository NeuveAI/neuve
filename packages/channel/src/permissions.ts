import { parse, type SimpleCommand, type TimeClause, type Word, type WordPart } from "@aliou/sh";
import { homedir } from "node:os";
import { basename, normalize, resolve } from "node:path";
import type { ChannelPermissions } from "./protocol";

export type CommandDecision = "allow" | "ask" | "default" | { deny: string };

/** Only * is special. A trailing argument wildcard also matches the command with no arguments. */
function matches(command: string, pattern: string): boolean {
	if (pattern.endsWith(" *") && command === pattern.slice(0, -2)) return true;
	const parts = pattern.split("*");
	if (parts.length === 1) return command === pattern;
	const start = parts.shift()!;
	const end = parts.pop()!;
	if (!command.startsWith(start) || !command.endsWith(end)) return false;
	let offset = start.length;
	for (const part of parts) {
		const next = command.indexOf(part, offset);
		if (next < 0) return false;
		offset = next + part.length;
	}
	return offset <= command.length - end.length;
}

const roots = new Set([
	"/", ".", "..", "*", "~", "$HOME", "$PWD", homedir(), "/root", "/Users", "/home",
	"/System", "/Library", "/Applications", "/Volumes", "/usr", "/etc", "/var", "/bin", "/sbin", "/boot",
]);

type Workspace = { folder: string; project: string };

function protectedFolder(arg: string, workspace?: Workspace) {
	const path = normalize(arg.replace(/\/\*+$/, "/")).replace(/(.)\/$/, "$1");
	if (roots.has(path) || basename(path) === ".git" || /^\/(?:Users|home)\/[^/]+$/.test(path)) return true;
	if (!workspace) return false;
	const target = resolve(workspace.folder, path);
	return [workspace.folder, workspace.project].some(root => root === target || root.startsWith(target + "/"));
}

function destructive([program, ...args]: string[], coordinator: boolean, workspace?: Workspace): string | undefined {
	if (program === "git" && args[0] === "push") {
		if (args.some(arg => /^(?:--(?:mirror|delete|prune)|-[^-]*d.*|:.*)$/.test(arg)))
			return "Deleting remote branches is blocked. Push only your lane branch.";
		if (!coordinator && args.some(arg => /^(?:--force(?:-with-lease(?:=.*)?|-if-includes)?|-[^-]*f.*|\+.*)$/.test(arg)))
			return "Only the coordinator of an approved plan can force-push. Integrate the remote changes and push normally.";
	}
	if (program === "rm" && args.some(arg => arg === "--recursive" || /^-[^-]*[rR]/.test(arg))) {
		if (args.some(arg => protectedFolder(arg, workspace)))
			return "Recursive removal of a whole checkout, home or system folder is blocked. Name a specific subfolder.";
	}
	if (program?.startsWith("mkfs.") || program === "mkfs" ||
		(program === "diskutil" && /^(eraseDisk|partitionDisk|eraseVolume)$/i.test(args[0] ?? "")) ||
		(program === "dd" && args.some(arg => /^of=\/dev\/(?:r?disk|sd|nvme|vd)/.test(arg))))
		return "Overwriting a disk is blocked. Use a file in your work lane.";
}

// Options whose next word belongs to the wrapper, not the command it runs.
const wrapperOptions = new Map<string, string[]>([
	["command", []], ["builtin", []], ["noglob", []], ["exec", ["-a"]], ["nohup", []],
	["env", ["-u", "-C", "--chdir", "--unset"]],
	["sudo", ["-u", "-g", "-C", "-D", "-h", "-p", "-R", "-T", "--user", "--group", "--chdir", "--prompt", "--chroot"]],
	["timeout", ["-k", "-s", "--kill-after", "--signal"]],
	["time", ["-f", "-o", "--format", "--output"]],
	["nice", ["-n", "--adjustment"]],
	["stdbuf", ["-i", "-o", "-e", "--input", "--output", "--error"]],
	["xargs", ["-a", "-d", "-E", "-I", "-J", "-L", "-n", "-P", "-R", "-S", "-s",
		"--arg-file", "--delimiter", "--max-lines", "--max-args", "--max-procs", "--max-chars", "--process-slot-var"]],
]);

function wrappedCommand(args: string[], at: number) {
	const name = basename(args[at]!).replace(/^g(timeout|nice|stdbuf|time|xargs)$/, "$1");
	const options = wrapperOptions.get(name);
	if (!options) return;
	let i = at + 1;
	while (args[i]?.startsWith("-")) {
		const flag = args[i++]!;
		if (flag === "--") break;
		if (name === "command" && /^-p*[vV]/.test(flag)) return;
		if (options.includes(flag)) i++;
	}
	if (name === "timeout") i++; // duration
	if (name === "env" || name === "sudo") while (/^\w+=/.test(args[i] ?? "")) i++;
	return i < args.length ? i : undefined;
}

/**
 * Render each word as written, with every expansion still unexpanded. `expanded` holds the words with an
 * expansion. `computed` gives, per word, where the text the shell computes ends: the end of a quoted
 * expansion, or Infinity when an unquoted expansion, glob or brace may change the whole word.
 */
function shellWords(words: Word[], offset: number) {
	const expanded = new Set<number>();
	const computed = new Map<number, number>();
	const args = words.map((w, index) => {
		const at = index + offset;
		let text = "";
		const add = (parts: WordPart[], quoted: boolean) => {
			for (const part of parts) {
				if (part.type === "DblQuoted") add(part.parts, true);
				else if (part.type === "Literal" || part.type === "SglQuoted") {
					text += part.value;
					if (!quoted && part.type === "Literal" && /[*?]|\[.*\]|\{.*(?:,|\.\.).*\}/.test(part.value)) computed.set(at, Infinity);
				} else {
					expanded.add(at);
					// A nested shell reparses this text, so every expansion must still read as one.
					text += part.type === "ParamExp" ? "$" + part.param.value : "$?";
					computed.set(at, quoted ? Math.max(computed.get(at) ?? 0, text.length) : Infinity);
				}
			}
		};
		add(w.parts, false);
		return text;
	});
	return { args, expanded, computed };
}

/** Keep global Git options out of the matched subcommand, but check push defaults they supply. */
function gitCommand(args: string[], index: number, expanded: Set<number>, computed: Map<number, number>, forms: Set<string>) {
	const defaults: string[] = [];
	let dynamic = false;
	while (args[index]?.startsWith("-")) {
		const flag = args[index++]!;
		if (["-C", "--git-dir", "--work-tree", "--namespace", "--exec-path"].includes(flag)) index++;
		if (/^--config-env=remote\..+\.(push|mirror)=/i.test(flag)) dynamic = true;
		if (!flag.startsWith("-c")) continue;
		const config = flag === "-c" ? args[index++] ?? "" : flag.slice(2);
		const push = /^remote\..+\.push=(.+)$/i.exec(config);
		if (push) defaults.push(push[1]!);
		if (/^remote\..+\.mirror(?:=(?:true|yes|on|1))?$/i.test(config)) defaults.push("--mirror");
		if (/^remote\..+\.(push|mirror)=/i.test(config) && expanded.has(index - 1)) dynamic = true;
	}
	if (computed.has(index)) return;
	const command = ["git", ...args.slice(index)];
	if (command[1] !== "push") return command;
	if (dynamic || [...expanded].some(arg => arg > index)) return;
	if (defaults.length) forms.add(command.join(" "));
	return command.concat(defaults);
}

/** Parse shell structure without expanding variables or executing any part of the command. */
export function commandDecision(source: string, rules: ChannelPermissions, coordinator: boolean, workspace?: Workspace): CommandDecision {
	let ask = false;
	let allowed = true;
	let calls = 0;
	function inspect(text: string, depth: number): string | undefined {
		if (depth > 8) return "Too many nested shells. Run the inner commands directly.";
		const pending: unknown[] = [parse(text, { dialect: "bash" }).ast];
		const timed = new Map<number, number>();
		while (pending.length) {
			const node = pending.pop();
			if (!node || typeof node !== "object") continue;
			for (const value of Object.values(node)) if (value && typeof value === "object") pending.push(value);
			if (!("type" in node)) continue;
			if (node.type === "Redirect" || node.type === "Assignment") allowed = false;
			if (node.type === "TimeClause") {
				// Bash parses the time keyword separately and leaves -p with the command.
				const { command, pos } = node as TimeClause;
				if (pos && command.pos) timed.set(command.pos.offset, pos.offset);
			}
			if (node.type !== "SimpleCommand") continue;
			const { words, pos, end } = node as SimpleCommand;
			if (!words?.length) continue;
			const time = pos && timed.get(pos.offset);
			const offset = time === undefined ? 0 : 1;
			const { args, expanded, computed } = shellWords(words, offset);
			if (expanded.size) allowed = false;
			if (offset) args.unshift("time");
			const original = args.join(" ");
			const written = pos && end ? text.slice(time ?? pos.offset, end.offset) : original;
			const forms = new Set([written, original]);
			let first = 0;
			for (let wrappers = 0; ; wrappers++) {
				// The rules can only check a program whose name the shell does not compute.
				if ((computed.get(first) ?? -1) > args[first]!.lastIndexOf("/"))
					return "Write the program name literally so the channel can check it. Quote any variable in its folder.";
				const next = wrappedCommand(args, first);
				if (next === undefined) break;
				if (wrappers >= 8) return "Too many nested commands. Run the inner command directly.";
				allowed = false;
				first = next;
				forms.add(args.slice(first).join(" "));
				const start = words[first - offset]?.pos;
				if (start && end) forms.add(text.slice(start.offset, end.offset));
			}
			const program = basename(args[first]!);
			const command = program === "git"
				? gitCommand(args, first + 1, expanded, computed, forms)
				: [program, ...args.slice(first + 1)];
			if (!command) return "Use a literal Git subcommand and literal git push arguments so the channel can check the remote update.";
			const block = destructive(command, coordinator, workspace);
			if (block) return block;
			forms.add(command.join(" "));
			for (const form of forms) {
				if (rules.deny.some(pattern => matches(form, pattern))) return "A channel permission blocks this command. Choose a permitted operation.";
				ask ||= rules.ask.some(pattern => matches(form, pattern));
			}
			if (program === "eval") {
				allowed = false;
				const nested = inspect(command.slice(command[1] === "--" ? 2 : 1).join(" "), depth + 1);
				if (nested) return nested;
				continue;
			}
			// Inspect a nested shell's command string before considering any automatic grant.
			if (/^(?:bash|sh|zsh|dash|ksh)$/.test(program)) {
				const option = command.findIndex(arg => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(arg));
				const script = option > 0 && command[option + 1];
				if (script) {
					if (option !== 1 || command.length !== 3 || !/^(?:\/(?:usr\/)?bin\/)?\w+$/.test(args[first]!))
						allowed = false;
					const nested = inspect(script, depth + 1);
					if (nested) return nested;
					continue;
				}
			}
			calls++;
			// The joined words stand for the command only when no word holds a space, a quote or a backslash, or is empty.
			const plain = args.every(arg => /^[^\s"'\\]+$/.test(arg));
			allowed &&= rules.allow.some(pattern => matches(written, pattern) || (plain && matches(original, pattern)));
		}
	}
	try {
		const deny = inspect(source, 0);
		if (deny) return { deny };
	} catch {
		return { deny: "Could not read the shell command. Split it into simpler commands and try again." };
	}
	if (ask) return "ask";
	if (rules.mode === "full-access" || (calls > 0 && allowed)) return "allow";
	return rules.mode === "ask" ? "ask" : "default";
}
