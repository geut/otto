import { describe, expect, it } from "vitest";
import { SseParser } from "../src/sse.ts";

describe("the event stream parser", () => {
	it("reads events, comments and multi-line data, however the text is cut", () => {
		const text =
			': from revision 4\n\nid: 5\nevent: start\ndata: {"a":1}\n\n: keep-alive\n\nid: 6\nevent: card\ndata: one\ndata: two\n\n';
		const whole = new SseParser().push(text);
		expect(whole).toEqual([
			{ type: "comment", text: "from revision 4" },
			{ type: "event", event: { id: "5", event: "start", data: '{"a":1}' } },
			{ type: "comment", text: "keep-alive" },
			{ type: "event", event: { id: "6", event: "card", data: "one\ntwo" } },
		]);
		const parser = new SseParser();
		const cut = [...text].flatMap((char) => parser.push(char));
		expect(cut).toEqual(whole);
	});

	it("takes CR and CRLF line ends, also split across chunks", () => {
		const parser = new SseParser();
		const items = [...parser.push("id: 1\r\ndata: x\r"), ...parser.push("\n\r"), ...parser.push("id: 2\rdata: y\r\r")];
		expect(items).toEqual([
			{ type: "event", event: { id: "1", event: "message", data: "x" } },
			{ type: "event", event: { id: "2", event: "message", data: "y" } },
		]);
	});

	it("dispatches nothing for an event without data, and doesn't carry an id over to the next event", () => {
		const parser = new SseParser();
		expect(parser.push("id: 7\nevent: start\n\ndata: z\n\n")).toEqual([
			{ type: "event", event: { id: undefined, event: "message", data: "z" } },
		]);
	});

	it("ignores unknown fields and takes a field with no colon as empty", () => {
		expect(new SseParser().push("retry: 10\nfoo: bar\ndata\n\n")).toEqual([
			{ type: "event", event: { id: undefined, event: "message", data: "" } },
		]);
	});

	it("refuses a line that never ends", () => {
		const parser = new SseParser();
		expect(() => parser.push("x".repeat((1 << 20) + 1))).toThrow(/too long/);
	});
});
