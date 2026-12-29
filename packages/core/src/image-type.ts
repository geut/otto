// What images Otto takes, told without opening one: read by Otto (`image.ts`) and, before sending, by the phone app,
// which bundles this module alone.
import type { ImageType } from "./conversation.ts";

/** The most bytes of an image Otto takes, before it is fitted: 10 MB. */
export const MAX_IMAGE_BYTES = 10_000_000;

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_SIGNATURE = [0xff, 0xd8, 0xff];

/** The type `bytes` are, read from how they start; undefined for anything but PNG and JPEG. */
export function imageTypeOf(bytes: Uint8Array): ImageType | undefined {
	const starts = (signature: readonly number[]) => signature.every((byte, i) => bytes[i] === byte);
	return starts(PNG_SIGNATURE) ? "image/png" : starts(JPEG_SIGNATURE) ? "image/jpeg" : undefined;
}
