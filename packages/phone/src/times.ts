// When the Conversation's lines were recorded, in the owner's words, time zone and language: a line's compact time, its
// exact date and time, and the dividers between local days. Pure, so Node's unit tests run it.

/** How one line's time is worded: `datetime` for a machine, `short` beside the sender, `exact` in full. */
export type LineTime = { readonly datetime: string; readonly short: string; readonly exact: string };

/** The start of a local day: `day` is its date (`2026-12-31`), `label` what its divider says. */
export type DayStart = { readonly day: string; readonly label: string };

export type Clock = {
	/** The time zone the times are in. */
	readonly zone: string;
	readonly time: (at: number) => LineTime;
	/**
	 * The day each of `lines` starts, by its index: the first line with a time, and each whose local day isn't that of the
	 * one with a time before it. A line without a time starts none. "Today" and "Yesterday" are as of `now`.
	 */
	readonly days: (lines: readonly { readonly at?: number }[], now: number) => ReadonlyMap<number, DayStart>;
};

/** The time zone the page is in now: it changes as its owner travels. */
export const zoneNow = () => new Intl.DateTimeFormat().resolvedOptions().timeZone;

/** Words times in `zone`, as `locale` writes them (the browser's own unless given). */
export function clockIn(zone: string, locale?: string): Clock {
	const format = (options: Intl.DateTimeFormatOptions) =>
		new Intl.DateTimeFormat(locale, { ...options, timeZone: zone });
	const short = format({ hour: "numeric", minute: "2-digit" });
	const exact = format({
		year: "numeric",
		month: "short",
		day: "numeric",
		hour: "numeric",
		minute: "2-digit",
		second: "2-digit",
		// The hour the clocks go back over comes twice: only the offset tells which.
		timeZoneName: "shortOffset",
	});
	const date = format({ weekday: "long", year: "numeric", month: "long", day: "numeric" });
	const parts = new Intl.DateTimeFormat("en-US-u-ca-gregory-nu-latn", {
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		timeZone: zone,
	});
	const dayOf = (at: number) => {
		const part = Object.fromEntries(parts.formatToParts(at).map(({ type, value }) => [type, value]));
		return `${part.year}-${part.month}-${part.day}`;
	};
	/** The calendar day before `day`: not 24 hours before, as a day may be longer or shorter. */
	const before = (day: string) => new Date(Date.parse(`${day}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
	return {
		zone,
		time: (at) => ({
			datetime: new Date(at).toISOString(),
			// With plain spaces, so it can wrap where there is little room (some browsers put a no-break one before AM and PM).
			short: short.format(at).replace(/[\u00a0\u202f]/g, " "),
			exact: exact.format(at),
		}),
		days: (lines, now) => {
			const today = dayOf(now);
			const yesterday = before(today);
			const starts = new Map<number, DayStart>();
			let last: string | undefined;
			for (const [i, { at }] of lines.entries()) {
				if (at === undefined) continue;
				const day = dayOf(at);
				if (day === last) continue;
				last = day;
				starts.set(i, { day, label: day === today ? "Today" : day === yesterday ? "Yesterday" : date.format(at) });
			}
			return starts;
		},
	};
}
