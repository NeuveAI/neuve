/**
 * A team link is a hosted service's HTTPS origin and, optionally, one channel's ID. It carries no
 * secret: whoever opens it signs in there.
 */
const CHANNEL = /^[0-9a-f]{16}$/;

export function teamLink(origin: string, channel?: string): string {
	return `${origin}/${channel ? `?channel=${channel}` : ""}`;
}

/**
 * The channel an address names: undefined when it names none, and null when it tries to but doesn't
 * name exactly one by its ID, as a link cut short does. A null must never be read as naming none.
 */
export function linkedChannel(search: string): string | null | undefined {
	const [channel, ...more] = new URLSearchParams(search).getAll("channel");
	if (channel === undefined) return;
	return !more.length && CHANNEL.test(channel) ? channel : null;
}

/**
 * The link `text` holds, rebuilt from its origin and channel, or undefined for anything else. A
 * link with a user name, a path, a fragment or another parameter is refused, not trimmed, because
 * those are where a credential would be.
 */
export function parseTeamLink(text: string): string | undefined {
	const url = URL.parse(text.trim());
	if (!url || url.protocol !== "https:" || url.username || url.password) return;
	if (url.pathname !== "/" || url.hash) return;
	const channel = linkedChannel(url.search);
	if (channel === null || [...url.searchParams.keys()].some((name) => name !== "channel")) return;
	return teamLink(url.origin, channel);
}
