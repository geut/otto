// The images of the Conversation's lines, read back from Otto once each and kept while the page has their line, decided
// without a page: which to read when, and what each line shows for its image meanwhile. Pure, so Node's unit tests run it.
import type { ImageRead, LineImage } from "@otto/core/conversation";

/** What a line shows for its image: that it loads, the image at `url`, or that it couldn't be loaded. */
export type LineImageState =
	| { readonly state: "loading" }
	| { readonly state: "loaded"; readonly url: string }
	| { readonly state: "failed" };

export type LineImagesOptions = {
	/** Reads a line's image back (`PhoneLink.readImage`). */
	readonly read: (line: string) => Promise<ImageRead>;
	/** Makes a URL that shows an image; `release` lets it go. */
	readonly urlOf: (read: Extract<ImageRead, { result: "image" }>) => string;
	readonly release: (url: string) => void;
	/** What `line` shows for its image changed. */
	readonly onChange: (line: string, state: LineImageState) => void;
	readonly onError?: (error: unknown) => void;
	/** How long a read may take before its image shows as failed and the next one is read: 20 s by default. */
	readonly timeoutMs?: number;
};

type Kept = {
	shown: LineImageState;
	/** The link a read failed on: a newer link tries again. Absent when trying again wouldn't help. */
	failedOn?: number;
};

const LOADING: LineImageState = { state: "loading" };
const FAILED: LineImageState = { state: "failed" };

export class LineImages {
	readonly #options: LineImagesOptions;
	/** By line, oldest first. */
	#kept = new Map<string, Kept>();
	#link: number | undefined;
	#reading = false;

	constructor(options: LineImagesOptions) {
		this.#options = options;
	}

	/**
	 * The Conversation's lines that carry an image are now `images`. `link` tells the link to Otto from the ones before
	 * it; undefined while there is none, when nothing is read.
	 */
	sync(images: readonly LineImage[], link: number | undefined): void {
		this.#link = link;
		const before = this.#kept;
		this.#kept = new Map(images.map(({ line }) => [line, before.get(line) ?? { shown: LOADING }]));
		for (const [line, { shown }] of before) {
			if (!this.#kept.has(line) && shown.state === "loaded") this.#options.release(shown.url);
		}
		for (const [line, kept] of this.#kept) this.#again(line, kept);
		void this.#readAll();
	}

	/** What `line` shows for its image; undefined for a line that carries none. */
	of(line: string): LineImageState | undefined {
		return this.#kept.get(line)?.shown;
	}

	/** The browser can't draw the image `line` shows. */
	broken(line: string): void {
		const kept = this.#kept.get(line);
		if (kept?.shown.state !== "loaded") return;
		this.#options.release(kept.shown.url);
		this.#show(line, kept, FAILED);
	}

	/** An image that failed on an earlier link loads again on this one. */
	#again(line: string, kept: Kept): void {
		if (kept.failedOn === undefined || this.#link === undefined || kept.failedOn === this.#link) return;
		delete kept.failedOn;
		this.#show(line, kept, LOADING);
	}

	#show(line: string, kept: Kept, shown: LineImageState): void {
		kept.shown = shown;
		this.#options.onChange(line, shown);
	}

	/** Reads what isn't read yet, one at a time, as they share the link with the Conversation; the newest line's first. */
	async #readAll(): Promise<void> {
		if (this.#reading) return;
		this.#reading = true;
		try {
			for (;;) {
				const link = this.#link;
				const next = [...this.#kept].findLast(([, { shown }]) => shown.state === "loading");
				if (link === undefined || next === undefined) return;
				await this.#read(...next, link);
			}
		} finally {
			this.#reading = false;
		}
	}

	/** Reads `line`'s image. Resolves once it is read, or took too long; one that comes later is still shown. */
	async #read(line: string, kept: Kept, link: number): Promise<void> {
		let timer: ReturnType<typeof setTimeout> | undefined;
		const late = new Promise<"late">((resolve) => {
			timer = setTimeout(() => resolve("late"), this.#options.timeoutMs ?? 20_000);
		});
		const reading = this.#options.read(line).catch((error: unknown) => {
			this.#options.onError?.(error);
			return undefined;
		});
		const read = await Promise.race([reading, late]);
		clearTimeout(timer);
		if (read !== "late") return this.#settle(line, kept, link, read);
		this.#settle(line, kept, link, undefined);
		void reading.then((read) => {
			if (read?.result === "image") this.#settle(line, kept, link, read);
		});
	}

	/** A read of `line`'s image on `link` gave `read`: undefined when it failed, or took too long. */
	#settle(line: string, kept: Kept, link: number, read: ImageRead | undefined): void {
		// Its line left the Conversation's window meanwhile.
		if (this.#kept.get(line) !== kept) return;
		// Another read of it, one of them late, settled it already.
		if (kept.shown.state !== "loading" && kept.failedOn === undefined) return;
		if (read?.result === "image") {
			delete kept.failedOn;
			this.#show(line, kept, { state: "loaded", url: this.#options.urlOf(read) });
			return;
		}
		if (read === undefined) kept.failedOn = link;
		this.#show(line, kept, FAILED);
		this.#again(line, kept);
	}
}
