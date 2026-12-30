/** Takes the caret out of the written text it was left in: WebKit scrolls for it, and types at it, wherever the keyboard is. */
export function dropCaret(): void {
	const selection = getSelection();
	const at = selection?.anchorNode;
	if ((at instanceof Element ? at : at?.parentElement)?.closest("[contenteditable=true]")) selection?.removeAllRanges();
}
