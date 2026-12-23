import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";

const dom = new JSDOM("<!doctype html><body></body>", { url: "http://localhost/" });
const { window } = dom;
Object.assign(globalThis, {
	window,
	document: window.document,
	navigator: window.navigator,
	localStorage: window.localStorage,
	getSelection: () => window.getSelection(),
	getComputedStyle: window.getComputedStyle.bind(window),
	requestAnimationFrame: (callback: () => void) => setTimeout(callback, 0),
	cancelAnimationFrame: (id: number) => clearTimeout(id),
	matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
});
for (const name of ["customElements", "HTMLElement", "CSSStyleSheet", "ShadowRoot", "DocumentFragment", "HTMLTextAreaElement", "Element", "Node", "Text", "Range", "NodeFilter", "Event", "MutationObserver"]) {
	Object.assign(globalThis, { [name]: window[name as keyof typeof window] });
}
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const { act, createRef } = await import("react");
const { flushSync } = await import("react-dom");
const { createRoot } = await import("react-dom/client");
const { ChatComposer } = await import("@ace/ui");
type Handle = import("@ace/ui").ChatComposerHandle;

// Why: each keystroke commits at once. A drop target that re-subscribes on every render leaves
// another render pending after each keystroke, and a fast typist's fifty-first character throws
// React's "Maximum update depth exceeded".
test("typing a long message quickly commits every keystroke without an update loop", async () => {
	const element = document.createElement("div");
	document.body.append(element);
	const root = createRoot(element);
	const composer = createRef<Handle>();
	act(() =>
		root.render(
			<ChatComposer
				ref={composer}
				scope="/channels/c1/1"
				modes={[{ id: "chat", name: "Chat" }, { id: "plan", name: "Plan" }]}
				mode="plan"
				onModeChange={() => {}}
				attachments={[]}
				onAttachmentsChange={() => {}}
				onSend={() => {}}
			/>,
		)
	);

	const errors: unknown[] = [];
	const report = console.error;
	console.error = (...args: unknown[]) => void errors.push(args[0]);
	// Keystrokes arrive from the browser, outside act, each rendered before the next.
	Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: false });
	try {
		for (const key of "a".repeat(80)) flushSync(() => composer.current!.insert(key));
		await new Promise((resolve) => setTimeout(resolve, 50));
	} finally {
		Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
		console.error = report;
	}

	expect(errors).toEqual([]);
	expect(composer.current!.get()?.textContent).toBe("a".repeat(80));
	act(() => root.unmount());
});

// Why: a sent message can be accepted after its composer moved on, and must not clear what it holds now.
test("a message accepted after its composer moved to another scope leaves that scope's draft", () => {
	const element = document.createElement("div");
	document.body.append(element);
	const root = createRoot(element);
	const composer = createRef<Handle>();
	const show = (scope: string) => act(() => root.render(<ChatComposer ref={composer} scope={scope} onSend={() => {}} />));
	show("/channels/c1");
	act(() => composer.current!.insert("sent words"));
	const sender = composer.current!;
	const doc = sender.get()!;
	expect(localStorage.getItem("ace:draft:/channels/c1")).toContain("sent words");
	show("/channels/c2");
	const newer = JSON.stringify({ ...doc.toJSON(), model: "newer" });
	localStorage.setItem("ace:draft:/channels/c2", newer);
	act(() => sender.accepted(doc));
	expect(localStorage.getItem("ace:draft:/channels/c1")).toBeNull();
	expect(localStorage.getItem("ace:draft:/channels/c2")).toBe(newer);
	act(() => root.unmount());
});

const MODES = [
	{ id: "chat", name: "Chat", placeholder: "" },
	{ id: "plan", name: "Plan", placeholder: "" },
	{ id: "ace", name: "Neuve", placeholder: "", mention: "neuve" },
];
const MENTIONS = [{ name: "neuve" }, { name: "ben" }];
const MODE_DRAFT = "ace:draft:/channels/modes";
/** Opens a composer on one channel's draft in `mode`, as each of its chats does. */
function mount(mode: string) {
	const element = document.createElement("div");
	document.body.append(element);
	const root = createRoot(element);
	const ref = createRef<Handle>();
	const show = (mode: string) =>
		act(() => root.render(<ChatComposer ref={ref} scope="/channels/modes" modes={MODES} mode={mode} mentions={MENTIONS} onModeChange={() => {}} onSend={() => {}} />));
	show(mode);
	return { ref, show, text: () => ref.current!.get()!.textContent, close: () => act(() => root.unmount()) };
}

// Why: chats of one channel share a draft but not a mode, so the composer that opens a sent message
// before it is accepted fits its own marker to it. The words are still the sent ones.
test.each([["chat", "ace"], ["ace", "chat"], ["ace", "plan"], ["chat", "plan"]])("a message sent in %s and opened in %s before it is accepted leaves the composer and the draft", (from, to) => {
	for (const stays of [true, false]) {
		localStorage.clear();
		const sender = mount(from);
		act(() => sender.ref.current!.insert("neuve asks for a review"));
		const { accepted, get } = sender.ref.current!;
		const doc = get()!;
		sender.close();
		const next = mount(to);
		expect(next.text()).toContain("asks");
		if (!stays) next.close();
		act(() => accepted(doc));
		expect(localStorage.getItem(MODE_DRAFT)).toBeNull();
		if (!stays) continue;
		expect(next.text()).not.toContain("asks");
		next.close();
	}
});

test("a message whose mode was chosen after it was written is forgotten once accepted", () => {
	localStorage.clear();
	const sender = mount("chat");
	act(() => sender.ref.current!.insert("sent words"));
	sender.show("ace");
	expect(sender.text()).toBe("@neuve sent words");
	act(() => sender.ref.current!.accepted(sender.ref.current!.get()!));
	expect(sender.text()).not.toContain("sent words");
	expect(localStorage.getItem(MODE_DRAFT)).toBeNull();
	sender.close();
});

test.each([
	["asks the agent", "sent words", "@neuve sent words"],
	["names a person", "ask ben", "ask @ben"],
	["has other formatting", "sent words", "sent **words**"],
])("a draft changed to one that %s outlasts the sent message", (_, sent, changed) => {
	localStorage.clear();
	const sender = mount("chat");
	act(() => sender.ref.current!.set(sent));
	const { accepted, get } = sender.ref.current!;
	const doc = get()!;
	sender.close();
	const next = mount("ace");
	act(() => next.ref.current!.set(changed));
	const [shown, saved] = [next.ref.current!.get()!, localStorage.getItem(MODE_DRAFT)];
	expect(saved).not.toBeNull();
	act(() => accepted(doc));
	expect(next.ref.current!.get()!.eq(shown)).toBe(true);
	expect(localStorage.getItem(MODE_DRAFT)).toBe(saved);
	next.close();
});
