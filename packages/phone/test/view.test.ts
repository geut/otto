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

	it("keeps when it was recorded, and has no time when none was", () => {
		for (const who of ["owner", "otto"] as const) {
			expect(lineView({ id: "6", who, text: "timed", at: 0 }).at).toBe(0);
			expect("at" in lineView({ id: "6", who, text: "old" })).toBe(false);
		}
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

	it("has an image only when Otto lists one for it, whatever an owner's text looks like", () => {
		const image = {
			line: "8",
			requestId: "r",
			type: "image/png" as const,
			width: 320,
			height: 200,
			bytes: 9,
			shrunk: false,
		};
		expect(lineView({ id: "8", who: "owner", text: "" }, image)).toEqual({
			id: "8",
			who: "owner",
			heads: [],
			body: "",
			image,
		});
		for (const text of ["[image]", "[image] look", "![x](blob:https://otto/1)"]) {
			expect(lineView({ id: "9", who: "owner", text })).toEqual({ id: "9", who: "owner", heads: [], body: text });
		}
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

describe("images said from the phone", () => {
	const owner = (id: string, text: string) => ({ id, who: "owner" as const, text });
	const image = { name: "shot.png", type: "image/png" as const, bytes: new Uint8Array([1]) };

	it("shows an image being said until Otto took it and its line is in the Conversation", () => {
		const outbox = new Outbox();
		const id = outbox.sayingImage(image, "", "r1");
		expect(outbox.said).toEqual([{ id, text: "", image, state: "sending" }]);
		// Otto took it, and answers an earlier line first: it waits.
		outbox.took(id);
		outbox.sync([owner("a", "")], new Map([["a", "r0"]]), true);
		expect(outbox.said).toHaveLength(1);
		outbox.sync(
			[owner("a", ""), owner("b", "")],
			new Map([
				["a", "r0"],
				["b", "r1"],
			]),
			true,
		);
		expect(outbox.said).toEqual([]);
	});

	it("knows an image's line though its note reads otherwise in the Conversation", () => {
		const outbox = new Outbox();
		outbox.sayingImage(image, "my token is x", "r1");
		outbox.sync([owner("a", "my token is [removed]")], new Map([["a", "r1"]]), true);
		expect(outbox.said).toEqual([]);
	});

	it("lets go of an image Otto took once nothing waits, though its line is older than the phone's", () => {
		const outbox = new Outbox();
		outbox.took(outbox.sayingImage(image, "", "r1"));
		outbox.sync([owner("z", "later")], new Map(), true);
		expect(outbox.said).toHaveLength(1);
		outbox.sync([owner("z", "later")], new Map(), false);
		expect(outbox.said).toEqual([]);
	});

	it("never takes another image with the same note, or none, for the one being said", () => {
		const outbox = new Outbox();
		const mine = { ...image, bytes: new Uint8Array([2]) };
		const id = outbox.sayingImage(mine, "", "mine");
		const pending = [{ id, text: "", image: mine, state: "sending" }];
		// Another tab's image, with no note either, lands first.
		const other = owner("a", "");
		outbox.sync([other], new Map([["a", "other"]]), true);
		expect(outbox.said).toEqual(pending);
		// Otto took this one, which waits for the answer to the other.
		outbox.took(id);
		outbox.sync([other], new Map([["a", "other"]]), true);
		expect(outbox.said).toEqual(pending);
		outbox.sync(
			[other, owner("b", "")],
			new Map([
				["a", "other"],
				["b", "mine"],
			]),
			true,
		);
		expect(outbox.said).toEqual([]);
	});

	it("matches a line of text and an image with the same words each to its own line", () => {
		const outbox = new Outbox();
		const text = outbox.saying("look", []);
		const withImage = outbox.sayingImage(image, "look", "r1");
		const imageLine = { ...owner("i", "look"), image: true };
		outbox.sync([imageLine], new Map([["i", "r1"]]), true);
		expect(outbox.said.map(({ id }) => id)).toEqual([text]);
		outbox.sync([imageLine, owner("t", "look")], new Map([["i", "r1"]]), true);
		expect(outbox.said).toEqual([]);
		expect(withImage).not.toBe(text);
	});

	it("never takes another tab's image line for a line of text, though what describes the image comes after it", () => {
		const outbox = new Outbox();
		const text = outbox.saying("look", []);
		const pending = [{ id: text, text: "look", state: "sending" }];
		const other = { ...owner("i", "look"), image: true };
		outbox.sync([other], new Map(), true);
		expect(outbox.said).toEqual(pending);
		outbox.sync([other], new Map([["i", "other"]]), true);
		expect(outbox.said).toEqual(pending);
		outbox.sync([other, owner("t", "look")], new Map([["i", "other"]]), true);
		expect(outbox.said).toEqual([]);
	});

	it("sends an unconfirmed image again under its own request ID, and never calls it unsent after that", () => {
		const outbox = new Outbox();
		const id = outbox.sayingImage(image, "note", "r1");
		outbox.failed(id, "the link dropped", "unconfirmed");
		expect(outbox.said).toMatchObject([{ state: "unconfirmed", image }]);
		expect(Outbox.canSendAgain("unconfirmed", true)).toBe(true);
		expect(outbox.sayingAgain(id)).toEqual({ image, note: "note", requestId: "r1" });
		expect(outbox.said).toEqual([{ id, text: "note", image, state: "sending" }]);
		// This send never left the phone, but Otto may have the first.
		outbox.failed(id, "Otto can't be reached", "not_sent");
		expect(outbox.said).toMatchObject([{ state: "unconfirmed", error: "Otto can't be reached" }]);
		expect(outbox.sayingAgain(id)?.requestId).toBe("r1");
	});

	it("asks again under a new request ID once Otto's model couldn't look, and not at all for an image Otto refused", () => {
		const outbox = new Outbox();
		const blind = outbox.sayingImage(image, "", "r1");
		outbox.failed(blind, "can't look", "model_cannot_see");
		const again = outbox.sayingAgain(blind);
		expect(again).toMatchObject({ image, note: "" });
		expect(again?.requestId).not.toBe("r1");
		const damaged = outbox.sayingImage(image, "", "r2");
		outbox.failed(damaged, "damaged", "refused");
		expect(Outbox.canSendAgain("refused", true)).toBe(false);
		expect(outbox.sayingAgain(damaged)).toBeUndefined();
		expect(outbox.said).toMatchObject([{ id: blind }, { id: damaged, state: "refused", error: "damaged" }]);
	});
});
