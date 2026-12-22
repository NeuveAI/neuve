import { linkedChannel } from "./team-link";

/**
 * Whether a team's hosted service serves this page, rather than a person's own host. The service
 * marks every answer from `/ws`, so the page asks there before it loads the app.
 */
const PROBE = "/ws";
const THEME = "ace-theme";
/** Whose session a store's contents belong to. */
const OWNER = "ace:hosted-user";

/** Settled by `enter` before the app loads, so the app's modules can read it as they load. */
export let hosted = false;

/** Whether `response` says the hosted service has no session for this browser. */
export function signedOut(response: Response): boolean {
	return response.headers.get("x-neuve-hosted") === "1"
		&& (response.status === 401 || response.status === 403);
}

/**
 * Whether the app can load: always on a person's own host, and on a hosted service once the browser
 * holds a session. Before it answers for a hosted service, the browser holds nothing of anyone but
 * the person the service names. Throws, changing nothing, while the server can't say.
 */
export async function enter(): Promise<boolean> {
	const response = await fetch(PROBE, { cache: "no-store" });
	if (response.status >= 500) throw new Error(`The server answered HTTP ${response.status}`);
	hosted = response.headers.get("x-neuve-hosted") === "1";
	if (!hosted) return true;
	if (signedOut(response)) {
		// A host's token may sit in the address, which the app would have dropped.
		history.replaceState(null, "", location.pathname + location.search);
		keepFor();
		return false;
	}
	const user = response.headers.get("x-neuve-user");
	if (!user) throw new Error(`The server answered HTTP ${response.status} without saying who signed in`);
	keepFor(user);
	// Another tab signed in as someone else, or signed out, while this one still shows its person.
	window.addEventListener("storage", (event) => {
		if (event.key === OWNER) location.reload();
	});
	return true;
}

/**
 * Keeps the selections, drafts and pins `user` left in this browser and drops anyone else's, or
 * everyone's when nobody is signed in. Each store is checked alone, since a tab's own copy can
 * outlast the one all tabs share.
 */
function keepFor(user?: string) {
	for (const store of [localStorage, sessionStorage]) {
		if (user && store.getItem(OWNER) === user) continue;
		for (const key of Object.keys(store)) if (key !== THEME) store.removeItem(key);
		if (user) store.setItem(OWNER, user);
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
