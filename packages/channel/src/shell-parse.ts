import { parse, type Literal, type Program, type SimpleCommand } from "@aliou/sh";

/** One code unit, like !, so source offsets stay unchanged. */
const MARK = "\uFFFF";
const bang = /(?<=\s)!(?=[\s)`]|$)/g;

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

/** Parses Bash with standalone ! arguments and preserves source offsets. */
export function parseShell(source: string): Program {
	if (source.includes(MARK)) throw new Error("Shell source contains the reserved character U+FFFF.");
	const blanked = source.replace(bang, " ");
	let text = source;
	let accepted = 0;
	for (const { index } of source.matchAll(bang)) {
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
	for (const literal of markedArguments(ast)) literal.value = "!";
	return ast;
}
