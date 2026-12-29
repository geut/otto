// The composer's attachment: an image pasted into it or picked with "Attach", shown as a thumbnail with a button that
// takes it away, until it is sent (`image.ts` decides what can be). A file's name goes in as text (`textContent`).
import { type AttachedImage, checkFile, NOT_READ, pastedImage, START_BYTES } from "./image.ts";
import { visible } from "./view.ts";

/** An attached image, and its picture: one element, moved from the composer to its message below the Conversation. */
export type Attached = AttachedImage & { readonly picture: HTMLImageElement };

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const attach = $<HTMLButtonElement>("attach");
const file = $<HTMLInputElement>("attach-file");
const chip = $<HTMLElement>("attachment");
const thumbnail = $<HTMLElement>("attachment-picture");
const name = $<HTMLElement>("attachment-name");
const remove = $<HTMLButtonElement>("attachment-remove");
const problem = $<HTMLParagraphElement>("attach-problem");
const announced = $<HTMLParagraphElement>("attached");

/** The picture of `bytes`. Its `blob:` URL is let go once loaded: the element keeps the image, wherever it is moved. */
function pictureOf(bytes: Uint8Array<ArrayBuffer>, type: string, alt: string): HTMLImageElement {
	const picture = document.createElement("img");
	picture.alt = alt;
	const url = URL.createObjectURL(new Blob([bytes], { type }));
	const loaded = () => URL.revokeObjectURL(url);
	picture.addEventListener("load", loaded, { once: true });
	picture.addEventListener("error", loaded, { once: true });
	picture.src = url;
	return picture;
}

export class Attachment {
	readonly #change: (apply: () => void) => void;
	#image: Attached | undefined;
	/** The file being read now, if any: the last one attached. */
	#reading: File | undefined;

	/** Takes images pasted into `composer`. `change` runs `apply`, which changes what is attached, read or shown of it. */
	constructor(composer: HTMLElement, change: (apply: () => void) => void) {
		this.#change = change;
		composer.addEventListener("paste", (event) => {
			const pasted = pastedImage([...(event.clipboardData?.files ?? [])]);
			if (pasted === undefined) return;
			event.preventDefault();
			void this.#read(pasted);
		});
		attach.addEventListener("click", () => file.click());
		file.addEventListener("change", () => {
			const picked = file.files?.[0];
			// So that picking the same file again, once removed, is a change too.
			file.value = "";
			if (picked !== undefined) void this.#read(picked);
		});
		remove.addEventListener("click", () => {
			this.#show(undefined, "Image removed.");
			// The button is gone: the focus goes on in the composer, without a phone's keyboard opening.
			attach.focus();
		});
	}

	get image(): Attached | undefined {
		return this.#image;
	}

	/** Whether a file is being read: a message sent now would go without it. */
	get reading(): boolean {
		return this.#reading !== undefined;
	}

	/** Takes the image out of the composer to send it, if there is one, and what was said about the last file. */
	take(): Attached | undefined {
		const image = this.#image;
		this.#show(undefined, "");
		return image;
	}

	async #read(from: File): Promise<void> {
		this.#change(() => {
			this.#reading = from;
		});
		let refusal = NOT_READ;
		let read: Attached | undefined;
		try {
			const checked = checkFile(from, new Uint8Array(await from.slice(0, START_BYTES).arrayBuffer()));
			if ("refusal" in checked) refusal = checked.refusal;
			else {
				const bytes = new Uint8Array(await from.arrayBuffer());
				const { type } = checked;
				const shown = visible(from.name) || (type === "image/png" ? "PNG image" : "JPEG image");
				read = { name: shown, type, bytes, picture: pictureOf(bytes, type, `Your image, ${shown}`) };
			}
		} catch (error) {
			console.error("otto: attach", error);
		}
		// Another file was attached meanwhile: that one counts.
		if (this.#reading !== from) return;
		this.#reading = undefined;
		// What was attached before a refused file stays.
		if (read === undefined) this.#show(this.#image, refusal, true);
		else this.#show(read, `Image attached: ${read.name}.`);
	}

	/** Shows `image` as attached and tells a screen reader `says`, which is shown too when it says a file is `refused`. */
	#show(image: Attached | undefined, says: string, refused = false): void {
		this.#change(() => {
			this.#image = image;
			thumbnail.replaceChildren(...(image === undefined ? [] : [image.picture]));
			name.textContent = image?.name ?? "";
			chip.hidden = image === undefined;
			announced.textContent = says;
			problem.textContent = refused ? says : "";
			problem.hidden = !refused;
		});
	}
}
