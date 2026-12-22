import { linkedChannel } from "./team-link";

/**
 * Whether a team's hosted service serves this page, rather than a person's own host. The service
 * marks every answer from `/ws`, so the page asks there before it loads the app.
 */
const PROBE = "/ws";
const THEME = "ace-theme";

/** Settled by `enter` before the app loads, so the app's modules can read it as they load. */
export let hosted = false;

/** Whether `response` says the hosted service has no session for this browser. */
export function signedOut(response: Response): boolean {
	return response.headers.get("x-neuve-hosted") === "1"
		&& (response.status === 401 || response.status === 403);
}

/**
 * Whether the app can load: always on a person's own host, and on a hosted service once the browser
 * holds a session. Throws while the server can't answer, since only its answer tells the two apart.
 */
export async function enter(): Promise<boolean> {
	const response = await fetch(PROBE, { cache: "no-store" });
	if (response.status >= 500) throw new Error(`The server answered HTTP ${response.status}`);
	hosted = response.headers.get("x-neuve-hosted") === "1";
	return !signedOut(response);
}

/**
 * Drops what the last person's session left in this browser: selections, drafts and pins, and a
 * host's token someone left in the address.
 */
export function clearSession() {
	history.replaceState(null, "", location.pathname + location.search);
	for (const store of [localStorage, sessionStorage]) {
		for (const key of Object.keys(store)) if (key !== THEME) store.removeItem(key);
	}
}

/** Where GitHub sign-in starts; the service returns to the channel the address names. */
export function signInUrl(search: string): string {
	const channel = linkedChannel(search);
	return `/auth/login${channel ? `?${new URLSearchParams({ channel })}` : ""}`;
}

/**
 * Ends the session, then loads the page again so nothing of it stays in memory. A form post would
 * send `Origin: null` under the service's no-referrer policy; a fetch sends the page's origin.
 */
export async function signOut(): Promise<void> {
	const response = await fetch("/auth/logout", { method: "POST", redirect: "manual" });
	if (!response.ok && response.type !== "opaqueredirect") {
		throw new Error(`The server answered HTTP ${response.status}`);
	}
	location.replace("/");
}
