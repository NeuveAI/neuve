import { parse, type SimpleCommand, type WordPart } from "@aliou/sh";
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

/** Parse shell structure without expanding variables or executing any part of the command. */
export function commandDecision(source: string, rules: ChannelPermissions, coordinator: boolean, workspace?: Workspace): CommandDecision {
	let ask = false;
	let allowed = true;
	let calls = 0;
	function word(parts: WordPart[]): string {
		return parts.map(part => {
			if (part.type === "Literal" || part.type === "SglQuoted") return part.value;
			if (part.type === "DblQuoted") return word(part.parts);
			allowed = false;
			return part.type === "ParamExp" ? "$" + part.param.value : "?";
		}).join("");
	}
	function inspect(text: string, depth: number): string | undefined {
		if (depth > 8) return "Too many nested shells. Run the inner commands directly.";
		const pending: unknown[] = [parse(text, { dialect: "bash" }).ast];
		while (pending.length) {
			const node = pending.pop();
			if (!node || typeof node !== "object") continue;
			for (const value of Object.values(node)) if (value && typeof value === "object") pending.push(value);
			if (!("type" in node)) continue;
			if (node.type === "Redirect" || node.type === "Assignment") allowed = false;
			if (node.type !== "SimpleCommand") continue;
			const { words, pos, end } = node as SimpleCommand;
			const args = words?.map(w => word(w.parts));
			if (!args?.length) continue;
			const original = args.join(" ");
			const written = pos && end ? text.slice(pos.offset, end.offset) : original;
			let first = 0;
			while (["command", "exec", "env", "sudo", "nohup"].includes(basename(args[first] ?? ""))) {
				allowed = false;
				first++;
				while (args[first]?.startsWith("-") || /^\w+=/.test(args[first] ?? "")) {
					if (/^(-u|-g|-C|--user|--group|--chdir|--unset)$/.test(args[first]!)) first++;
					first++;
				}
			}
			const program = basename(args[first] ?? "");
			let i = first + 1;
			if (program === "git") {
				while (args[i]?.startsWith("-")) {
					if (["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"].includes(args[i]!)) i++;
					i++;
				}
			}
			const command = [program, ...args.slice(i)];
			const block = destructive(command, coordinator, workspace);
			if (block) return block;
			const normalized = command.join(" ");
			const exact = (pattern: string) => matches(written, pattern) || matches(original, pattern);
			const match = (pattern: string) => exact(pattern) || matches(normalized, pattern);
			if (rules.deny.some(match)) return "A channel permission blocks this command. Choose a permitted operation.";
			ask ||= rules.ask.some(match);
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
			allowed &&= rules.allow.some(exact);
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
