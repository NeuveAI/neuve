import { BACKGROUND_CONTEXT as context } from "@earendil-works/chord/context";
import type { Cursor, Harness, Page } from "@earendil-works/pi-durable";

/** Leave each page's items in Pi's order and fetch the next page only if the caller continues. */
export async function* pages<T>(read: (cursor: Cursor | undefined) => Promise<Page<T, Cursor>>) {
	let cursor: Cursor | undefined;
	do {
		const page = await read(cursor);
		yield page.items;
		cursor = page.next;
	} while (cursor !== undefined);
}

export function conversationPages(harness: Harness) {
	return pages(cursor => harness.commit(tx => tx.scanConversations({}, 256, cursor), context));
}
