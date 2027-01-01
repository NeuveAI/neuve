const CLOCK = new Intl.DateTimeFormat(undefined, { timeStyle: "short" });
const CLOCK_SECONDS = new Intl.DateTimeFormat(undefined, { timeStyle: "medium" });
const DAY_AND_CLOCK = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });
const DAY_THIS_YEAR = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" });
const AGO = new Intl.RelativeTimeFormat(undefined, { numeric: "auto" });

/**
 * When a record was made: its day and clock, or its clock alone when it falls on the same local day
 * as `shown`, a time whose day is already on screen. The year is left out where the two share it.
 * `seconds` are for a clock a person compares with others of the same minute.
 */
export function recordTime(at: number, shown?: number, seconds = false): string {
	if (shown === undefined) return DAY_AND_CLOCK.format(at);
	const day = new Date(at), other = new Date(shown);
	if (day.toDateString() === other.toDateString()) return (seconds ? CLOCK_SECONDS : CLOCK).format(at);
	return (day.getFullYear() === other.getFullYear() ? DAY_THIS_YEAR : DAY_AND_CLOCK).format(at);
}

/** How old something in a list is, in its largest whole unit, such as `2 minutes ago` or `yesterday`. */
export function age(at: string, now = Date.now()): string {
	const minutes = Math.round((Date.parse(at) - now) / 60_000);
	if (Math.abs(minutes) < 60) return AGO.format(minutes, "minute");
	const hours = Math.round(minutes / 60);
	return Math.abs(hours) < 24 ? AGO.format(hours, "hour") : AGO.format(Math.round(hours / 24), "day");
}
