// How Otto words a Snapshot's age: the Conversation's Snapshot labels and the phone's banner word it alike. Plain
// functions, with no imports, so a browser imports them without the Harness.

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const plural = (count: number, unit: string) => `${count} ${unit}${count === 1 ? "" : "s"}`;

/** How long ago `at` was, from `now`, in words: "less than a minute ago", "12 minutes ago", "3 hours ago", "2 days ago". */
export function ageText(at: number, now: number): string {
	const age = Math.max(0, now - at);
	if (age < MINUTE) return "less than a minute ago";
	if (age < HOUR) return `${plural(Math.floor(age / MINUTE), "minute")} ago`;
	if (age < DAY) return `${plural(Math.floor(age / HOUR), "hour")} ago`;
	return `${plural(Math.floor(age / DAY), "day")} ago`;
}

/** When a part was read, and how long ago: "14:02 UTC (12 minutes ago)", with the date when it isn't today's (UTC). */
export function asOfText(at: number, now: number): string {
	const iso = new Date(at).toISOString();
	const day = iso.slice(0, 10);
	const time = `${iso.slice(11, 16)} UTC`;
	const when = day === new Date(now).toISOString().slice(0, 10) ? time : `${day} ${time}`;
	return `${when} (${ageText(at, now)})`;
}
