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

/** Whose page this is, by the ID the service gave when it loaded. The browser's stores are theirs alone. */
export let account: string | undefined;

/**
 * Where a composer keeps what its person types: `scope`, and on a hosted service theirs alone. A tab
 * can outlive its session, and what it still saves must never be found by whoever signed in since.
 */
export function ownScope(scope: string): string {
	return hosted ? `${account}:${scope}` : scope;
}

/**
 * Whether this page's person says who is on the team. Only a service whose owner manages it says so;
 * it only decides what to show, since the service checks each change itself.
 */
export let teamOwner = false;

let unmount = () => {};

/**
 * Whether the names people have here are GitHub logins. False on a hosted service people enter with
 * their company's account: a name there is a label and must never reach GitHub. Any sign-in the
 * service names is a company's, since one that uses GitHub names none.
 */
export let githubNames = true;

const UNNAMED = "Teammate";

/**
 * What to call `user` where no name is known. A person's own host knows people by readable logins; a
 * hosted service's user IDs name nobody, and it may not name someone who left or hasn't been back.
 */
export function unnamed(user: string): string {
	return hosted && !user.startsWith("agent@") ? UNNAMED : user;
}

export const NO_TEAM_MODEL = "The team's agents aren't available right now.";

/** An agent's error as this person can act on it: a hosted service's missing model or key isn't theirs to fix. */
export function agentError(message: string): string {
	return hosted && /provider key|hosted models are unavailable/i.test(message) ? `${NO_TEAM_MODEL} Chat is still available.` : message;
}

/** The picture GitHub serves for `name`, or none where names aren't GitHub logins. */
export function githubPicture(name: string, size: number): string | undefined {
	return githubNames && !(hosted && name === UNNAMED) ? `https://github.com/${name}.png?size=${size}` : undefined;
}

/** Whether `response` says the hosted service has no session for this browser. */
export function signedOut(response: Response): boolean {
	return response.headers.get("x-neuve-hosted") === "1"
		&& (response.status === 401 || response.status === 403);
}

/**
 * Whether the app can load: always on a person's own host, and on a hosted service once the browser
 * holds a session. Before it answers for a hosted service, the browser holds nothing of anyone but
 * the person the service names. Throws, changing nothing, while the server can't say. `leave`
 * unmounts the page, for `restart`.
 */
export async function enter(leave: () => void): Promise<boolean> {
	unmount = leave;
	const response = await ask();
	hosted = response.headers.get("x-neuve-hosted") === "1";
	account = undefined;
	teamOwner = false;
	githubNames = !hosted || !response.headers.has("x-neuve-login");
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
	account = user;
	teamOwner = githubNames && response.ok && response.headers.get("x-neuve-team") === "owner";
	// Another tab signed in as someone else, or signed out, while this one still shows its person.
	window.addEventListener("storage", (event) => {
		if (event.key === OWNER) restart();
	});
	return true;
}

/**
 * The service's answer to who is signed in. One that would drop somebody's work may be late, with
 * that person signed in since it was given, so it stands only if a second says the same and the
 * stores haven't changed hands meanwhile. Throws when the second would drop work and doesn't agree.
 */
async function ask(): Promise<Response> {
	for (let before: string | undefined;;) {
		const response = await fetch(PROBE, { cache: "no-store" });
		if (response.status >= 500) throw new Error(`The server answered HTTP ${response.status}`);
		const user = signedOut(response) ? "" : response.headers.get("x-neuve-user");
		const owners = [localStorage, sessionStorage].map((store) => store.getItem(OWNER));
		const now = JSON.stringify([user, owners]);
		if (user === null || now === before || owners.every((owner) => !owner || owner === user)) return response;
		if (before) throw new Error("The server's answers don't agree on who is signed in");
		before = now;
	}
}

/**
 * Loads the page again for whoever is signed in now. It unmounts first: the browser keeps this one
 * until the next answers, and its drafts would go on saving, by then among the next person's.
 */
export function restart() {
	unmount();
	location.reload();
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

/** Whether this browser is still this page's person's. Another tab may have signed in as someone else since. */
export function ours(): boolean {
	return localStorage.getItem(OWNER) === account;
}

/** Where sign-in starts; the service returns to the channel the address names. */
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
