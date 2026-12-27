import { parse, type Assignment, type CmdSubst, type DeclClause, type Program, type Redirect, type SimpleCommand, type TimeClause, type Word, type WordPart } from "@aliou/sh";
import { homedir } from "node:os";
import { basename, isAbsolute, normalize, relative, resolve, sep } from "node:path";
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
	"/", ".", "..", homedir(), "/root", "/Users", "/home",
	"/System", "/Library", "/Applications", "/Volumes", "/usr", "/etc", "/var", "/bin", "/sbin", "/boot",
	"/private", "/private/etc", "/private/var", "/private/tmp", "/tmp",
].map(path => path.toLowerCase()));

/** Relative paths start in the command's folder. The chat's assigned lane stays protected even when the two differ. */
type Workspace = { folder: string; lane: string; project: string; planBranch?: string | undefined };

function expandHome(path: string) {
	return path.replace(/^(?:~|\$HOME)(?=\/|$)/, homedir);
}

function outside(path: string) {
	return path === ".." || path.startsWith(".." + sep) || isAbsolute(path);
}

function protectedFolder(arg: string, workspace?: Workspace) {
	// shellWords renders both quoted and braced HOME expansions as $HOME.
	const expanded = expandHome(arg);
	const written = normalize(expanded.replace(/\/\*+$/, "/")).replace(/(.)\/$/, "$1");
	if (["*", "~", "$HOME", "$PWD"].includes(written)) return true;
	// The checker cannot determine whether the target volume distinguishes case.
	const target = (workspace ? resolve(workspace.folder, written) : written).toLowerCase();
	if (roots.has(target) || basename(target) === ".git" || /^\/(?:users|home)\/[^/]+$/.test(target)) return true;
	if (!workspace) return false;
	return [workspace.folder, workspace.lane, workspace.project].some(root => !outside(relative(target, root.toLowerCase())));
}

const shellPattern = /[*?]|\[.*\]|\{.*(?:,|\.\.).*\}/;

/** On macOS, Bash can expand a hidden-name pattern to .. or .git inside a known folder. */
function protectedRemoval(arg: string, computed: boolean, workspace?: Workspace) {
	if (protectedFolder(arg, workspace)) return true;
	if (!computed) return false;
	const pattern = arg.search(shellPattern);
	if (pattern < 0) return false;
	const folder = arg.slice(0, arg.lastIndexOf("/", pattern) + 1) || ".";
	return protectedFolder(folder, workspace) || arg.slice(folder.length).split("/").some(part =>
		/(?:^|[{,])\.\.(?:[,}]|$)/.test(part) || (/(?:^|[{,])\./.test(part) && shellPattern.test(part)));
}

const forceOptions = ["--force", "--force-with-lease", "--force-if-includes"];
const deleteOptions = ["--mirror", "--delete", "--prune"];

/** Git and GNU utilities accept abbreviated long options. Count ambiguous prefixes too, but leave -- alone. */
function longOption(arg: string, names: string[]) {
	if (!arg.startsWith("--")) return;
	const name = arg.split("=", 1)[0]!;
	if (name.length > 2) return names.find(option => option.startsWith(name));
}

function recursive(arg: string) {
	return longOption(arg, ["--recursive"]) || /^-[^-]*[rR]/.test(arg);
}

function destructive([program, ...args]: string[], coordinator: boolean): string | undefined {
	if (program === "git" && args[0] === "push") {
		if (args.some(arg => /^(?:-[^-]*d|:)/.test(arg) || longOption(arg, deleteOptions)))
			return "Deleting remote branches is blocked. Push only your lane branch.";
		if (!coordinator && args.some(arg => /^(?:-[^-]*f|\+)/.test(arg) || longOption(arg, forceOptions)))
			return "Only the coordinator of an approved plan can force-push. Integrate the remote changes and push normally.";
	}
	if (program?.startsWith("mkfs.") || program === "mkfs" ||
		(program === "diskutil" && /^(eraseDisk|partitionDisk|eraseVolume)$/i.test(args[0] ?? "")) ||
		(program === "dd" && args.some(arg => /^of=\/dev\/(?:r?disk|sd|nvme|vd)/.test(arg))))
		return "Overwriting a disk is blocked. Use a file in your work lane.";
}

function outsideFolder(target: string, workspace?: Workspace) {
	if (/^~[^/]/.test(target)) return true;
	const path = expandHome(target);
	if (!workspace) return outside(normalize(path));
	const resolved = resolve(workspace.folder, path);
	return outside(relative(workspace.folder, resolved)) || outside(relative(workspace.lane, resolved));
}

function unknownExpansion(expanded: Map<number, "home" | "other">, args: string[], first: number) {
	for (const [i, kind] of expanded)
		if (i >= first && (kind !== "home" || !/^\$HOME(?:\/|$)/.test(args[i]!))) return true;
	return false;
}

/** Default can require a person, never grant permission to leave the runtime sandbox. */
function askByDefault([program, ...args]: string[], source: string, unresolved: boolean, workspace?: Workspace): boolean {
	if (!program) return false;
	if (["doas", "su", "runuser", "pkexec", "ssh", "scp", "sftp", "curl", "wget", "rsync", "nc", "netcat"].includes(program)) return true;
	if (program === "rm" && args.some(recursive)) return true;
	if (program === "cd" && (args.length === 0 || args[0] === "-")) return true;
	if (["cd", "pushd", "rm", "mv", "cp", "ln", "mkdir", "rmdir", "touch", "tee", "truncate", "chmod", "chown"].includes(program))
		return unresolved || args.some(arg => outsideFolder(arg.replace(/^(?:--target-directory=|-t)/, ""), workspace));
	if (["npm", "pnpm", "yarn", "bun", "cargo"].includes(program))
		return args[0] === "publish" || ((args[0] === "npm" || args[0]?.startsWith("-") === true) && args.includes("publish"));
	if (program === "docker") return args[0] === "push";
	if (program === "gh") {
		// gh api switches from GET to POST when given fields or an input body.
		if (args[0] === "api") return unresolved || args.some(arg => /^-(?:[fFX]|-(?:field|raw-field|input|method)(?:=|$))/.test(arg));
		return args.some((group, i) => (group === "pr" && args[i + 1] === "merge") ||
			(group === "repo" && args[i + 1] === "delete") ||
			(group === "release" && ["create", "delete", "delete-asset", "edit", "upload"].includes(args[i + 1] ?? "")));
	}
	if (program !== "git") return false;
	switch (args[0]) {
		case "push":
			// The plan brief asks for this exact push. A different directory, ref or remote needs a decision.
			return !workspace?.planBranch || source.trim() !== `git push -u origin ${workspace.planBranch}`;
		case "reset": return unresolved || args.some(arg => longOption(arg, ["--hard", "--merge", "--keep"]));
		case "clean": return args[1] !== "--dry-run" && !/^-[dfiqxX]*n[dfinqxX]*$/.test(args[1] ?? "");
		case "restore": return true;
		case "worktree": return args[1] === "remove";
		case "rm": return unresolved || args.some(arg => /^-[^-]*f/.test(arg) || longOption(arg, ["--force"]));
		case "checkout":
			// Even a single name can restore a file. Use switch for an unambiguous change of branch.
			return args.length > 1 && !(args[1] === "-b" && args.length === 3 && !unresolved);
		case "switch": return unresolved || args.some(arg => /^-[^-]*[fC]/.test(arg) || longOption(arg, ["--force", "--force-create", "--discard-changes"]));
		case "branch": return args.some(arg => /^-[^-]*[dD]/.test(arg) || longOption(arg, ["--delete"]));
		case "stash": return args[1] === "drop" || args[1] === "clear";
		default: return false;
	}
}

/** Only required values can consume the next word. Optional values must be attached. */
type WrapperOptions = { flags: string[]; required?: string[]; optional?: string[] };
const utilityFlags = ["--help", "--version"];
const wrapperOptions = new Map<string, WrapperOptions>([
	["command", { flags: ["-p", "-v", "-V"] }],
	["builtin", { flags: [] }],
	["noglob", { flags: [] }],
	["exec", { flags: ["-c", "-l"], required: ["-a"] }],
	["nohup", { flags: utilityFlags }],
	["env", {
		flags: [...utilityFlags, "-0", "-i", "-v", "--null", "--ignore-environment", "--debug", "--list-signal-handling"],
		required: ["-u", "-C", "-P", "-a", "--chdir", "--unset", "--argv0"],
		optional: ["--block-signal", "--default-signal", "--ignore-signal"],
	}],
	["sudo", {
		flags: [...utilityFlags, "-A", "-B", "-b", "-E", "-e", "-H", "-i", "-K", "-k", "-l", "-N", "-n", "-P", "-S", "-s", "-V", "-v",
			"--askpass", "--bell", "--background", "--edit", "--set-home", "--login", "--remove-timestamp", "--reset-timestamp",
			"--list", "--no-update", "--non-interactive", "--preserve-groups", "--stdin", "--shell", "--validate"],
		required: ["-u", "-g", "-C", "-D", "-h", "-p", "-R", "-T", "-U", "--user", "--group", "--close-from", "--chdir",
			"--host", "--prompt", "--chroot", "--command-timeout", "--other-user"],
		optional: ["--preserve-env"],
	}],
	["timeout", { flags: [...utilityFlags, "-f", "-p", "-v", "--foreground", "--preserve-status", "--verbose"],
		required: ["-k", "-s", "--kill-after", "--signal"] }],
	["time", { flags: [...utilityFlags, "-a", "-h", "-l", "-p", "-q", "-v", "-V", "--append", "--portability", "--quiet", "--verbose"],
		required: ["-f", "-o", "--format", "--output"] }],
	["nice", { flags: utilityFlags, required: ["-n", "--adjustment"] }],
	["stdbuf", { flags: utilityFlags, required: ["-i", "-o", "-e", "--input", "--output", "--error"] }],
	["xargs", {
		flags: [...utilityFlags, "-0", "-o", "-p", "-r", "-t", "-x", "--null", "--open-tty", "--interactive", "--no-run-if-empty",
			"--verbose", "--exit", "--show-limits"],
		required: ["-a", "-d", "-E", "-I", "-J", "-L", "-n", "-P", "-R", "-S", "-s",
			"--arg-file", "--delimiter", "--max-args", "--max-procs", "--max-chars", "--process-slot-var"],
		optional: ["-e", "-i", "-l", "--eof", "--replace", "--max-lines"],
	}],
]);

function wrappedCommand(args: string[], at: number) {
	const name = basename(args[at]!).replace(/^g(timeout|nice|stdbuf|time|xargs)$/, "$1");
	const options = wrapperOptions.get(name);
	if (!options) return;
	let lookup = false;
	let changesFolder = false;
	let i = at + 1;
	while (args[i]?.startsWith("-")) {
		const flag = args[i++]!;
		if (flag === "--") break;
		if (name === "nice" && /^-[+-]?\d+$/.test(flag)) continue;
		if (flag === "-" && name !== "env") return "unreadable";
		const long = flag.startsWith("--");
		for (let j = 1; j < flag.length; j++) {
			const option = long ? flag.split("=", 1)[0]! : "-" + flag[j]!;
			if (options.required?.includes(option)) {
				if (option === "--chdir" || (name === "env" && option === "-C") || (name === "sudo" && option === "-D"))
					changesFolder = true;
				if (long ? flag === option : j + 1 === flag.length) i++;
				if (i > args.length) return "unreadable";
				break;
			}
			if (options.optional?.includes(option)) break;
			if (!options.flags.includes(option) || (long && flag !== option)) return "unreadable";
			if (name === "command" && (option === "-v" || option === "-V")) lookup = true;
			if (long) break;
		}
	}
	if (lookup) return;
	if (name === "timeout") i++; // duration
	if (name === "env" || name === "sudo") while (/^\w+=/.test(args[i] ?? "")) i++;
	return i < args.length ? { first: i, changesFolder } : undefined;
}

/**
 * Render each word without expanding it. Only a plain leading HOME can be resolved by protectedFolder.
 * `computed` gives, per word, where the text the shell computes ends: the end of a quoted
 * expansion, or Infinity when an unquoted expansion, glob or brace may change the whole word.
 */
function shellWords(words: Word[], offset: number) {
	const expanded = new Map<number, "home" | "other">();
	const computed = new Map<number, number>();
	const args = words.map((w, index) => {
		const at = index + offset;
		let text = "";
		const add = (parts: WordPart[], quoted: boolean) => {
			for (const part of parts) {
				if (part.type === "DblQuoted") add(part.parts, true);
				else if (part.type === "Literal" || part.type === "SglQuoted") {
					text += part.value === "\0" ? "!" : part.value;
					// A bracket or brace can close in a later part of the same word.
					if (!quoted && part.type === "Literal" && (shellPattern.test(part.value) ||
						(w.parts.length > 1 && /[\[{]/.test(part.value)))) computed.set(at, Infinity);
				} else {
					const home = !text && part.type === "ParamExp" && part.param.value === "HOME" &&
						!part.excl && !part.length && !part.index && !part.slice && !part.replace && !part.exp;
					expanded.set(at, home ? "home" : "other");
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

/** Global options from git(1). Only an attached value belongs to --exec-path. */
const gitOptions = new Map<string, "flag" | "value" | "config">([
	...["-v", "--version", "-h", "--help", "--exec-path", "--html-path", "--man-path", "--info-path",
		"-p", "--paginate", "-P", "--no-pager", "--no-replace-objects", "--no-lazy-fetch", "--no-optional-locks",
		"--no-advice", "--bare", "--literal-pathspecs", "--glob-pathspecs", "--noglob-pathspecs", "--icase-pathspecs"]
		.map(option => [option, "flag"] as const),
	...["-C", "--git-dir", "--work-tree", "--namespace", "--attr-source", "--list-cmds"]
		.map(option => [option, "value"] as const),
	["-c", "config"], ["--config-env", "config"],
]);

/** Match the subcommand without global options. Only display and identity settings can be ignored on pushes. */
function gitCommand(args: string[], index: number, computed: Map<number, number>, forms: Set<string>) {
	const defaults: string[] = [];
	let unreadablePush = false;
	while (args[index]?.startsWith("-")) {
		const flag = args[index++]!;
		const name = flag.startsWith("-c") ? "-c" : flag.split("=", 1)[0]!;
		const kind = gitOptions.get(name);
		if (!kind || computed.get(index - 1) === Infinity) return;
		if (flag === "--exec-path" && index < args.length) return;
		if (kind === "flag") continue;
		const value = flag === name ? args[index++] : flag.slice(name === "-c" ? 2 : name.length + 1);
		if (value === undefined || computed.get(index - 1) === Infinity) return;
		if (kind === "value") continue;
		if (computed.has(index - 1)) return;
		const key = value.split("=", 1)[0]!.trim();
		if (/^(?:alias|include|includeif)\./i.test(key)) return;
		if (/^(?:(?:color|user|advice)\.|core\.quotepath$)/i.test(key)) continue;
		const remote = name === "-c" && /^remote\.[^=]+\.(push|mirror)(?:=(.*))?$/i.exec(value);
		if (!remote) unreadablePush = true;
		else if (remote[1]!.toLowerCase() === "push") {
			if (remote[2]) defaults.push(remote[2]);
			else unreadablePush = true;
		} else if (!/^(?:false|no|off|0|)$/i.test(remote[2] ?? "true")) defaults.push("--mirror");
	}
	if (computed.has(index)) return;
	const command = ["git", ...args.slice(index)];
	if (command[1] !== "push") return command;
	if (unreadablePush || [...computed.keys()].some(arg => arg > index)) return;
	if (defaults.length) forms.add(command.join(" "));
	// A coordinator's force-push still has to satisfy rules written with the full option name.
	const literal = command.concat(defaults);
	forms.add(literal.join(" "));
	return literal.map(arg => {
		const option = longOption(arg, forceOptions);
		return option ? arg.replace(/^[^=]+/, option) : arg;
	});
}

/** A shell reads -c's script from the first operand after option processing. */
function shellScript(args: string[], first: number, computed: Map<number, number>) {
	let command = false;
	let i = first + 1;
	while (i < args.length) {
		if (computed.has(i)) return "unreadable";
		const flag = args[i]!;
		if (!/^[-+]/.test(flag)) break;
		i++;
		if (flag === "--" || flag === "-") break;
		if (/^--(noprofile|norc|posix|login|restricted|verbose|noediting)$/.test(flag)) continue;
		if (flag !== "--rcfile" && flag !== "--init-file") {
			if (!/^[-+][a-zA-Z]+$/.test(flag) || /[oO]./.test(flag)) return "unreadable";
			if (flag.startsWith("-") && flag.includes("c")) command = true;
			if (!/[oO]$/.test(flag)) continue;
		}
		if (i >= args.length || computed.has(i) || /^[-+]/.test(args[i]!)) return "unreadable";
		i++;
	}
	if (!command) return;
	return i < args.length && !computed.has(i) ? i : "unreadable";
}

/** Substitutions have local offsets except in fragments the parser already anchors to the source. */
function* shellNodes(ast: Program, text: string) {
	const pending: { node: unknown; base: number; anchored: boolean }[] = [{ node: ast, base: 0, anchored: false }];
	while (pending.length) {
		let { node, base, anchored } = pending.pop()!;
		if (!node || typeof node !== "object") continue;
		if ("type" in node) {
			yield { node, base };
			anchored ||= node.type === "ParamExp" || node.type === "ExtGlob";
			if (!anchored && (node.type === "CmdSubst" || node.type === "ProcSubst")) {
				base += (node as CmdSubst).pos!.offset;
				base += text[base] === "`" ? 1 : 2;
			}
		}
		for (const value of Object.values(node)) if (value && typeof value === "object")
			pending.push({ node: value, base, anchored: anchored || ("heredoc" in node && value === node.heredoc) });
	}
}

/**
 * @aliou/sh treats a standalone ! as negation even after the command name.
 * Probe with -n because it is both a word and a unary test operator. Restore
 * non-arguments until the parser agrees on the remaining words. Only the strict
 * parse sees one same-width marker per confirmed argument for exact rule matches.
 */
function parseShell(text: string) {
	if (text.includes("\0")) throw new Error("Shell commands cannot contain NUL.");
	let probe = text.replaceAll("!", "\0");
	while (probe.includes("\0")) {
		const args = new Set<number>();
		const sample = probe.replaceAll("\0", "-n");
		for (const { node, base } of shellNodes(parse(sample, { dialect: "bash", recoverErrors: true }).ast, sample)) {
			if (node.type !== "SimpleCommand") continue;
			for (const arg of (node as SimpleCommand).words?.slice(1) ?? []) {
				const part = arg.parts[0];
				if (arg.parts.length === 1 && part?.type === "Literal" && part.value === "-n" && part.pos)
					args.add(base + part.pos.offset);
			}
		}
		let shift = 0;
		const next = probe.replaceAll("\0", (marker, at: number) => args.has(at + shift++) ? marker : "!");
		if (next === probe) break;
		probe = next;
	}
	const source = text.replace(/(?<=[ \t]|\\\n)!(?=[ \t\n]|$)/g, (_, at: number) => probe[at]!);
	return parse(source, { dialect: "bash" }).ast;
}

/** Inspect without shell expansion or execution. Call onUnreadableAsk only when unreadable text is the sole reason to ask. */
export function commandDecision(
	source: string, rules: ChannelPermissions, coordinator: boolean, workspace?: Workspace, onUnreadableAsk?: () => void,
): CommandDecision {
	let ask = false;
	let unreadable = false;
	let fallbackAsk = false;
	let allowed = true;
	let calls = 0;
	// Commands can be visited in either order, including across nested shells.
	let changesFolder = false;
	let relativeRemoval = false;
	let usesGit = false;
	let gitConfig = false;
	const configVariable = (word: string) => /^GIT_CONFIG(?:_\w+)?(?:=|$)/.test(word);
	function inspect(text: string, depth: number): string | undefined {
		if (depth > 8) return "Too many nested shells. Run the inner commands directly.";
		let ast: Program;
		try {
			ast = parseShell(text);
		} catch (error) {
			if (!depth) throw error;
			unreadable = true;
			return;
		}
		const timed = new Map<number, number>();
		for (const { node } of shellNodes(ast, text)) {
			if (node.type === "Redirect" || node.type === "Assignment") allowed = false;
			if (node.type === "Redirect" && rules.mode === "default") {
				const { op, target } = node as Redirect;
				if (op.includes(">")) {
					const { args, expanded } = shellWords([target], 0);
					const path = args[0]!;
					fallbackAsk ||= unknownExpansion(expanded, args, 0) ||
						(!["/dev/null", "/dev/stdout", "/dev/stderr"].includes(path) && outsideFolder(path, workspace));
				}
			}
			if (node.type === "Assignment") gitConfig ||= configVariable((node as Assignment).name);
			if (node.type === "DeclClause") gitConfig ||= shellWords((node as DeclClause).args ?? [], 0).args.some(configVariable);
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
			let command: string[] | undefined;
			for (let wrappers = 0; ; wrappers++) {
				if ((computed.get(first) ?? -1) > args[first]!.lastIndexOf("/")) break;
				const program = basename(args[first]!);
				if (program === "sudo") fallbackAsk = true;
				const next = wrappedCommand(args, first);
				if (next === undefined) {
					command = program === "git"
						? gitCommand(args, first + 1, computed, forms)
						: [program, ...args.slice(first + 1)];
					break;
				}
				if (next === "unreadable") break;
				changesFolder ||= next.changesFolder;
				fallbackAsk ||= next.changesFolder;
				if (program === "env" || program === "sudo")
					gitConfig ||= args.slice(first + 1, next.first).some(word => word.includes("=") && configVariable(word));
				if (wrappers >= 8) break;
				allowed = false;
				first = next.first;
				forms.add(args.slice(first).join(" "));
				const start = words[first - offset]?.pos;
				if (start && end) forms.add(text.slice(start.offset, end.offset));
			}
			if (command) forms.add(command.join(" "));
			for (const form of forms) {
				if (rules.deny.some(pattern => matches(form, pattern))) return "A channel permission blocks this command. Choose a permitted operation.";
				ask ||= rules.ask.some(pattern => matches(form, pattern));
			}
			if (!command) {
				unreadable = true;
				continue;
			}
			const program = command[0]!;
			changesFolder ||= program === "cd" || program === "pushd" || program === "popd";
			usesGit ||= program === "git";
			const unresolved = unknownExpansion(expanded, args, first + 1);
			const block = destructive(command, coordinator);
			if (block) return block;
			if (program === "rm" && command.some(recursive)) {
				if (unresolved || command.some(arg => /^~[^/]/.test(arg))) return "Write recursive removal targets literally so the channel can check them.";
				if (command.some((arg, i) => protectedRemoval(arg, computed.get(first + i) === Infinity, workspace)))
					return "Recursive removal of a whole checkout, home or system folder is blocked. Name a specific subfolder.";
				const separator = command.indexOf("--");
				relativeRemoval ||= command.some((arg, i) => i > 0 && !isAbsolute(arg) &&
					(!arg.startsWith("-") || arg === "-" || (separator !== -1 && i > separator)));
			}
			if (rules.mode === "default") fallbackAsk ||= askByDefault(command, source, unresolved, workspace);
			if (program === "eval") {
				allowed = false;
				unreadable ||= [...computed.keys()].some(i => i > first);
				const nested = inspect(command.slice(command[1] === "--" ? 2 : 1).join(" "), depth + 1);
				if (nested) return nested;
				continue;
			}
			// Inspect a nested shell's command string before considering any automatic grant.
			if (/^(?:bash|sh|zsh|dash|ksh)$/.test(program)) {
				const script = shellScript(args, first, computed);
				if (script === "unreadable") {
					unreadable = true;
					continue;
				}
				if (script !== undefined) {
					if (script !== first + 2 || command.length !== 3 || !/^(?:\/(?:usr\/)?bin\/)?\w+$/.test(args[first]!))
						allowed = false;
					const nested = inspect(args[script]!, depth + 1);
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
	if (changesFolder && relativeRemoval) return { deny: "Use an absolute path for recursive removal when changing folders in the same command." };
	unreadable ||= usesGit && gitConfig;
	const grant = rules.mode === "full-access" || (calls > 0 && allowed);
	if (ask || (!grant && (rules.mode === "ask" || fallbackAsk))) return "ask";
	if (unreadable) {
		onUnreadableAsk?.();
		return "ask";
	}
	return grant ? "allow" : "default";
}
