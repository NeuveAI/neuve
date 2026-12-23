import type { Tab } from "../../neuve-web/apps/web/browser/chrome";

/** What one interaction made the browser do: amounts of work, never times. */
export interface Counts {
	/** Components React ran, counting a component once for each commit that ran it. */
	parts: number;
	/** Elements and texts added, removed or rewritten, and attributes set. */
	changed: number;
	/** Times Chrome laid the page out. */
	layouts: number;
	/** DOM nodes alive on the page once garbage is collected. */
	nodes: number;
}

/**
 * Groups what the host sends. Ace redraws for each bunch of messages that arrives together, and
 * how they bunch depends on the machine. While `__host.hold` is set, messages wait until every
 * request the page sent has its answer, then arrive as one bunch. `__host.asked` holds the
 * requests still unanswered. It must run before the app's own scripts.
 */
export const HOST = `(() => {
	const host = { hold: false, asked: new Set() };
	const Socket = globalThis.WebSocket;
	globalThis.WebSocket = class extends Socket {
		constructor(...args) {
			super(...args);
			let held = [];
			this.addEventListener("close", () => host.asked.clear());
			this.addEventListener("message", (event) => {
				if (!event.isTrusted) return;
				event.stopImmediatePropagation();
				const { id, ok } = JSON.parse(event.data);
				if (ok !== undefined) host.asked.delete(id);
				held.push(event.data);
				if (host.hold && host.asked.size > 0) return;
				const bunch = held;
				held = [];
				for (const data of bunch) this.dispatchEvent(new MessageEvent("message", { data }));
			});
		}
		send(data) {
			const { id } = JSON.parse(data);
			if (id !== undefined) host.asked.add(id);
			super.send(data);
		}
	};
	globalThis.__host = host;
})()`;

/**
 * Counts React's work and the document's changes from inside the page; it must run before the
 * app's own scripts. React reports each commit to this hook in production builds too, and marks
 * each component that it ran with the first bit of `flags`.
 */
export const COUNTER = `(() => {
	const count = { parts: 0, changed: 0 };
	const RAN = 1;
	// Function, class, forwarded and memoized components, as React numbers its fibers.
	const COMPONENTS = new Set([0, 1, 11, 14, 15]);
	// A subtree React skipped keeps the child it had, so its marks are from an earlier commit.
	const walk = (parent, mounted) => {
		for (let fiber = parent.child; fiber; fiber = fiber.sibling) {
			if (COMPONENTS.has(fiber.tag) && fiber.flags & RAN) count.parts++;
			const fresh = mounted || fiber.alternate === null;
			if (fresh || fiber.child !== fiber.alternate.child) walk(fiber, fresh);
		}
	};
	globalThis.__REACT_DEVTOOLS_GLOBAL_HOOK__ = {
		supportsFiber: true,
		renderers: new Map(),
		inject: () => 1,
		onCommitFiberRoot: (_id, root) => walk(root.current, false),
		onCommitFiberUnmount() {},
		onPostCommitFiberRoot() {},
	};
	const size = (node) => [...node.childNodes].reduce((sum, child) => sum + size(child), 1);
	new MutationObserver((records) => {
		for (const record of records) {
			if (record.type !== "childList") count.changed++;
			for (const node of record.addedNodes) count.changed += size(node);
			for (const node of record.removedNodes) count.changed += size(node);
		}
	}).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
	globalThis.__count = count;
})()`;
