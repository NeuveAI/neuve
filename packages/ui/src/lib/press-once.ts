import type { KeyboardEvent } from "react";

/** The `onKeyDown` of what takes the keyboard from a press before it: an Enter still held from that press does nothing here. */
export function pressOnce(event: KeyboardEvent): void {
	if (event.key === "Enter" && event.repeat) event.preventDefault();
}
