import { describe, expect, it } from "vitest";
import { lineView, Outbox, toolViews } from "../src/view.ts";

const LABEL =
	"[Not live: the factory can't be reached, so this answer is from Otto's Snapshot (status as of 14:02 UTC).]";
const HEADLINE = '[Ticket geut/otto#8 an agent asks a question: "USD or tokens?".]';

describe("the running tools", () => {
	const runningTools = [{ name: "bash", output: "\x1b[31m<b>one</b>\ntwo\n" }];

	it("show each one's name and its output as literal text, only while Otto answers", () => {
		expect(toolViews({ answering: true, runningTools })).toEqual([
			{ title: "Running bash", output: "^[[31m<b>one</b>\ntwo\n" },
		]);
		expect(toolViews({ answering: false, runningTools })).toEqual([]);
		expect(toolViews({ answering: true, runningTools: [] })).toEqual([]);
	});
});

describe("a line's parts", () => {
	it("keeps a Snapshot label with its line, apart from the text", () => {
		expect(lineView({ id: "1", who: "otto", text: `${LABEL}\nTwo tickets run.` })).toEqual({
			id: "1",
			who: "otto",
			heads: [{ kind: "label", text: LABEL }],
			body: "Two tickets run.",
		});
	});

	it("keeps a judgment event's headline, and the label after it, with the post", () => {
		expect(lineView({ id: "2", who: "otto", text: `${HEADLINE}\n${LABEL}\nSuggestion: answer it.` }).heads).toEqual([
			{ kind: "headline", text: HEADLINE },
			{ kind: "label", text: LABEL },
		]);
		expect(lineView({ id: "3", who: "otto", text: `${HEADLINE}\nSuggestion: answer it.` })).toMatchObject({
			heads: [{ kind: "headline", text: HEADLINE }],
			body: "Suggestion: answer it.",
		});
	});

	it("leaves a line without them, and any owner line, whole", () => {
		expect(lineView({ id: "4", who: "otto", text: "plain\n[Not live: x]" })).toMatchObject({
			heads: [],
			body: "plain\n[Not live: x]",
		});
		expect(lineView({ id: "5", who: "owner", text: `${LABEL}\nmine` })).toMatchObject({
			heads: [],
			body: `${LABEL}\nmine`,
		});
	});

	it("shows the characters in Otto's lines that would reorder their text, and other control characters", () => {
		const text = `${HEADLINE}\nMerge \u202e7 RP\u2069\x1b[31m, 👩‍💻`;
		expect(lineView({ id: "7", who: "otto", text }).body).toBe("Merge \\u202e7 RP\\u2069^[[31m, 👩‍💻");
	});

	it("keeps markup as text", () => {
		const text = '<img src=x onerror="alert(1)"><script>alert(2)</script>';
		expect(lineView({ id: "6", who: "otto", text }).body).toBe(text);
	});
});

describe("lines said from the phone", () => {
	const owner = (id: string, text: string) => ({ id, who: "owner" as const, text });

	it("shows a line being said until it is in the Conversation, and drops it once answered", () => {
		const outbox = new Outbox();
		const before = [owner("a", "hi")];
		const id = outbox.saying("hi", before);
		expect(outbox.said).toEqual([{ id, text: "hi", state: "sending" }]);
		// The older "hi" was there before: not this one.
		outbox.sync(before);
		expect(outbox.said).toEqual([{ id, text: "hi", state: "sending" }]);
		// In the Conversation: shown there alone while Otto answers.
		outbox.sync([...before, owner("b", "hi")]);
		expect(outbox.said).toEqual([]);
		outbox.answered(id);
		expect(outbox.said).toEqual([]);
	});

	it("matches two identical lines to two entries", () => {
		const outbox = new Outbox();
		const first = outbox.saying("again", []);
		const second = outbox.saying("again", []);
		outbox.sync([owner("x", "again")]);
		expect(outbox.said.map((line) => line.id)).toEqual([second]);
		outbox.sync([owner("x", "again"), owner("y", "again")]);
		expect(outbox.said).toEqual([]);
		expect(first).not.toBe(second);
	});

	it("shows a line Otto never took as not sent, with why, until it is removed", () => {
		const outbox = new Outbox();
		const id = outbox.saying("lost", []);
		outbox.failed(id, "Otto can't be reached", "not_sent");
		expect(outbox.said).toEqual([{ id, text: "lost", state: "not_sent", error: "Otto can't be reached" }]);
		expect(Outbox.canSendAgain("not_sent")).toBe(true);
		expect(outbox.remove(id)).toBe("lost");
		expect(outbox.said).toEqual([]);
	});

	it("shows a line Otto took but didn't answer as unanswered, though it is in the Conversation", () => {
		const outbox = new Outbox();
		const id = outbox.saying("fail now", []);
		outbox.sync([owner("f", "fail now")]);
		expect(outbox.said).toEqual([]);
		outbox.failed(id, "Otto did not answer: model_error", "unanswered");
		expect(outbox.said).toEqual([
			{ id, text: "fail now", state: "unanswered", error: "Otto did not answer: model_error" },
		]);
		expect(Outbox.canSendAgain("unanswered")).toBe(true);
	});

	it("leaves a line whose link dropped before Otto confirmed it unconfirmed, not unsent, and offers no safe resend", () => {
		const outbox = new Outbox();
		// Otto took it while answering another line: queued, so not in the Conversation when the link dropped.
		const id = outbox.saying("queued", [owner("a", "earlier")]);
		outbox.sync([owner("a", "earlier")]);
		outbox.failed(id, "the link to Otto dropped before Otto confirmed it", "unconfirmed");
		expect(outbox.said).toEqual([
			{ id, text: "queued", state: "unconfirmed", error: "the link to Otto dropped before Otto confirmed it" },
		]);
		expect(Outbox.canSendAgain("unconfirmed")).toBe(false);
		// Seen in the Conversation later, it stays unconfirmed: its answer may still come.
		outbox.sync([owner("a", "earlier"), owner("q", "queued")]);
		expect(outbox.said).toMatchObject([{ id, state: "unconfirmed" }]);
	});

	it("never takes a line already in the Conversation for unsent", () => {
		const outbox = new Outbox();
		const id = outbox.saying("cut off", []);
		outbox.sync([owner("c", "cut off")]);
		outbox.failed(id, "Otto can't be reached", "not_sent");
		expect(outbox.said).toMatchObject([{ id, state: "unconfirmed" }]);
	});
});
