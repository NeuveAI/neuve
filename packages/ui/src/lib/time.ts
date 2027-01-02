const CLOCK = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const DAY_AND_CLOCK = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const WHOLE = new Intl.DateTimeFormat(undefined, {
	weekday: "short", month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short",
});
const AGO = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

/**
 * When a record was made: its day and clock, or its clock alone when it falls on the same local day
 * as `shown`, a time whose day is already on screen.
 */
export function recordTime(at: number, shown?: number): string {
	const sameDay = shown !== undefined && new Date(at).toDateString() === new Date(shown).toDateString();
	return (sameDay ? CLOCK : DAY_AND_CLOCK).format(at);
}

/** When a record was made, with its weekday and time zone. */
export function wholeTime(at: number): string {
	return WHOLE.format(at);
}

/** How old something in a list is, in its largest whole unit, such as `2 minutes ago` or `yesterday`. */
export function age(at: string, now = Date.now()): string {
	const minutes = Math.round((Date.parse(at) - now) / 60_000);
	if (Math.abs(minutes) < 60) return AGO.format(minutes, "minute");
	const hours = Math.round(minutes / 60);
	return Math.abs(hours) < 24 ? AGO.format(hours, "hour") : AGO.format(Math.round(hours / 24), "day");
}
