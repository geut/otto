import { MAX_IMAGE_BYTES } from "@otto/core/image-type";
import { describe, expect, it } from "vitest";
import { checkFile, pastedImage, refusalOf, TOO_LARGE, WRONG_TYPE } from "../src/image.ts";

const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46]);
const GIF = new Uint8Array(Buffer.from("GIF89a.."));

describe("a file attached in the composer", () => {
	it("is taken as the PNG or JPEG its first bytes say it is", () => {
		expect(checkFile({ type: "image/png", size: 100 }, PNG)).toEqual({ type: "image/png" });
		expect(checkFile({ type: "image/jpeg", size: 100 }, JPEG)).toEqual({ type: "image/jpeg" });
		// Misnamed as the other, or with no type known to the browser.
		expect(checkFile({ type: "image/png", size: 100 }, JPEG)).toEqual({ type: "image/jpeg" });
		expect(checkFile({ type: "", size: 100 }, PNG)).toEqual({ type: "image/png" });
	});

	it("isn't taken when its declared type or its bytes are anything else", () => {
		for (const [type, start] of [
			["image/gif", GIF],
			["image/png", GIF],
			["image/heic", JPEG],
			["application/pdf", PNG],
			["image/png", new Uint8Array()],
		] as const) {
			expect(checkFile({ type, size: 100 }, start), type).toEqual({ refusal: WRONG_TYPE });
		}
		expect(WRONG_TYPE).toContain("Only PNG and JPEG");
	});

	it("may be as large as Otto takes, and no larger", () => {
		expect(checkFile({ type: "image/png", size: MAX_IMAGE_BYTES }, PNG)).toEqual({ type: "image/png" });
		expect(checkFile({ type: "image/png", size: MAX_IMAGE_BYTES + 1 }, PNG)).toEqual({ refusal: TOO_LARGE });
		expect(TOO_LARGE).toContain("at most 10 MB");
	});
});

describe("a paste into the composer", () => {
	it("brings its PNG or JPEG first, else another image, and leaves the rest to the browser", () => {
		const [tiff, png, pdf] = [{ type: "image/tiff" }, { type: "image/png" }, { type: "application/pdf" }];
		expect(pastedImage([tiff, png])).toBe(png);
		expect(pastedImage([pdf, tiff])).toBe(tiff);
		expect(pastedImage([pdf])).toBeUndefined();
		expect(pastedImage([])).toBeUndefined();
	});
});

describe("an image Otto refuses", () => {
	it("shows Otto's reason", () => {
		for (const result of ["unsupported_type", "too_large", "unreadable"] as const) {
			expect(refusalOf({ result, message: "Otto's reason." })).toEqual({ state: "refused", text: "Otto's reason." });
		}
	});

	it("names the model that can't look at images, and the setting to change", () => {
		const { state, text } = refusalOf({ result: "model_cannot_see", model: "openai/words", message: "" });
		expect(state).toBe("model_cannot_see");
		expect(text).toContain("openai/words, can't look at images");
		expect(text).toContain("Set OTTO_MODEL to a model that can");
	});
});
