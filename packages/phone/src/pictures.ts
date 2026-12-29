// Draws the images of the owner's lines (`line-images.ts` reads them back), each in one element kept while its line is
// in the Conversation, and shows the one tapped at full size.
import type { LineImage } from "@otto/core/conversation";
import { type LineImageState, LineImages, type LineImagesOptions } from "./line-images.ts";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const viewer = $<HTMLDialogElement>("viewer");
const viewerImage = $<HTMLElement>("viewer-image");
$<HTMLButtonElement>("viewer-close").addEventListener("click", () => viewer.close());
// Escape closes it too, as the browser does for any modal dialog.
viewer.addEventListener("close", () => viewerImage.replaceChildren());

/** The tallest a line's image is drawn, in rem. */
const TALLEST = 24;

function openViewer(url: string): void {
	const image = document.createElement("img");
	image.alt = "Your image, at full size";
	image.src = url;
	viewerImage.replaceChildren(image);
	viewer.showModal();
	viewerImage.scrollTo(0, 0);
}

export class Pictures {
	readonly #change: (apply: () => void) => void;
	readonly #images: LineImages;
	readonly #frames = new Map<string, HTMLElement>();

	/** `change` runs `apply`, which changes what is drawn, and so maybe how tall the Conversation is. */
	constructor(options: Pick<LineImagesOptions, "read" | "onError">, change: (apply: () => void) => void) {
		this.#change = change;
		this.#images = new LineImages({
			...options,
			urlOf: ({ image, type }) => URL.createObjectURL(new Blob([new Uint8Array(image)], { type })),
			release: (url) => URL.revokeObjectURL(url),
			onChange: (line, state) => {
				const frame = this.#frames.get(line);
				if (frame !== undefined) this.#change(() => this.#fill(frame, line, state));
			},
		});
	}

	/** As `LineImages.sync`. */
	sync(images: readonly LineImage[], link: number | undefined): void {
		this.#images.sync(images, link);
		for (const line of this.#frames.keys()) if (this.#images.of(line) === undefined) this.#frames.delete(line);
	}

	/** The element that shows `image` in its line. It has the image's shape before the image is there. */
	frame(image: LineImage): HTMLElement {
		const known = this.#frames.get(image.line);
		if (known !== undefined) return known;
		const frame = document.createElement("div");
		const { width, height } = image;
		// Set from here, not in the markup: the page's policy allows no inline style there.
		frame.style.setProperty("--shape", `${width} / ${height}`);
		frame.style.setProperty("--width", `min(100%, ${width}px, ${(TALLEST * width) / height}rem)`);
		this.#frames.set(image.line, frame);
		this.#fill(frame, image.line, this.#images.of(image.line) ?? { state: "loading" });
		return frame;
	}

	#fill(frame: HTMLElement, line: string, state: LineImageState): void {
		frame.className = `image ${state.state}`;
		if (state.state !== "loaded") {
			const says = document.createElement("p");
			says.className = state.state === "failed" ? "error" : "note";
			says.textContent = state.state === "failed" ? "Couldn't load the image." : "Loading the image…";
			frame.replaceChildren(says);
			return;
		}
		const { url } = state;
		const image = document.createElement("img");
		image.alt = "Your image";
		image.addEventListener("error", () => this.#images.broken(line), { once: true });
		image.src = url;
		const open = document.createElement("button");
		open.type = "button";
		open.className = "image-open";
		open.setAttribute("aria-label", "Your image: open it at full size");
		open.setAttribute("aria-haspopup", "dialog");
		open.addEventListener("click", () => openViewer(url));
		open.append(image);
		frame.replaceChildren(open);
	}
}
