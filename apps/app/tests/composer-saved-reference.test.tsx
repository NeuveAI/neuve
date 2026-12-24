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
const { createRoot } = await import("react-dom/client");
const { ChatComposer } = await import("@ace/ui");
type Handle = import("@ace/ui").ChatComposerHandle;

// Why: browsers keep drafts and sent messages from earlier versions, whose documents can hold a
// reference type the editor no longer has. ProseMirror refuses such a document, which would take
// the message box away, or leave a sent draft saved. A tab on an earlier version can send one too.
test("a draft, a recalled message and another tab's sent one with a document reference read as its words", async () => {
	const strong = [{ type: "strong" }];
	const saved = {
		type: "doc",
		content: [{
			type: "paragraph",
			content: [
				{ type: "text", text: "Read ", marks: strong },
				{ type: "document", attrs: { uid: "d1", name: "notes.md" }, marks: strong },
				{ type: "text", text: " first" },
			],
		}],
	};
	const opened = {
		type: "doc",
		content: [{
			type: "paragraph",
			content: [{ type: "text", text: "Read &notes.md", marks: strong }, { type: "text", text: " first" }],
		}],
	};
	const draft = "ace:draft:/channels/c1/1";
	localStorage.setItem(draft, JSON.stringify(saved));
	localStorage.setItem("ace:history:/channels/c1/1", JSON.stringify([{ doc: saved }]));

	const element = document.createElement("div");
	document.body.append(element);
	const root = createRoot(element);
	const composer = createRef<Handle>();
	act(() =>
		root.render(
			<ChatComposer
				ref={composer}
				scope="/channels/c1/1"
				modes={[{ id: "chat", name: "Chat" }]}
				mode="chat"
				onModeChange={() => {}}
				model="m1"
				attachments={[]}
				onAttachmentsChange={() => {}}
				onSend={() => {}}
			/>,
		)
	);
	expect(composer.current!.get()?.toJSON()).toEqual(opened);

	expect(JSON.parse(localStorage.getItem(draft)!).model).toBe("m1");

	act(() => composer.current!.accepted(composer.current!.get()!));
	expect(composer.current!.get()?.textContent).toBe("");
	expect(localStorage.getItem(draft)).toBeNull();

	const editor = element.querySelector(".ProseMirror")!;
	act(() => void editor.dispatchEvent(new window.KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })));
	expect(composer.current!.get()?.toJSON()).toEqual(opened);

	const tab = new BroadcastChannel(draft);
	tab.postMessage({ page: "another tab", doc: saved });
	while (composer.current!.get()?.textContent) await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
	tab.close();
	act(() => root.unmount());
});
