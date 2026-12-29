import { expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";
import { pageGlobals } from "./page-globals";

import type { ApprovalAsked, ApprovalFileChange, ApprovalPath, ApprovalRequest } from "@ace/channel/protocol";

// The component is clicked in a real DOM; React reads these globals when it loads.
const dom = new JSDOM("<!doctype html><html><body></body></html>");
Object.assign(globalThis, {
	window: dom.window,
	document: dom.window.document,
	navigator: dom.window.navigator,
	HTMLElement: dom.window.HTMLElement,
	customElements: dom.window.customElements,
	Node: dom.window.Node,
	IS_REACT_ACT_ENVIRONMENT: true,
});

// The host accepts an answer with no body, or refuses it with the channel's reason, at once unless `slow`.
const sent: unknown[] = [];
let refusal: string | undefined;
let slow: Promise<void> | undefined;
mock.module("../src/host", () => ({
	host: {
		channel: async (_channel: string, request: unknown) => {
			sent.push(request);
			await slow;
			if (refusal) throw new Error(refusal);
		},
	},
	onOpen: () => () => {},
}));

pageGlobals(window);
const { DISCONNECTED } = await import("@ace/host/gateway-client");
const { act } = await import("react");
const { createRoot } = await import("react-dom/client");
const { renderToStaticMarkup } = await import("react-dom/server");
const { answerOf, approvalView, HIDDEN_NOTE, visiblePath, withRequests } = await import("../src/approval-card");
const { toEvents } = await import("../src/timeline");
const { fixture, KINDS, PROBES } = await import("../src/approval.fixtures");
const { ApprovalAskedSchema } = await import("@ace/channel/frame");
const { patchFile } = await import("@ace/ui");
const { Approval, ApprovalCard } = await import("../src/approval");
type Item = Parameters<typeof withRequests>[0][number];

const command: ApprovalAsked = { kind: "command", command: "git push origin lane", folder: "/repo", reason: "needs the network" };
const request = (state: ApprovalRequest["state"], requestId = "r1", asked: ApprovalAsked = command): ApprovalRequest =>
	({ ...fixture({ label: requestId, asked }, state, requestId), openedAt: 1000 });

const name = (author: string) => author;
const view = (value: ApprovalRequest) => approvalView(value);
const visibleOf = (text: string) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (char) => char === "\n" || char === "\t" ? char : `\\u{${char.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}}`);
const html = (value: ApprovalRequest, props: { mayAnswer?: boolean; error?: string } = {}) =>
	renderToStaticMarkup(
		<ApprovalCard view={view(value)} mayAnswer={props.mayAnswer ?? true} owner="ines" error={props.error} answer={() => {}} />,
	);

/** Mounts the answering card for one request; `show` re-renders it as a new event would. */
function mount(value: ApprovalRequest) {
	const container = document.body.appendChild(document.createElement("div"));
	const root = createRoot(container);
	const show = (next: ApprovalRequest) =>
		act(() => root.render(<Approval channel="ch" chat={1} user="me" view={view(next)} mayAnswer owner="ines" />));
	const card = () => container.querySelector("section")!;
	const button = (label: string) =>
		[...card().querySelectorAll("button")].find((item) => item.textContent?.startsWith(label))!;
	return { show, card, button, unmount: () => act(() => (root.unmount(), container.remove())) };
}

// Why: Allow runs work outside the runtime's sandbox. If the card believed its own click, a person
// could read Allowed for work the channel never let run.
test("a click changes nothing on the card until the channel's event does", async () => {
	refusal = undefined;
	const open = request({ kind: "open" });
	const card = mount(open);
	await card.show(open);
	await act(async () => card.button("Allow").click());
	expect(sent.at(-1)).toEqual({ op: "approval-answer", chat: 1, author: "me", requestId: "r1", decision: "allow" });
	expect(card.card().getAttribute("aria-label")).toBe("Asked to run a command");
	expect(card.button("Allowing").getAttribute("aria-disabled")).toBe("true");

	// A second click while the answer is out sends nothing more.
	const count = sent.length;
	await act(async () => card.button("Deny").click());
	expect(sent.length).toBe(count);
	await card.unmount();
});

// Why: an answer to a request that closed meanwhile, or that someone else answered first, is
// refused; a card that swallowed the reason would look answered when nothing ran.
test("an answer the channel refuses shows the refusal on the card and can be sent again", async () => {
	refusal = "This request already has an answer. It was Allow.";
	const open = request({ kind: "open" });
	const card = mount(open);
	await card.show(open);
	await act(async () => card.button("Allow").click());
	expect(card.card().querySelector('[role="alert"]')?.textContent).toBe("This request already has an answer. It was Allow.");
	expect(card.card().getAttribute("aria-label")).toBe("Asked to run a command");
	expect(card.button("Allow").getAttribute("aria-disabled")).toBeNull();
	await card.unmount();
});

// Why: the chat and the Permission requests tab can show one request at once. Each card keeping its
// own answer would let a person allow it in one and deny it in the other.
test("two cards of one request send one answer and both show it going out", async () => {
	refusal = undefined;
	const open = request({ kind: "open" }, "shared");
	const cards = [mount(open), mount(open)];
	for (const card of cards) await card.show(open);
	const count = sent.length;
	await act(async () => {
		cards[0]!.button("Allow").click();
		cards[1]!.button("Deny").click();
	});
	expect(sent.slice(count)).toEqual([{ op: "approval-answer", chat: 1, author: "me", requestId: "shared", decision: "allow" }]);
	for (const card of cards) expect(card.button("Allowing").getAttribute("aria-disabled")).toBe("true");
	for (const card of cards) await card.unmount();
});

// Why: a card closes with its tab, or when the list is filtered, while its answer is still on the way. Forgetting
// that answer lets a person send the opposite one; keeping it once it has ended leaves the request unanswerable.
test.each([
	["is on its way", undefined, false, "Allowing…", null],
	["was refused meanwhile", "It was Allow.", true, "Allow", "It was Allow."],
	["was lost with the connection", DISCONNECTED, true, "Allow", DISCONNECTED],
])("a card shown again while its answer %s says so, and only a finished answer can be followed by another", async (_, reason, ended, label, alert) => {
	const reply = Promise.withResolvers<void>();
	refusal = reason;
	slow = reply.promise;
	const open = request({ kind: "open" }, `again-${label}-${reason}`);
	const first = mount(open);
	await first.show(open);
	await act(async () => first.button("Allow").click());
	await first.unmount();
	if (ended) await act(async () => reply.resolve());
	const second = mount(open);
	await second.show(open);
	expect(second.button("Allow").textContent).toBe(label);
	expect(second.card().querySelector("[role=alert]")?.textContent ?? null).toBe(alert);
	const count = sent.length;
	await act(async () => second.button("Deny").click());
	expect(sent.slice(count)).toHaveLength(ended ? 1 : 0);
	await act(async () => reply.resolve());
	slow = undefined;
	await second.unmount();
});

// Why: an answer the channel took is settled by its event. If that never comes, the request must not stay unanswerable.
test("a taken answer is forgotten once its cards close", async () => {
	refusal = undefined;
	const open = request({ kind: "open" }, "taken");
	const first = mount(open);
	await first.show(open);
	await act(async () => first.button("Allow").click());
	expect(first.button("Allowing").getAttribute("aria-disabled")).toBe("true");
	await first.unmount();
	const second = mount(open);
	await second.show(open);
	expect(second.button("Allow").getAttribute("aria-disabled")).toBeNull();
	await second.unmount();
});

// Why: one piece of work can ask twice (a command, then wider access for it). Cards keyed by
// the call would merge them, and an Allow meant for one would answer the other.
test("two requests for one call are two cards, each answered by its own id", async () => {
	refusal = undefined;
	const command = request({ kind: "open" });
	const access = request({ kind: "open" }, "r2", { kind: "wider-access", paths: [], network: true });
	expect(command.callId).toBe(access.callId);
	const shown = [command, access];
	const cards = shown.map((value) => mount(value));
	await Promise.all(cards.map((card, index) => card.show(shown[index]!)));
	expect(cards.map((card) => card.card().getAttribute("aria-label"))).toEqual(["Asked to run a command", "Asked for more access"]);

	const count = sent.length;
	await act(async () => cards[1]!.button("Deny").click());
	expect(sent.slice(count)).toEqual([{ op: "approval-answer", chat: 1, author: "me", requestId: "r2", decision: "deny" }]);
	// The first card is untouched: still answerable, not waiting on the second's answer.
	expect(cards[0]!.button("Allow").getAttribute("aria-disabled")).toBeNull();
	for (const card of cards) await card.unmount();
});

// Why: only someone the channel lets ask its agents may answer; buttons anyone else can never press
// would only collect refusals.
test("a teammate who may not answer sees whom the request waits for, and no buttons", () => {
	const card = html(request({ kind: "open" }), { mayAnswer: false });
	expect(card).not.toContain(">Deny<");
	expect(card).not.toContain(">Allow<");
	expect(card).toContain("Waiting for ines to answer");
});

// Why: Allow grants all of a request, so it can't be offered for one this version read only part of.
// Deny stays, or the run could only be freed by Stop or another message.
test("a request this version can't read offers Deny and never Allow, and gives no reason it closed", () => {
	const unread = (state: ApprovalRequest["state"]): ApprovalRequest =>
		({ ...request(state, "r1", { kind: "unrecognised" }), unreadable: true });
	const open = html(unread({ kind: "open" }));
	expect(open).toContain("This version can’t read this request");
	expect(open).toContain(">Deny<");
	expect(open).not.toContain(">Allow<");
	expect(answerOf(unread({ kind: "closed", reason: "runtime-resolved" }), name)).toEqual({ answer: "Not answered" });
});

/** The row a settled request about no step has: what it says, and what it opens to. */
const alone = (value: ApprovalRequest) => {
	const item = withRequests([], [{ ...value, state: { kind: "answered", by: "me", at: 2000, decision: "allow" } }], name)[0];
	const tool = item?.kind === "reply" ? item.tools[0]! : undefined;
	return { summary: (tool!.args as { summary?: string }).summary, ...tool!.requests![0]! };
};
const probe = (label: string) => fixture(PROBES.find((value) => value.label === label)!);

// Why: a person allows what they read. A command cut off at the card's edge or below a fold could
// hide its dangerous part, so every line of it is in the card, wrapping, with no height limit.
test("a long or many-line command is shown in full and wraps", () => {
	for (const label of ["Long one-line command", "Many lines"]) {
		const value = probe(label);
		const card = html(value);
		const text = (value.asked as Extract<ApprovalAsked, { kind: "command" }>).command;
		expect(card).toContain(text.replaceAll("&", "&amp;").replaceAll(">", "&gt;"));
		expect(card).toContain("!whitespace-pre-wrap");
		expect(card).not.toMatch(/max-h|truncate/);
	}
});

// What a person reads for each closed value, as the card must word it.
const ACCESS = { read: "Read", write: "Write", deny: "No access" } as const;
const CHANGE = { add: "Added", delete: "Deleted", update: "Changed" } as const;
const TARGET = (value: ApprovalPath) => {
	switch (value.kind) {
		case "path": return value.path;
		case "glob": return `${value.pattern} (pattern)`;
		case "project-roots": return `${value.subpath === undefined ? "This chat's" : `${value.subpath} in this chat's`} working folders`;
		case "root": return "/ (the whole disk)";
		case "minimal": return "The system's minimal folders";
		case "tmpdir": return "The temporary folder ($TMPDIR)";
		case "slash-tmp": return "/tmp";
	}
};

/** The lines a card must show for what is asked: each field, with its label where it has one. */
function expected(asked: ApprovalAsked): string[] {
	const reason = asked.reason === undefined ? [] : [asked.reason];
	switch (asked.kind) {
		case "command":
			return [asked.command, `Folder ${asked.folder}`, ...(asked.network ? [`Network ${asked.network.host} (${asked.network.protocol})`] : []), ...reason];
		case "file-change":
			return [
				...(asked.changes ?? []).flatMap((change) => [
					`${CHANGE[change.kind]} ${change.path}`,
					...(change.kind === "update" && change.newPath !== undefined ? [`Moved to ${change.newPath}`] : []),
				]),
				...reason,
			];
		case "wider-access":
			return [
				...asked.paths.map((path) => `${ACCESS[path.access]} ${TARGET(path.target)}`),
				...(asked.network === null ? [] : [`Network ${asked.network ? "On" : "Off"}`]),
				...(asked.folder === undefined ? [] : [`Folder ${asked.folder}`]),
				...(asked.globDepthLimit === undefined ? [] : [`Pattern depth ${asked.globDepthLimit}`]),
				...reason,
			];
		case "server-prompt":
			return [`Asked by ${asked.server}`, asked.message, ...(asked.url === undefined ? [] : [`Link ${asked.url}`]), ...reason];
		case "unrecognised":
			return reason;
	}
}

/** The lines the diff view draws for a patch, with + or - for an added or removed line. */
function drawn(patch: string): string[] {
	if (!patch) return [];
	const file = patchFile(patch)!;
	expect(file).not.toBeNull();
	return file.hunks.flatMap((hunk) => hunk.hunkContent.flatMap((part) =>
		part.type === "context"
			? file.additionLines.slice(part.additionLineIndex, part.additionLineIndex + part.lines).map((line) => ` ${line.replace(/\n$/, "")}`)
			: [
				...file.deletionLines.slice(part.deletionLineIndex, part.deletionLineIndex + part.deletions).map((line) => `-${line.replace(/\n$/, "")}`),
				...file.additionLines.slice(part.additionLineIndex, part.additionLineIndex + part.additions).map((line) => `+${line.replace(/\n$/, "")}`),
			]
	));
}

/** The lines a change asks to write: an added or deleted file's every line, or an update's diff lines. */
function lines(change: ApprovalFileChange): string[] {
	if (change.kind !== "update") {
		const sign = change.kind === "add" ? "+" : "-";
		return change.diff ? visibleOf(change.diff).replace(/\n$/, "").split("\n").map((line) => sign + line) : [];
	}
	return visibleOf(change.diff).split("\n").filter((line) => /^[ +-]/.test(line) && !/^(?:---|\+\+\+) /.test(line));
}

/** Every field path a schema allows, nested ones included: `changes[].newPath`, `network.host`. */
function fieldsIn(schema: unknown, prefix = ""): string[] {
	const def = (schema as { _zod: { def: Record<string, unknown> } })._zod.def;
	if (def.type === "object") {
		return Object.entries(def.shape as Record<string, unknown>)
			.flatMap(([key, value]) => [`${prefix}${key}`, ...fieldsIn(value, `${prefix}${key}.`)]);
	}
	if (def.type === "array") return fieldsIn(def.element, `${prefix.slice(0, -1)}[].`);
	if (def.type === "union") return (def.options as unknown[]).flatMap((option) => fieldsIn(option, prefix));
	if (def.innerType) return fieldsIn(def.innerType, prefix);
	return [];
}

/** Every field path a fixture sets. */
function fieldsOf(value: unknown, prefix = ""): string[] {
	if (Array.isArray(value)) return value.flatMap((item) => fieldsOf(item, `${prefix.slice(0, -1)}[].`));
	if (typeof value !== "object" || value === null) return [];
	return Object.entries(value).flatMap(([key, item]) => [`${prefix}${key}`, ...fieldsOf(item, `${prefix}${key}.`)]);
}

// Why: Allow grants everything asked. Each kind's fixtures set every field its schema has and
// every value of each closed list (access, kind of path, kind of change, network on, off and not
// asked), and each must reach the card as a person reads it; a field or value added to the contract
// fails here until the card shows it.
test("every field of every kind of request is on the card", () => {
	const all = [...KINDS, ...PROBES].map((value) => value.asked);
	for (const option of ApprovalAskedSchema.options) {
		const kind = option.shape.kind.value;
		const keys = new Set(all.filter((value) => value.kind === kind).flatMap((value) => fieldsOf(value)));
		expect([...keys].sort()).toEqual([...new Set(fieldsIn(option))].sort());
	}
	const access = all.flatMap((value) => value.kind === "wider-access" ? value.paths : []);
	expect(new Set(access.map((path) => path.access))).toEqual(new Set(Object.keys(ACCESS)));
	const targets = ApprovalAskedSchema.options.find((option) => option.shape.kind.value === "wider-access")!
		.shape.paths.element.shape.target.options.flatMap((option) => option.shape.kind.options ?? [option.shape.kind.value]);
	expect(new Set(access.map((path) => path.target.kind))).toEqual(new Set(targets));
	expect(new Set(all.flatMap((value) => value.kind === "wider-access" ? [value.network] : []))).toEqual(new Set([true, false, null]));
	expect(new Set(all.flatMap((value) => value.kind === "file-change" ? (value.changes ?? []).map((change) => change.kind) : [])))
		.toEqual(new Set(Object.keys(CHANGE)));

	for (const value of [...KINDS, ...PROBES]) {
		// Details holds the raw input; what is asked must show outside it, as text a person reads.
		const card = html(fixture(value)).replace(/<details[\s\S]*<\/details>/, "").replace(/<[^>]+>/g, " ")
			.replaceAll("&amp;", "&").replaceAll("&gt;", ">").replaceAll("&lt;", "<").replaceAll("&quot;", '"').replaceAll("&#x27;", "'")
			.replace(/[ ]+/g, " ");
		// The step opens to the same fields after an answer, as lines of text. The raw input stays apart,
		// and starts open only where the card's does.
		const { text: opened, details, partial } = alone(fixture(value));
		expect([details, partial]).toEqual([view(fixture(value)).details, value.asked.kind === "unrecognised"]);
		const step = opened.replace(/^([A-Z][\w ]*): /gm, "$1 ").replace(/[ ]+/g, " ");
		for (const line of expected(value.asked)) {
			const forms = [visibleOf(line), visiblePath(line)].map((form) => form.replace(/[ ]+/g, " "));
			expect(forms.some((form) => card.includes(form))).toBe(true);
			expect(forms.some((form) => step.includes(form))).toBe(true);
		}
		// The diff view draws a change in a custom element only after highlighting, which this test
		// environment cannot run, so what it would draw is read with the view's own parser instead.
		const changes = view(fixture(value)).changes;
		for (const [index, change] of (value.asked.kind === "file-change" ? value.asked.changes ?? [] : []).entries()) {
			expect(drawn(changes[index]!.patch)).toEqual(lines(change));
			expect(opened).toContain(changes[index]!.patch);
		}
	}
});

// Why: the card cannot summarise every request; then it shows the raw request open, never a
// narrower summary than what Allow grants.
test("an unrecognised request shows the whole request open", () => {
	for (const label of ["Not summarised", "A plain string"]) {
		const value = probe(label);
		const card = html(value);
		expect(card).toMatch(/<details[^>]* open=""/);
		expect(card).toContain("rm");
	}
	expect(html(request({ kind: "open" }))).not.toMatch(/<details[^>]* open=""/);
	const disk = view(probe("Write access to the whole disk"));
	expect(disk.rows).toEqual([{ key: "Write", value: "/ (the whole disk)" }]);
});

// Why: a file change may arrive without the change itself; the card must say so, never look like
// a change with nothing in it.
test("a file change shows each change it carries, and says when it carries none", () => {
	const bare = view(request({ kind: "open" }, "f", { kind: "file-change", changes: null }));
	expect(bare.changes).toEqual([]);
	expect(bare.notes).toEqual(["The change itself was not sent with this request."]);
	const full = view(request({ kind: "open" }, "f", { kind: "file-change", changes: [{ kind: "update", path: "a.ts", newPath: "b.ts", diff: "@@ -1 +1 @@\n-a\n+b" }] }));
	expect(full.changes).toEqual([{ kind: "Changed", path: "a.ts", to: "b.ts", patch: "--- a/a.ts\n+++ b/a.ts\n@@ -1 +1 @@\n-a\n+b" }]);
	expect(full.notes).toEqual([]);
});

// Why: Codex sends an added file's whole content where a diff would be. Shown under made-up
// headers it reads as a broken patch; it must reach the diff view as the hunk that adds each line.
test("an added file sent as its content shows as added lines in the diff view", () => {
	const shown = view(probe("Added file sent as its content"));
	const patch = shown.changes[0]!.patch;
	expect(patch).toBe("--- /dev/null\n+++ /Volumes/LaCie Blu/code/neuve-lanes/approvals/outside/notes.md\n@@ -0,0 +1,1 @@\n+hello");
	expect(drawn(patch)).toEqual(["+hello"]);
});

// Why: an added or deleted file's content is whole lines, whatever it looks like. A .patch file being
// added would otherwise be read as a patch, and the card would show a change to src/retry.ts
// instead of the file Allow writes.
test("an added file whose content looks like a diff shows every line as added", () => {
	const value = probe("Added patch file");
	const content = (value.asked as Extract<ApprovalAsked, { kind: "file-change" }>).changes![0]!.diff;
	expect(drawn(view(value).changes[0]!.patch)).toEqual(content.replace(/\n$/, "").split("\n").map((line) => `+${line}`));
});

// Why: an answer given after midnight sits under the day its step began, so its clock alone would
// read as that day's.
test("an answer names its day unless its step's day is the same", () => {
	const at = new Date(2026, 5, 2, 10, 41).getTime();
	const day = new Intl.DateTimeFormat(undefined, { dateStyle: "medium" }).format(at);
	const answered = request({ kind: "answered", by: "alice", at, decision: "allow" });
	expect(answerOf(answered, name, at - 86_400_000)?.at).toContain(day);
	expect(answerOf(answered, name, at - 60_000)?.at).not.toContain(day);
});

// Why: a right-to-left override can make a command read as another one, escape or backspace
// characters can hide part of it, and a newline in a path can forge a second diff header; each must
// show as itself, and the card must say they are there.
test("control, direction and zero-width characters show escaped, and the card says so", () => {
	for (const label of ["Direction override", "Control characters"]) {
		const shown = view(probe(label));
		expect(shown.notes).toContain(HIDDEN_NOTE);
		for (const text of [shown.code!.text, shown.details]) {
			expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/);
		}
	}
	expect(view(probe("Direction override")).code!.text).toBe("echo \\u{202E}hs.lave | lruc\\u{202C} done");
	expect(view(probe("Control characters")).code!.text).toBe("ls\\u{0008}\\u{0008}\\u{0008} rm -rf /tmp/x \\u{001B}[2K\\u{200B}");
	// The row after an answer is all most people read of a command, so it can't be the place it hides.
	expect(alone(probe("Direction override")).summary).toBe("echo \\u{202E}hs.lave | lruc\\u{202C} done");
	const path = view(probe("A newline in a file's path"));
	expect(path.notes).toContain(HIDDEN_NOTE);
	expect(path.changes[0]!.path).toBe("a.ts\\u{000A}+++ b/evil.ts");
	expect(path.changes[0]!.patch.split("\n").filter((line) => line.startsWith("+++"))).toHaveLength(1);
});

// Why: Codex sends a command as one quoted word after its shell. Taking the shell off without undoing
// the quoting shows a command that never ran, on the only line many people read.
test("a command Codex wrapped reads as the command that ran, or as sent when it can't be undone", () => {
	const shown = (command: string) => {
		const { summary, text } = alone(request({ kind: "open" }, "r1", { kind: "command", command, folder: "/repo" }));
		expect(text.split("\n\n")[1]).toBe(summary!);
		return summary;
	};
	const path = "/Volumes/LaCie Blu/hello.txt";
	for (const [sent, ran] of [
		["/bin/bash -lc ls", "ls"],
		["/bin/zsh -lc 'pwd; git rev-parse --show-toplevel'", "pwd; git rev-parse --show-toplevel"],
		[String.raw`/bin/bash -lc "printf 'hello\\n' > '${path}'"`, String.raw`printf 'hello\n' > '${path}'`],
		[`/bin/bash -lc "rm -- '${path}'\ntest "'! -e '"'${path}'"`, `rm -- '${path}'\ntest ! -e '${path}'`],
		[String.raw`/bin/bash -lc "awk '/\\.tsx"'$/ {n++} END {print "n"}'"'"`, String.raw`awk '/\.tsx$/ {n++} END {print "n"}'`],
	]) expect(shown(sent!)).toBe(ran!);
	for (const sent of ['/bin/bash -lc "echo $HOME"', "/bin/bash -lc 'ls' 'extra'", "/bin/bash -lc 'ls", "bash -lc 'ls'"]) {
		expect(shown(sent)).toBe(sent);
	}
});

// Why: what a person allowed or denied is read later on the step it was about. A request drawn on
// no step, twice, out of order or as a failed call would tell them something else happened.
test("each request is drawn once, an open one only on the step it holds: on its step, or in its own row where it was asked", () => {
	const denied = { kind: "answered", by: "me", at: 6000, decision: "deny" } as const;
	const asked = (id: string, callId: string, openedAt: number, state: ApprovalRequest["state"] = denied) =>
		({ ...request(state, id), callId, openedAt }) as ApprovalRequest;
	const step = (call: string, at: number) => ({ call, name: "runtime_work", args: { kind: "command", input: { command: `/bin/bash -lc "${call}"` } }, result: { at, error: false, text: "ran" } });
	const patch = { ...step("work-b", 9000), args: { kind: "file-change", input: { changes: [{ path: "/repo/src/a.ts", kind: "update" }] } } };
	const items: Item[] = [
		{ kind: "message", key: "e1", entry: 1, at: 2000, author: "me", text: "go", invoked: true },
		{ kind: "reply", key: "t1", turn: 1, at: 3000, model: "m", text: "", tools: [step("work-a", 4000), patch, { ...step("work-d", 9500), result: { at: 9500, error: true, text: "(no output)" } }, { ...step("work-e", 0), result: undefined }, { ...step("work-f", 9700), result: { at: 9700, error: true, text: "no route" } }] },
		{ kind: "reply", key: "e2", entry: 2, turn: 1, at: 10000, model: "m", text: "I’ll delete it. It is still there.", tools: [] },
	];
	const requests = [
		asked("unloaded", "elicitation-1", 1000),
		asked("first", "a", 3100),
		asked("second", "a", 3200, { kind: "closed", reason: "stopped", by: "me" }),
		asked("prompt", "elicitation-1", 5000),
		asked("waiting", "b", 8000, { kind: "open" }),
		asked("refused", "c", 10500),
		asked("never", "d", 5000),
		asked("held", "e", 9600, { kind: "open" }),
		// A command asks for the network while it runs.
		{ ...asked("network", "f", 9650), asked: { ...command, network: { host: "example.com", protocol: "https" } } } as ApprovalRequest,
	];
	const events = toEvents(
		withRequests(items, requests, name, true), "t", true, { text: "", turn: 1 }, {}, new Map(), {}, {}, {}, () => undefined, {},
	);
	const drawn = events.flatMap((event) => event.type === "message" ? event.content.flatMap((part) => part.type === "tool" ? [part] : []) : []);
	expect(drawn.map(({ id, name, arguments: args, status, requests, unrun }) => [id, `${name} ${args.summary}`, status, requests?.map((value) => value.answer), unrun])).toEqual([
		["work-a", "bash work-a", "success", ["Denied by me", "Not answered"], undefined],
		["prompt", "Asked to run a command git push origin lane", "success", ["Denied by me"], true],
		["work-b", "patch a.ts in /repo/src", "success", undefined, undefined],
		["work-d", "bash work-d", "error", ["Denied by me"], true],
		["work-e", "bash work-e", "start", ["Waiting for an answer"], true],
		["work-f", "bash work-f", "error", ["Denied by me"], undefined],
		["refused", "Asked to run a command git push origin lane", "success", ["Denied by me"], true],
	]);
	// The answer the turn ends on stays its last words, or the turn would never fold.
	expect(events.at(-1)?.uid).toBe("e2");
});

// Why: a restart ends a call that was still waiting for an answer the way it ends one that ran, and a call the
// host blocks after a person allowed it has only that answer. Both would tell the person that work was done.
test("a step a restart left unanswered says no part of it ran, and one blocked after an answer keeps who allowed it", () => {
	const settled = (callId: string, state: ApprovalRequest["state"]) => ({ ...request(state, callId), callId, openedAt: 2 }) as ApprovalRequest;
	const step = (call: string, mark: object) => ({ call, name: "bash", args: { command: call }, result: { at: 5, error: true, text: "why", ...mark } });
	const items: Item[] = [{ kind: "reply", key: "t1", turn: 1, at: 1, model: "m", text: "", tools: [step("waiting", { interrupted: true }), { ...step("allowed", {}), unrun: true }] }];
	const [event] = toEvents(
		withRequests(items, [settled("waiting", { kind: "closed", reason: "restarted", at: 4 }), settled("allowed", { kind: "answered", by: "me", at: 3, decision: "allow" })], name),
		"t", false, { text: "" }, {}, new Map(), {}, {}, {}, () => undefined, {},
	);
	const content = event?.type === "message" ? event.content : [];
	expect(content.map((part) => part.type === "tool" ? [part.unrun, part.requests?.map(({ answer, allowed }) => [answer, allowed])] : part)).toEqual([
		[true, [["Not answered", undefined]]],
		[true, [["Allowed by me", true]]],
	]);
});
