// The image the owner attaches to a message, decided without a page: whether Otto takes such a file, told before it is
// sent, and the words for each refusal, the phone's own and Otto's. Pure, so Node's unit tests run it.
import type { ImageOutcome, ImageType } from "@otto/core/conversation";
import { imageTypeOf, MAX_IMAGE_BYTES } from "@otto/core/image-type";
import type { SayState } from "./view.ts";

/** An image attached in the composer: its bytes as they were in its file, with the type they are. */
export type AttachedImage = { readonly name: string; readonly type: ImageType; readonly bytes: Uint8Array };

/** What the phone reads of a file before its bytes. */
export type FileFacts = { readonly type: string; readonly size: number };

/** The types Otto takes, as a file declares them. */
const TYPES: readonly string[] = ["image/png", "image/jpeg"] satisfies ImageType[];

/** How many of a file's first bytes `checkFile` needs. */
export const START_BYTES = 8;

export const WRONG_TYPE = "Only PNG and JPEG screenshots can be sent.";
export const TOO_LARGE = `That image is too large: it may be at most ${MAX_IMAGE_BYTES / 1_000_000} MB. Crop it or make it smaller.`;
export const NOT_READ = "That file couldn't be read. Try attaching it again.";

/**
 * Whether Otto takes a file, by the type it declares (a browser may know none), its size and its first bytes: the type
 * its bytes are, or why not.
 */
export function checkFile({ type, size }: FileFacts, start: Uint8Array): { type: ImageType } | { refusal: string } {
	const own = imageTypeOf(start);
	if (own === undefined || (type !== "" && !TYPES.includes(type))) return { refusal: WRONG_TYPE };
	return size > MAX_IMAGE_BYTES ? { refusal: TOO_LARGE } : { type: own };
}

/**
 * The file a paste brings to attach, if any: a PNG or JPEG first, as a clipboard may hold one image in several types,
 * else any other image, for the composer to say it can't be sent. Undefined leaves the paste to the browser.
 */
export function pastedImage<File extends { readonly type: string }>(files: readonly File[]): File | undefined {
	return files.find(({ type }) => TYPES.includes(type)) ?? files.find(({ type }) => type.startsWith("image/"));
}

/** An image Otto didn't take, as its failed message shows it: Otto's reason, and what to change. */
export function refusalOf(outcome: Exclude<ImageOutcome, { result: "said" }>): {
	readonly state: Extract<SayState, "refused" | "model_cannot_see">;
	readonly text: string;
} {
	if (outcome.result !== "model_cannot_see") return { state: "refused", text: outcome.message };
	return {
		state: "model_cannot_see",
		text:
			`Otto's model, ${outcome.model}, can't look at images, so Otto didn't see it. Set OTTO_MODEL to a model that ` +
			"can and send it again, or say it in words.",
	};
}
