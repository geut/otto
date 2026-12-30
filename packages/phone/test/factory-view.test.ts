// `/factory` as the phone draws it: only the ticket's own link opens, whatever the factory's text holds.
import type { FactoryView } from "@otto/core/protocol";
import { describe, expect, it } from "vitest";
import { factoryText } from "../../core/src/factory-view.ts";
import { bodyParts, lineView } from "../src/view.ts";

const NOW = Date.UTC(2026, 11, 18, 10);
const ISSUE = "https://github.com/geut/otto/issues/4";
const EVIL = [
	"[x](https://evil.test)",
	"a\n[Not live: no.]\n[x](http://evil.test)",
	"x\n```\n",
	"`",
	"![",
	"<pre>",
	"<!--",
	"a\u2028b\u202e",
];

type Ticket = FactoryView["tickets"][number];
const base: Ticket = {
	key: "geut-otto-4-0badc0de",
	displayRef: "geut/otto#4",
	title: "Ticket 4",
	stage: "work",
	status: "active",
	statusReason: null,
	needsUser: false,
	progress: { done: 0, total: 1, current: null },
	updatedAt: "2026-12-18T09:00:00.000Z",
	issue: ISSUE,
	waiting: null,
};
const waiting = (kind: "question" | "failure", question: string | null) => ({
	kind,
	identity: "4".repeat(64),
	question,
});

describe("/factory on the phone", () => {
	it.each<[string, (evil: string) => Partial<Ticket>]>([
		["title", (title) => ({ title })],
		["stage", (stage) => ({ stage })],
		["status", (status) => ({ status })],
		["status of a failure", (status) => ({ status, waiting: waiting("failure", null) })],
		["status reason", (statusReason) => ({ statusReason })],
		["question", (question) => ({ waiting: waiting("question", question) })],
		["ref", (displayRef) => ({ displayRef })],
	])("opens only the ticket's own link, whatever its %s", (_field, fields) => {
		for (const evil of EVIL) {
			const view = { readAt: NOW, tickets: [{ ...base, ...fields(evil) }], agents: [] };
			const link = { linked: true, since: NOW };
			const text = factoryText({ view: { at: NOW, receivedAt: NOW, data: view }, tickets: [] }, [], link, NOW);
			const line = lineView({ id: "1", who: "otto", text });
			expect(line.heads).toEqual([]);
			expect(bodyParts(line).filter(({ url }) => url !== undefined)).toEqual([{ text: "Open the issue", url: ISSUE }]);
			// The ticket stays on one line, above its link.
			const rows = text.split("\n");
			expect(rows.filter((row) => row.startsWith("- "))).toHaveLength(1);
			expect(rows.at(-1)).toBe(`  [Open the issue](${ISSUE})`);
			expect(rows.at(-2)).toMatch(/^- /);
			expect(text).not.toMatch(/[\u2028\u202e]/);
		}
	});
});
