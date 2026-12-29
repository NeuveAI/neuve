/** Refuses a link dragged over the document this listens to, which the browser would open once it is dropped. */
export function refuseLink(event: DragEvent) {
	if (event.defaultPrevented || !event.dataTransfer?.types.includes("text/uri-list")) return;
	event.preventDefault();
	event.dataTransfer.dropEffect = "none";
}
