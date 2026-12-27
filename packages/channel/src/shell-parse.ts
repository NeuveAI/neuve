import { parse, type Literal, type Program, type SimpleCommand } from "@aliou/sh";

/** One code unit, like !, so source offsets stay unchanged. */
const MARK = "\uFFFF";
const bang = /!(?=[\s)`]|$)/g;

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

function reads(text: string, count: number): boolean {
	try {
		return markedArguments(parse(text, { dialect: "bash" }).ast).length === count;
	} catch {
		return false;
	}
}

/**
 * A standalone ! that the parser accepts as a plain word after a command name is an argument.
 * Negation, quotes, comments and heredocs stay as the parser reads them.
 * Offsets refer to the source. Throws if the command or a ! in it can't be read.
 */
export function parseShell(source: string): Program {
	if (source.includes(MARK)) throw new Error("Shell source contains the reserved character U+FFFF.");
	let text = source;
	let accepted = 0;
	let before = -1;
	while (accepted !== before) {
		before = accepted;
		for (const { index } of [...text.matchAll(bang)].reverse()) {
			const head = text.slice(0, index) + MARK;
			const tail = text.slice(index + 1);
			if (!reads(head + tail, accepted + 1) && !reads(head + tail.replace(bang, "\uFFFE"), accepted + 1)) continue;
			text = head + tail;
			accepted++;
		}
	}
	const { ast } = parse(text, { dialect: "bash" });
	const marked = markedArguments(ast);
	if (marked.length !== accepted) throw new Error("Cannot read ! in shell command.");
	for (const literal of marked) literal.value = "!";
	return ast;
}
