// A Server-Sent Events parser, as the WHATWG `EventSource` reads a stream: lines end in LF, CR or CRLF; a blank line
// ends an event; `data` lines join with LF; a line starting with `:` is a comment. Fed text as it arrives, in any cut.

/**
 * One event as the stream gives it. `id` is the `id` field given with this event, if any: unlike `EventSource`, an event
 * without one doesn't inherit the last, since the follower takes each event's revision from its own `id`.
 */
export type SseEvent = { readonly id: string | undefined; readonly event: string; readonly data: string };

export type SseItem =
	| { readonly type: "event"; readonly event: SseEvent }
	| { readonly type: "comment"; readonly text: string };

/** A line longer than this (a stream that never ends a line) is a broken stream. */
const MAX_LINE = 1 << 20;

export class SseParser {
	#buffer = "";
	/** A CR ended the last chunk: an LF that starts the next one belongs to it. */
	#afterCr = false;
	#id: string | undefined;
	#event = "";
	#data: string[] = [];
	#hasData = false;

	/** The items `text` completes, in order. Throws when a line grows past a megabyte. */
	push(text: string): SseItem[] {
		let chunk = text;
		if (this.#afterCr && chunk.startsWith("\n")) chunk = chunk.slice(1);
		this.#afterCr = false;
		this.#buffer += chunk;
		const items: SseItem[] = [];
		for (;;) {
			const end = this.#buffer.search(/[\r\n]/);
			if (end < 0) break;
			const line = this.#buffer.slice(0, end);
			let next = end + 1;
			if (this.#buffer[end] === "\r") {
				if (end + 1 === this.#buffer.length) this.#afterCr = true;
				else if (this.#buffer[end + 1] === "\n") next = end + 2;
			}
			this.#buffer = this.#buffer.slice(next);
			const item = this.#line(line);
			if (item !== undefined) items.push(item);
		}
		if (this.#buffer.length > MAX_LINE) throw new Error("the event stream sent a line too long to be one");
		return items;
	}

	#line(line: string): SseItem | undefined {
		if (line === "") return this.#dispatch();
		if (line.startsWith(":")) return { type: "comment", text: line.slice(1).replace(/^ /, "") };
		const colon = line.indexOf(":");
		const field = colon < 0 ? line : line.slice(0, colon);
		const value = colon < 0 ? "" : line.slice(colon + 1).replace(/^ /, "");
		switch (field) {
			case "id":
				if (!value.includes("\0")) this.#id = value;
				break;
			case "event":
				this.#event = value;
				break;
			case "data":
				this.#data.push(value);
				this.#hasData = true;
				break;
		}
		return undefined;
	}

	#dispatch(): SseItem | undefined {
		const item: SseItem | undefined = this.#hasData
			? { type: "event", event: { id: this.#id, event: this.#event || "message", data: this.#data.join("\n") } }
			: undefined;
		this.#id = undefined;
		this.#event = "";
		this.#data = [];
		this.#hasData = false;
		return item;
	}
}
