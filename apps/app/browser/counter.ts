import type { Tab } from "../../neuve-web/apps/web/browser/chrome";

/** What one interaction made the browser do. Machine speed changes none of these. */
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
