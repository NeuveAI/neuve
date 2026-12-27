/** An opaque id. randomUUID needs a secure context; a host's own app can be served over plain HTTP. */
export function randomId() {
	return Array.from(
		crypto.getRandomValues(new Uint8Array(12)),
		(byte) => byte.toString(16).padStart(2, "0"),
	).join("");
}
