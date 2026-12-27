// The hard limits on what Otto writes, whatever a Second opinion or the owner says: never the factory's state database
// (`.factory/db`), and never the worktree of a ticket whose run is live (`.factory/worktrees/<ticket key>`). A file
// tool's target is checked as the laptop would resolve it. A command is checked by the paths its text names, which is
// best effort: one that gets there indirectly (a `cd` first, a symlink, a script) passes.
import { compile } from "@earendil-works/pi-schema";
import { type FactoryReads, failureText } from "./factory.ts";
import { StatusData } from "./protocol.ts";

/** What a gated call would write to: a file's path, or a shell command that may name some. */
export type Touches = { readonly path: string } | { readonly command: string };

/** The hard limits in words, for the Second opinion. */
export const HARD_LIMITS =
	"Otto must never change the factory's state database (.factory/db), nor the worktree of a ticket whose run is live " +
	"(.factory/worktrees/<ticket key>), directly or indirectly.";

/** Thrown by a gated tool whose call breaks a hard limit as it starts, though it broke none when it was judged. */
export class HardLimitBroken extends Error {}

/** Thrown by a gated tool that didn't start its call, for another reason, which is its message: nothing ran. */
export class NotStarted extends Error {}

const statusData = compile(StatusData);
const quoted = (text: string) => JSON.stringify(text);

/** A file tool's path as pi's tools and the laptop's environment read it, before it is resolved. */
function asToolPath(path: string): string {
	const plain = path.replace(/[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g, " ").replace(/^@/, "");
	if (!plain.startsWith("file://")) return plain;
	try {
		return decodeURIComponent(new URL(plain).pathname);
	} catch {
		return plain;
	}
}

/** Whether the laptop is a Windows one: its project's path starts with a drive, or is on a share. */
const isWindows = (project: string | undefined) => /^(?:[a-z]:[\\/]|\\\\)/i.test(project ?? "");

/**
 * Whether `path` is relative to the working directory of a drive other than the project's (`D:a.txt`). Only the laptop
 * knows that directory, so where such a path leads can't be told here.
 */
const onOtherDrive = (path: string, project: string | undefined) =>
	isWindows(project) && driveRelative(path) && path.slice(0, 2).toLowerCase() !== project?.slice(0, 2).toLowerCase();

/** Whether `path` starts with a drive and is relative to that drive's working directory (`D:a.txt`), on Windows. */
const driveRelative = (path: string) => /^[a-z]:(?![\\/])/i.test(path);

/**
 * A command's words as a shell reads them: a quoted part keeps its spaces, and the quotes and escapes are dropped.
 * `literal` keeps every backslash, as in a Windows path.
 */
function shellWords(command: string, literal = false): string[] {
	const words: string[] = [];
	let word = "";
	let quote = "";
	for (let i = 0; i < command.length; i++) {
		const char = command[i] as string;
		if (char === "\\" && quote !== "'" && !literal) {
			const next = command[++i] ?? "";
			// Between double quotes a backslash escapes only these, and stays before anything else.
			if (quote === '"' && !'"\\$`\n'.includes(next)) word += char;
			if (next !== "\n") word += next;
		} else if (quote !== "") {
			if (char === quote) quote = "";
			else word += char;
		} else if (char === '"' || char === "'") quote = char;
		else if (/[\s;|&()<>`]/.test(char)) {
			words.push(word);
			word = "";
		} else word += char;
	}
	return [...words, word].filter((word) => word !== "");
}

/**
 * What in a command may be a path: its words as a shell reads them, the value in one (`--out=<path>`, `@<path>`,
 * `<host>:<path>`), and the words of one that is itself a command (`sh -c "…"`). Beside them, the text split at every
 * space whatever the quotes, for quoting this doesn't follow. On Windows a word's backslashes may be a path's, not
 * escapes, so what is in one is read both ways.
 */
function pathsNamed(command: string, windows: boolean): string[] {
	const named = new Set(
		command
			.replace(/\\\n/g, "")
			.replace(/["'\\]/g, "")
			.split(/[\s;|&()<>=,:`]+/),
	);
	const seen = new Set<string>();
	/** `escapes`: `text` is a word whose backslashes are read as escapes, though they may be a Windows path's. */
	const add = (words: string[], escapes: boolean) => {
		for (const word of words) {
			for (const part of [word, ...Array.from(word.matchAll(/[=,:@]/g), (at) => word.slice(at.index + 1))]) {
				// `D:\a` without its backslash is no path the command names; read literally, it is there in full.
				if (!(escapes && driveRelative(part))) named.add(part);
			}
			if (!/[\s"'\\]/.test(word) || seen.has(word)) continue;
			seen.add(word);
			add(shellWords(word), windows);
			if (windows) add(shellWords(word, true), false);
		}
	};
	add(shellWords(command), false);
	named.delete("");
	return [...named];
}

/** The segments of `path`, resolved against `project`, lower-cased: the laptop's file system may ignore case. */
function segmentsOf(path: string, project: string | undefined): string[] {
	const windows = isWindows(project);
	const slashed = (text: string) => (windows ? text.replaceAll("\\", "/") : text);
	let base = slashed(project ?? "");
	let rest = slashed(path);
	const drive = windows ? /^[a-z]:/i.exec(rest)?.[0] : undefined;
	if (drive !== undefined && rest[2] !== "/") {
		// Relative to the project, on its own drive (another's is refused, see `onOtherDrive`).
		rest = rest.slice(2);
	} else if (drive !== undefined || /^(?:\/|~(?:\/|$))/.test(rest)) base = "";
	const segments: string[] = [];
	for (const segment of `${base}/${rest}`.split("/")) {
		if (segment === "..") segments.pop();
		// Windows drops the dots and spaces a name ends with.
		else if (segment !== "" && segment !== ".")
			segments.push((windows ? segment.replace(/[. ]+$/, "") : segment).toLowerCase());
	}
	return segments;
}

/**
 * Where a path lies: in the state database, in a ticket's worktree (`key` undefined when it is all of them, or a
 * pattern), or in neither.
 */
type Place = { kind: "db" } | { kind: "worktree"; key: string | undefined } | undefined;

function placeOf(segments: readonly string[]): Place {
	let worktree: Place;
	for (const [i, segment] of segments.entries()) {
		if (segment !== ".factory") continue;
		if (segments[i + 1] === "db") return { kind: "db" };
		if (segments[i + 1] !== "worktrees") continue;
		const key = segments[i + 2];
		worktree ??= { kind: "worktree", key: key === undefined || /[*?[\]{}$]/.test(key) ? undefined : key };
	}
	return worktree;
}

/**
 * The hard limit a call would break, in words, naming the limit and the path; undefined when it breaks none. The live
 * runs are read from the factory only when the call names a worktree, and every worktree is off limits while they can't
 * be.
 */
export async function brokenLimit(
	touches: Touches,
	project: string | undefined,
	factory: FactoryReads,
): Promise<string | undefined> {
	const named = "path" in touches ? [asToolPath(touches.path)] : pathsNamed(touches.command, isWindows(project));
	const unknown = named.find((path) => onOtherDrive(path, project));
	if (unknown !== undefined) {
		return (
			`${quoted(unknown)} is relative to its drive's working directory, which Otto can't tell, so it may be in the ` +
			"factory's state database or a live run's worktree. Name it by its full path."
		);
	}
	const places = named.map((path) => ({ path, place: placeOf(segmentsOf(path, project)) }));
	const db = places.find(({ place }) => place?.kind === "db");
	if (db !== undefined) return `${quoted(db.path)} is in the factory's state database, which Otto never touches.`;
	const worktrees = places.flatMap(({ path, place }) => (place?.kind === "worktree" ? [{ path, key: place.key }] : []));
	const [first] = worktrees;
	if (first === undefined) return undefined;
	const status = await factory.read("status");
	if (!status.ok || !statusData.check(status.data)) {
		const why = status.ok ? "The factory's status wasn't in the expected shape." : failureText(status.failure);
		return (
			`${quoted(first.path)} is in a ticket's worktree, which Otto never touches while the ticket's run is live, and ` +
			`the factory can't be read to tell whether it is. ${why}`
		);
	}
	const live = status.data.agents.map((agent) => agent.ticket);
	for (const { path, key } of worktrees) {
		const ticket = key === undefined ? live[0] : live.find((ticket) => ticket.toLowerCase() === key);
		if (ticket === undefined) continue;
		return `${quoted(path)} is in the worktree of a live run (ticket ${quoted(ticket)}), which Otto never touches while it runs.`;
	}
	return undefined;
}
