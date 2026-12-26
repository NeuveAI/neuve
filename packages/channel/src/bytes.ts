declare const crypto: {
	subtle: { digest(algorithm: "SHA-256", data: Uint8Array): Promise<ArrayBuffer> };
};

export const utf8 = new TextEncoder();

/** Lowercase hex is the stored digest format for requests, plans and snapshots. */
export async function sha256(bytes: Uint8Array): Promise<string> {
	return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).toHex();
}

/** Keep atob's InvalidCharacterError for malformed data on the wire. */
export function decodeBase64(value: string) {
	return Uint8Array.from(atob(value), character => character.charCodeAt(0));
}
