import type { ImageRead, LineImage } from "@otto/core/conversation";
import { describe, expect, it, vi } from "vitest";
import { LineImages } from "../src/line-images.ts";

const listed = (...lines: string[]): LineImage[] =>
	lines.map((line) => ({
		...{ line, requestId: line, type: "image/png", width: 320, height: 200, bytes: 1, shrunk: false },
	}));
const IMAGE: ImageRead = { result: "image", type: "image/png", image: new Uint8Array([1]) };
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

/** Line images whose reads the test settles, with the URLs made and let go. */
function setup(timeoutMs?: number) {
	const reads: Array<{ line: string; resolve: (read: ImageRead) => void; reject: (error: Error) => void }> = [];
	const released: string[] = [];
	let urls = 0;
	const images = new LineImages({
		read: (line) => new Promise((resolve, reject) => reads.push({ line, resolve, reject })),
		urlOf: () => `blob:${++urls}`,
		release: (url) => released.push(url),
		onChange: () => {},
		...(timeoutMs === undefined ? {} : { timeoutMs }),
	});
	const settleRead = async (at: number, outcome: ImageRead | Error) => {
		if (outcome instanceof Error) reads[at]?.reject(outcome);
		else reads[at]?.resolve(outcome);
		await settle();
	};
	return { images, reads, released, settleRead, lines: () => reads.map(({ line }) => line) };
}

describe("the images of the Conversation's lines", () => {
	it("are read once each, the newest first and one at a time, however often the page draws", async () => {
		const { images, lines, settleRead } = setup();
		images.sync(listed("1", "2"), 10);
		images.sync(listed("1", "2"), 10);
		expect(lines()).toEqual(["2"]);
		expect(images.of("2")).toEqual({ state: "loading" });
		await settleRead(0, IMAGE);
		expect(images.of("2")).toEqual({ state: "loaded", url: "blob:1" });
		expect(lines()).toEqual(["2", "1"]);
		await settleRead(1, IMAGE);
		// Another link doesn't read them again either.
		images.sync(listed("1", "2"), 20);
		expect(lines()).toHaveLength(2);
		expect(images.of("3")).toBeUndefined();
	});

	it("wait for a link", () => {
		const { images, lines } = setup();
		images.sync(listed("1"), undefined);
		expect(lines()).toEqual([]);
		expect(images.of("1")).toEqual({ state: "loading" });
		images.sync(listed("1"), 10);
		expect(lines()).toEqual(["1"]);
	});

	it("fail alone when they can't be read, and are read again on the next link only", async () => {
		const { images, lines, settleRead } = setup();
		images.sync(listed("1", "2"), 10);
		await settleRead(0, new Error("the link dropped"));
		expect(images.of("2")).toEqual({ state: "failed" });
		await settleRead(1, IMAGE);
		expect(images.of("1")?.state).toBe("loaded");
		images.sync(listed("1", "2"), 10);
		images.sync(listed("1", "2"), undefined);
		expect(lines()).toEqual(["2", "1"]);
		images.sync(listed("1", "2"), 20);
		expect(images.of("2")).toEqual({ state: "loading" });
		await settleRead(2, IMAGE);
		expect(images.of("2")?.state).toBe("loaded");
	});

	it("are read again when the read failed only once the next link was there", async () => {
		const { images, lines, settleRead } = setup();
		images.sync(listed("1"), 10);
		images.sync(listed("1"), 20);
		await settleRead(0, new Error("the link dropped"));
		expect(lines()).toEqual(["1", "1"]);
	});

	it("fail for good when Otto has none, or the browser can't draw it", async () => {
		const { images, lines, released, settleRead } = setup();
		images.sync(listed("1", "2"), 10);
		await settleRead(0, { result: "not_found" });
		await settleRead(1, IMAGE);
		images.broken("1");
		expect(released).toEqual(["blob:1"]);
		images.sync(listed("1", "2"), 20);
		expect([images.of("1"), images.of("2")]).toEqual([{ state: "failed" }, { state: "failed" }]);
		expect(lines()).toHaveLength(2);
	});

	it("fail when a read never settles, which holds up no other, and still show if it comes late", async () => {
		const { images, lines, settleRead } = setup(20);
		images.sync(listed("1", "2"), 10);
		await vi.waitFor(() => expect(lines()).toEqual(["2", "1"]));
		expect(images.of("2")).toEqual({ state: "failed" });
		await settleRead(1, IMAGE);
		expect(images.of("1")).toEqual({ state: "loaded", url: "blob:1" });
		await settleRead(0, IMAGE);
		expect(images.of("2")).toEqual({ state: "loaded", url: "blob:2" });
	});

	it("are shown once when a late read and the next link's both come", async () => {
		const { images, lines, settleRead } = setup(20);
		images.sync(listed("1"), 10);
		await vi.waitFor(() => expect(images.of("1")).toEqual({ state: "failed" }));
		images.sync(listed("1"), 20);
		expect(lines()).toEqual(["1", "1"]);
		await settleRead(0, IMAGE);
		await settleRead(1, IMAGE);
		expect(images.of("1")).toEqual({ state: "loaded", url: "blob:1" });
	});

	it("are let go with their line, also when it left while its image was read", async () => {
		const { images, released, settleRead } = setup();
		images.sync(listed("1", "2"), 10);
		await settleRead(0, IMAGE);
		images.sync(listed("3"), 10);
		expect(released).toEqual(["blob:1"]);
		await settleRead(1, IMAGE);
		expect(images.of("1")).toBeUndefined();
		expect(images.of("2")).toBeUndefined();
		// No URL was made for the one that left.
		await settleRead(2, IMAGE);
		expect(images.of("3")).toEqual({ state: "loaded", url: "blob:2" });
	});
});
