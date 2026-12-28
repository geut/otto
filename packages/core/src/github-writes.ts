// Otto's writes to GitHub, as its GitHub App: file an issue, update one, and comment on an issue or a pull request. Each
// tool goes through the gate (`gate.ts`), and names a repository the owner approved or sends nothing.
//
// A write is reported as done only once GitHub confirms it. When nothing says whether it was done (no answer in time, a
// 5xx, an answer that isn't what GitHub sends), Otto never sends it again: it looks once whether the write is there, and
// otherwise says its outcome is unknown. A create or a comment is found by a marker in its body, an HTML comment holding
// the call's audit ID and a random part, as audit IDs repeat from one Otto to another.
import { defineExtension, defineTool, type JsonObject } from "@earendil-works/pi-durable";
import { arr, compile, int, lit, nullable, obj, opt, str, union, unknown } from "@earendil-works/pi-schema";
import { type AuditOutcome, auditId } from "./audit.ts";
import type { Gate } from "./gate.ts";
import {
	type GitHubFailure,
	type GitHubReads,
	type GitHubResult,
	type GitHubWrites,
	githubFailureText,
} from "./github.ts";
import { quoted } from "./remote.ts";

/** How many of the newest issues Otto looks through for one that may have been created. */
const NEWEST_ISSUES = 30;
/** How far back Otto looks for a comment that may have been posted: GitHub's clock may be behind its own. */
const COMMENT_LOOK_BACK_MS = 5 * 60 * 1000;

const Label = obj({ name: str() }, { open: true });
const labelShape = compile(Label);
const labelsShape = compile(arr(Label));
const Issue = obj(
	{
		number: int(),
		title: str(),
		state: str(),
		state_reason: opt(nullable(str())),
		html_url: str(),
		body: opt(nullable(str())),
		labels: arr(Label),
		pull_request: opt(unknown()),
	},
	{ open: true },
);
const issueShape = compile(Issue);
const issuesShape = compile(arr(Issue));
const Comment = obj({ html_url: str(), body: opt(nullable(str())) }, { open: true });
const commentShape = compile(Comment);
const commentsShape = compile(arr(Comment));

/** One write and how to tell it was done. */
type Write<T> = {
	readonly method: "POST" | "PATCH" | "DELETE";
	readonly path: string;
	readonly ok: 200 | 201;
	readonly body?: unknown;
	/** What GitHub's answer confirms; undefined when it confirms nothing. */
	confirms(data: unknown): T | undefined;
	/** The route that shows whether it was done, and what its answer shows. */
	readonly look: { readonly path: string; finds(data: unknown): T | undefined };
};

type Ended<T> =
	| { readonly kind: "done"; readonly value: T }
	/** Nothing was written. */
	| { readonly kind: "refused"; readonly sent: boolean; readonly failure: GitHubFailure }
	/** Nothing says whether it was. `why` is a clause. */
	| { readonly kind: "unknown"; readonly why: string };

/** Why nothing says whether a write was done, as a clause. */
function ambiguity(failure: GitHubFailure): string {
	if (failure.kind === "unreachable") {
		return failure.timedOut ? "GitHub didn't answer in time" : "the connection to GitHub failed";
	}
	if (failure.kind === "github_error") return `GitHub answered with an error (HTTP ${failure.status})`;
	return "GitHub's answer wasn't in the expected shape";
}

/** Send `write` once, unless `signal` stopped the call by then (it throws). When nothing says whether it was done, look once. */
async function make<T>(writes: GitHubWrites, write: Write<T>, signal: AbortSignal | undefined): Promise<Ended<T>> {
	const sent = await writes.send(write.method, write.path, write.ok, write.body, signal);
	if (sent.kind === "refused") return sent;
	const confirmed = sent.kind === "answered" ? write.confirms(sent.data) : undefined;
	if (confirmed !== undefined) return { kind: "done", value: confirmed };
	const why = ambiguity(sent.kind === "ambiguous" ? sent.failure : { kind: "unexpected_shape" });
	const looked = await writes.get(write.look.path);
	if (!looked.ok) return { kind: "unknown", why: `${why}, and Otto couldn't check whether it was done` };
	const found = write.look.finds(looked.data);
	return found === undefined
		? { kind: "unknown", why: `${why}, and Otto looked once and couldn't confirm it` }
		: { kind: "done", value: found };
}

/** Why GitHub refused a write, for the model. `target` is what a 404 says there is none of. */
function refusalText(failure: GitHubFailure, target: string): string {
	switch (failure.kind) {
		case "forbidden":
			return failure.accepted === undefined
				? "forbidden: GitHub refused the write (HTTP 403) and didn't say which permission it takes, so the cause can't be " +
						"determined from here."
				: `forbidden: GitHub refused the write (HTTP 403), and says it takes the permission ${failure.accepted}. Check on ` +
						"GitHub that Otto's GitHub App has it on this repository. If it does, GitHub didn't say what else is wrong.";
		case "not_found":
			return `not_found: GitHub has no such ${target}, or Otto's GitHub App no longer has access to it (HTTP 404).`;
		case "github_error":
			if (failure.status === 410)
				return "github_error: it was deleted, or the repository has issues turned off (HTTP 410).";
			if (failure.status === 422)
				return "github_error: GitHub doesn't take what was sent, such as a text too long (HTTP 422).";
			return `github_error: GitHub refused the write (HTTP ${failure.status}).`;
		default:
			return githubFailureText(failure, "issue", "app");
	}
}

/** Whether the owner can open it: a whole web address. */
const isLink = (url: string) => /^https?:\/\/\S+$/i.test(url) && URL.canParse(url);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const has = (names: readonly string[], name: string) => names.some((known) => same(known, name));
const list = (names: readonly string[]) => names.map(quoted).join(", ");
/** A body as GitHub may give it back. */
const plain = (body: string) => body.replace(/\r\n/g, "\n").trimEnd();

/** The names once each, GitHub's labels ignoring case. */
function unique(names: readonly string[] = []): string[] {
	const kept: string[] = [];
	for (const name of names.map((name) => name.trim())) if (!has(kept, name)) kept.push(name);
	return kept;
}

/** The names of `labels` as the repository has them, or why they can't be used. */
async function existing(
	writes: GitHubWrites,
	repo: string,
	labels: readonly string[],
): Promise<{ readonly ok: true; readonly data: readonly string[] } | { readonly ok: false; readonly why: string }> {
	const names: string[] = [];
	for (const label of labels) {
		// `.` and `..` would leave the route.
		const usable = label !== "" && label !== "." && label !== "..";
		const read: GitHubResult<unknown> = usable
			? await writes.get(`/repos/${repo}/labels/${encodeURIComponent(label.toWellFormed())}`)
			: { ok: false, failure: { kind: "not_found" } };
		if (!read.ok) {
			return {
				ok: false,
				why:
					read.failure.kind === "not_found"
						? `no_such_label: ${repo} has no label ${quoted(label)}, and Otto doesn't make labels. Use one it has, or ask the owner to make it.`
						: `the label ${quoted(label)} couldn't be checked: ${githubFailureText(read.failure, "issue", "app")}`,
			};
		}
		if (!labelShape.check(read.data) || !same(read.data.name, label)) {
			return {
				ok: false,
				why: `the label ${quoted(label)} couldn't be checked: GitHub's answer wasn't in the expected shape.`,
			};
		}
		names.push(read.data.name);
	}
	return { ok: true, data: names };
}

const NOTES =
	"Only in the repositories the owner approved. It works with no factory bridge linked. It is done only when the answer " +
	"says so. When the answer says the outcome is unknown, don't make the call again: tell the owner where to check. A " +
	"failure says what is wrong: tell them.";

const LABEL = str({ minLength: 1, maxLength: 100 });
const TITLE = { minLength: 1, maxLength: 256 };

/** The GitHub write tools, each through `gate`. None without a GitHub App to write as. */
export function githubWritesExtension(github: GitHubReads, gate: Gate) {
	const { writes } = github;
	if (writes === undefined) return defineExtension({ name: "github-writes", tools: [] });

	const answer = (text: string, isError: boolean, outcome?: AuditOutcome) => {
		const details: JsonObject = outcome === undefined ? {} : { outcome };
		return { output: [{ type: "text" as const, text: github.scrub(text) }], isError, details };
	};
	/** Nothing was sent to be written. */
	const notSent = (why: string) =>
		answer(`${why}\nNothing was written on GitHub.`, true, { kind: "refused", reason: github.scrub(why) });
	const notChecked = (failure: GitHubFailure) => notSent(githubFailureText(failure, "issue", "app"));
	/** The end of a create or a comment that isn't known to be done. */
	const notDone = (
		ended: Exclude<Ended<unknown>, { kind: "done" }>,
		why: (failure: GitHubFailure) => string,
		at: string,
	) => {
		if (ended.kind === "refused") {
			const text = why(ended.failure);
			return ended.sent ? answer(`${text}\nNothing was written on GitHub.`, true) : notSent(text);
		}
		return answer(
			`unknown: Otto sent it once. ${ended.why}, so its outcome is unknown: it may or may not be on GitHub. Check ${at}. ` +
				"Don't make this call again, which could write it twice: tell the owner.",
			true,
			{ kind: "unknown", reason: `${ended.why}. Check ${at}.` },
		);
	};
	const markerFor = (taskId: Parameters<typeof auditId>[0]) =>
		`<!-- otto ${auditId(taskId)} ${crypto.randomUUID()} -->`;

	const createIssue = defineTool({
		name: "github_create_issue",
		description: `File one GitHub issue, as Otto's GitHub App, and give its ref and link. ${NOTES}`,
		parameters: obj({
			repo: str({ description: "The repository, as owner/repo." }),
			title: str(TITLE),
			body: str({ description: "The issue's text, in Markdown." }),
			labels: opt(arr(LABEL, { maxItems: 20, description: "Labels the repository already has." })),
		}),
		execute: async ({ repo: name, title, body, labels }, api, context) => {
			const repo = writes.repo(name);
			if (!repo.ok) return notChecked(repo.failure);
			const known = await existing(writes, repo.data, unique(labels));
			if (!known.ok) return notSent(known.why);
			context.abortSignal?.throwIfAborted();
			const marker = markerFor(api.taskId);
			const issues = `/repos/${repo.data}/issues`;
			const ended = await make(
				writes,
				{
					method: "POST",
					path: issues,
					ok: 201,
					body: { title, body: `${body}\n\n${marker}`, ...(known.data.length === 0 ? {} : { labels: known.data }) },
					confirms: (data) => (issueShape.check(data) && isLink(data.html_url) ? data : undefined),
					look: {
						path: `${issues}?state=all&sort=created&direction=desc&per_page=${NEWEST_ISSUES}`,
						finds: (data) =>
							issuesShape.check(data)
								? data.find((issue) => issue.body?.includes(marker) === true && isLink(issue.html_url))
								: undefined,
					},
				},
				context.abortSignal,
			);
			if (ended.kind !== "done") {
				return notDone(
					ended,
					(failure) => refusalText(failure, "repository"),
					`https://github.com/${repo.data}/issues`,
				);
			}
			const issue = ended.value;
			const on = issue.labels.map((label) => label.name);
			const missing = known.data.filter((label) => !has(on, label));
			return answer(
				[
					`Created ${repo.data}#${issue.number}: ${quoted(issue.title)}. url: ${issue.html_url}`,
					...(on.length === 0 ? [] : [`Labels: ${list(on)}.`]),
					...(missing.length === 0 ? [] : [`GitHub didn't put these labels on it: ${list(missing)}.`]),
				].join("\n"),
				false,
			);
		},
	});

	const comment = defineTool({
		name: "github_comment",
		description:
			"Post one comment on the conversation of a GitHub issue or pull request, as Otto's GitHub App, and give its link. " +
			`It isn't a review, nor a comment on a line. ${NOTES}`,
		parameters: obj({
			ref: str({ description: "The issue's or pull request's ref, such as geut/otto#20." }),
			body: str({ minLength: 1, description: "The comment, in Markdown." }),
		}),
		execute: async ({ ref: text, body }, api, context) => {
			const ref = writes.ref(text);
			if (!ref.ok) return notChecked(ref.failure);
			context.abortSignal?.throwIfAborted();
			const { repo, number } = ref.data;
			const marker = markerFor(api.taskId);
			const comments = `/repos/${repo}/issues/${number}/comments`;
			const since = new Date(writes.now() - COMMENT_LOOK_BACK_MS).toISOString();
			const ended = await make(
				writes,
				{
					method: "POST",
					path: comments,
					ok: 201,
					body: { body: `${body}\n\n${marker}` },
					confirms: (data) => (commentShape.check(data) && isLink(data.html_url) ? data : undefined),
					look: {
						path: `${comments}?since=${encodeURIComponent(since)}&per_page=100`,
						finds: (data) =>
							commentsShape.check(data)
								? data.find((posted) => posted.body?.includes(marker) === true && isLink(posted.html_url))
								: undefined,
					},
				},
				context.abortSignal,
			);
			if (ended.kind !== "done") {
				const why = (failure: GitHubFailure) => refusalText(failure, "issue or pull request");
				return notDone(ended, why, `https://github.com/${repo}/issues/${number}`);
			}
			return answer(`Commented on ${repo}#${number}. url: ${ended.value.html_url}`, false);
		},
	});

	const updateIssue = defineTool({
		name: "github_update_issue",
		description:
			"Change one GitHub issue, as Otto's GitHub App: its title, its body (the whole of it is replaced), its state, and " +
			"labels to add or remove. Give only what changes. Issues only, not pull requests. The answer says which parts were " +
			`done. ${NOTES}`,
		parameters: obj({
			ref: str({ description: "The issue's ref, such as geut/otto#20." }),
			title: opt(str(TITLE)),
			body: opt(str({ description: "The new body, in Markdown. It replaces the old one." })),
			state: opt(union([lit("open"), lit("closed")])),
			state_reason: opt(
				union([lit("completed"), lit("not_planned")], { description: "Why it is closed; only with state closed." }),
			),
			add_labels: opt(arr(LABEL, { maxItems: 20, description: "Labels the repository already has." })),
			remove_labels: opt(arr(LABEL, { maxItems: 20, description: "Labels the repository already has." })),
		}),
		execute: async (args, _api, context) => {
			const ref = writes.ref(args.ref);
			if (!ref.ok) return notChecked(ref.failure);
			const { repo, number } = ref.data;
			const { title, body, state, state_reason } = args;
			const toAdd = unique(args.add_labels);
			const toRemove = unique(args.remove_labels);
			const fields = {
				...(title === undefined ? {} : { title }),
				...(body === undefined ? {} : { body }),
				...(state === undefined ? {} : { state }),
				...(state_reason === undefined ? {} : { state_reason }),
			};
			if (state_reason !== undefined && state !== "closed") {
				return notSent("bad_update: state_reason goes only with state closed.");
			}
			if (Object.keys(fields).length + toAdd.length + toRemove.length === 0) {
				return notSent("bad_update: it names nothing to change.");
			}
			const both = toAdd.filter((label) => has(toRemove, label));
			if (both.length > 0) return notSent(`bad_update: it both adds and removes ${list(both)}.`);

			const route = `/repos/${repo}/issues/${number}`;
			const read = await writes.get(route);
			if (!read.ok) return notChecked(read.failure);
			if (!issueShape.check(read.data)) return notChecked({ kind: "unexpected_shape" });
			if (read.data.pull_request !== undefined && read.data.pull_request !== null) {
				return notSent(
					`pull_request: ${repo}#${number} is a pull request, and Otto updates only issues. It can comment on it with github_comment.`,
				);
			}
			const adding = await existing(writes, repo, toAdd);
			if (!adding.ok) return notSent(adding.why);
			const removing = await existing(writes, repo, toRemove);
			if (!removing.ok) return notSent(removing.why);
			context.abortSignal?.throwIfAborted();

			const url = read.data.html_url;
			const on = read.data.labels.map((label) => label.name);
			const add = adding.data.filter((label) => !has(on, label));
			const remove = removing.data.filter((label) => has(on, label));
			const asIs = [
				...adding.data.filter((label) => has(on, label)),
				...removing.data.filter((label) => !has(on, label)),
			];

			/** Whether an issue GitHub gave shows a change. */
			const shows = (holds: (labels: readonly string[]) => boolean) => ({
				path: route,
				finds: (data: unknown) =>
					issueShape.check(data) && holds(data.labels.map((label) => label.name)) ? true : undefined,
			});
			const labelsConfirm = (holds: (labels: readonly string[]) => boolean) => (data: unknown) =>
				labelsShape.check(data) && holds(data.map((label) => label.name)) ? true : undefined;
			const parts: Array<{ readonly what: string; readonly write: Write<true> }> = [];
			if (Object.keys(fields).length > 0) {
				// Every part must be there as it was sent, in GitHub's answer as in a later look.
				const changed = (data: unknown) =>
					issueShape.check(data) &&
					data.number === number &&
					(title === undefined || data.title.trim() === title.trim()) &&
					(body === undefined || plain(data.body ?? "") === plain(body)) &&
					(state === undefined || data.state === state) &&
					(state_reason === undefined || data.state_reason === state_reason)
						? true
						: undefined;
				const what = [
					...(title === undefined ? [] : ["title"]),
					...(body === undefined ? [] : ["body"]),
					...(state === undefined ? [] : [`state (${state}${state_reason === undefined ? "" : `, ${state_reason}`})`]),
				].join(", ");
				const write = { method: "PATCH", path: route, ok: 200, body: fields, confirms: changed } as const;
				parts.push({ what, write: { ...write, look: { path: route, finds: changed } } });
			}
			if (add.length > 0) {
				const holds = (labels: readonly string[]) => add.every((label) => has(labels, label));
				const write = { method: "POST", path: `${route}/labels`, ok: 200, body: { labels: add } } as const;
				parts.push({
					what: `added ${list(add)}`,
					write: { ...write, confirms: labelsConfirm(holds), look: shows(holds) },
				});
			}
			for (const label of remove) {
				const holds = (labels: readonly string[]) => !has(labels, label);
				const path = `${route}/labels/${encodeURIComponent(label.toWellFormed())}`;
				const write = { method: "DELETE", path, ok: 200 } as const;
				parts.push({
					what: `removed ${quoted(label)}`,
					write: { ...write, confirms: labelsConfirm(holds), look: shows(holds) },
				});
			}

			const done: string[] = [];
			const unchanged = asIs.length === 0 ? [] : [`Already as asked: ${list(asIs)}.`];
			for (const [i, { what, write }] of parts.entries()) {
				const ended = await make(writes, write, context.abortSignal);
				if (ended.kind === "done") {
					done.push(what);
					continue;
				}
				const rest = parts.slice(i + 1).map((part) => part.what);
				const known = [
					done.length === 0 ? "Done before that: nothing." : `Done before that: ${done.join("; ")}.`,
					...(rest.length === 0 ? [] : [`Not tried: ${rest.join("; ")}.`]),
				];
				if (ended.kind === "refused") {
					const text = refusalText(ended.failure, "issue");
					if (!ended.sent && done.length === 0) return notSent(text);
					return answer([`Not done: ${what}. ${text}`, ...known, `url: ${url}`].join("\n"), true);
				}
				return answer(
					[
						`unknown: ${what}. Otto sent it once. ${ended.why}, so its outcome is unknown. Check ${url}.`,
						...known,
						"Don't make this call again: tell the owner.",
					].join("\n"),
					true,
					{ kind: "unknown", reason: `${what}: ${ended.why}. Check ${url}.` },
				);
			}
			return answer(
				[
					done.length === 0
						? `Nothing to change on ${repo}#${number}. url: ${url}`
						: `Updated ${repo}#${number}: ${done.join("; ")}. url: ${url}`,
					...unchanged,
				].join("\n"),
				false,
			);
		},
	});

	return defineExtension({ name: "github-writes", tools: [gate(createIssue), gate(updateIssue), gate(comment)] });
}
