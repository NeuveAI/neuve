import { parse, type Literal, type Program, type SimpleCommand } from "@aliou/sh";

/** One code unit, like !, so source offsets stay unchanged. */
const MARK = "\uFFFF";
const bang = /(?<=\s)!(?=[\s)`]|$)/g;

/** Bounds trial parsing per command because it runs on the channel's own thread. */
const MAX_TOTAL_TRIAL_LENGTH = 1_000_000;

/** Finds markers that are plain words after a command name. */
function markedArguments(ast: Program): Literal[] {
	const marked: Literal[] = [];
	const pending: unknown[] = [ast];
	while (pending.length) {
		const node = pending.pop();
		if (!node || typeof node !== "object") continue;
		for (const value of Object.values(node)) if (value && typeof value === "object") pending.push(value);
		if (!("type" in node) || node.type !== "SimpleCommand") continue;
		for (const { parts } of (node as SimpleCommand).words?.slice(1) ?? []) {
			const part = parts[0];
			if (parts.length === 1 && part?.type === "Literal" && part.value === MARK) marked.push(part);
		}
	}
	return marked;
}

/**
 * Parses Bash with standalone ! arguments and preserves source offsets.
 * Throws if the command is unreadable or there are too many bangs to settle.
 */
export function parseShell(source: string): Program {
	if (source.includes(MARK)) throw new Error("Shell source contains the reserved character U+FFFF.");
	const candidates = [...source.matchAll(bang)];
	if (candidates.length * source.length > MAX_TOTAL_TRIAL_LENGTH) throw new Error("Too many bangs to settle in shell command.");

	const blanked = source.replace(bang, " ");
	let text = source;
	let accepted = 0;
	for (const { index } of candidates) {
		const head = text.slice(0, index) + MARK;
		try {
			const { ast } = parse(head + blanked.slice(index + 1), { dialect: "bash" });
			if (markedArguments(ast).length <= accepted) continue;
		} catch {
			continue;
		}
		text = head + source.slice(index + 1);
		accepted++;
	}
	const { ast } = parse(text, { dialect: "bash" });
	const marked = markedArguments(ast);
	if (marked.length !== accepted) throw new Error("Cannot read ! in shell command.");
	for (const literal of marked) literal.value = "!";
	return ast;
}
