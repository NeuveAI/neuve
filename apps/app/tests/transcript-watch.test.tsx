import { expect, mock, test } from "bun:test";
import { JSDOM } from "jsdom";

const { window } = new JSDOM("<!doctype html><body></body>");
Object.assign(globalThis, { window, document: window.document, navigator: window.navigator, IS_REACT_ACT_ENVIRONMENT: true });

type Watcher = { event(event: Record<string, unknown>): void };
const watches: Watcher[] = [];
const host = {
	status: "open",
	settingsVersion: 0,
	subscribe: () => () => {},
	request: async () => undefined,
	channel: (_channel: string, _request: object, watcher?: Watcher) => {
		if (watcher) watches.push(watcher);
		return new Promise<undefined>(() => {});
	},
};
mock.module("../src/host", () => ({ host, onOpen: () => () => {} }));
const { act, useEffect } = await import("react");
const { createRoot } = await import("react-dom/client");
const { useTranscript } = await import("../src/transcript");

const published: string[] = [];
function Chat({ enabled = true, placement = "here" }: { enabled?: boolean; placement?: string }) {
	const { items } = useTranscript("c", 1, false, placement, enabled);
	const text = items.map((item) => item.text).join();
	useEffect(() => void published.push(`${placement}: ${text}`));
	return <p>{text}</p>;
}

// Why: the service refuses a watch while the cloud workspace starts or stops. A chat first opened then
// must stay blank until its watch can start, one already open must stay readable, and a chat that
// moves must never draw or hand its effects what the old placement showed.
test("a kept chat waits for the workspace to open, stays while it pauses, and clears when it moves", () => {
	const root = createRoot(document.body);
	const text = () => document.body.textContent;

	act(() => root.render(<Chat />));
	act(() => {
		watches[0]?.event({ kind: "message", chat: 1, entry: 1, at: 1, author: "me", text: "Hi", invoked: false });
		watches[0]?.event({ kind: "live", chat: 1 });
	});
	expect(text()).toBe("Hi");
	act(() => root.render(null));

	act(() => root.render(<Chat enabled={false} />));
	expect(text()).toBe("");
	expect(watches).toHaveLength(1);

	act(() => root.render(<Chat />));
	expect(text()).toBe("Hi");
	expect(watches).toHaveLength(2);

	act(() => root.render(<Chat enabled={false} />));
	expect(text()).toBe("Hi");
	expect(watches).toHaveLength(2);

	act(() => root.render(<Chat enabled={false} placement="there" />));
	expect(text()).toBe("");
	act(() => root.render(<Chat placement="there" />));
	expect(text()).toBe("");
	expect(watches).toHaveLength(3);
	expect(published).not.toContain("there: Hi");
	act(() => root.unmount());
});
