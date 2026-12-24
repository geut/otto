// Fake model providers on 127.0.0.1 for the e2e tests: OpenAI's Responses API and Anthropic's Messages API, streaming.
// Each records every request (path, headers, parsed body) and answers the scripted turns in order: words, sent a few at
// a time so the answer streams, a tool call, or an error. With no turn left, or on another path, it answers 500.
import { createServer, type IncomingHttpHeaders, type ServerResponse } from "node:http";

export type ModelRequest = {
	readonly path: string;
	readonly headers: IncomingHttpHeaders;
	// biome-ignore lint/suspicious/noExplicitAny: the provider's request, read loosely.
	readonly body: any;
};

export type Turn =
	/** Words; a function gets the output of the last tool the model called. */
	| { readonly text: string | ((toolOutput: string) => string) }
	| { readonly tool: string; readonly args: object }
	/** A refusal: this HTTP status, with this message in an error body. */
	| { readonly status: number; readonly error: string };

export type FakeModels = {
	/** The origin, such as `http://127.0.0.1:41234`. */
	readonly url: string;
	readonly requests: ModelRequest[];
	script(...turns: Turn[]): void;
	stop(): Promise<void>;
};

/** Longer than the 100 ms between the Conversation's frames, so each piece shows. */
const PIECE_MS = 200;
const pieces = (text: string) => text.match(/\S+\s*/g) ?? [text];
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Send = (event: { type: string; [field: string]: unknown }) => void;
type Api = {
	readonly path: string;
	/** The output of the last tool the model called, as the request hands it back. */
	toolOutput(body: ModelRequest["body"]): string;
	answer(send: Send, model: string, turn: { text: string } | { tool: string; args: object }): Promise<void>;
};

const asText = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value));
let ids = 0;

const openai: Api = {
	path: "/v1/responses",
	toolOutput: (body) =>
		asText(body.input.findLast((item: { type?: string }) => item.type === "function_call_output")?.output ?? ""),
	async answer(send, model, turn) {
		const id = `${++ids}`;
		const response = { id: `resp_${id}`, object: "response", model, output: [] };
		send({ type: "response.created", response: { ...response, status: "in_progress" } });
		if ("tool" in turn) {
			const args = JSON.stringify(turn.args);
			const item = { type: "function_call", id: `fc_${id}`, call_id: `call_${id}`, name: turn.tool };
			send({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } });
			send({ type: "response.function_call_arguments.delta", output_index: 0, item_id: item.id, delta: args });
			send({ type: "response.output_item.done", output_index: 0, item: { ...item, arguments: args } });
		} else {
			const item = { type: "message", id: `msg_${id}`, role: "assistant" };
			send({ type: "response.output_item.added", output_index: 0, item: { ...item, content: [] } });
			for (const delta of pieces(turn.text)) {
				send({ type: "response.output_text.delta", output_index: 0, content_index: 0, item_id: item.id, delta });
				await sleep(PIECE_MS);
			}
			const content = [{ type: "output_text", text: turn.text, annotations: [] }];
			send({ type: "response.output_item.done", output_index: 0, item: { ...item, content } });
		}
		const usage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };
		send({ type: "response.completed", response: { ...response, status: "completed", usage } });
	},
};

const anthropic: Api = {
	path: "/v1/messages",
	toolOutput: (body) => {
		const parts = body.messages.flatMap((message: { content: unknown }) =>
			Array.isArray(message.content) ? message.content : [],
		);
		return asText(parts.findLast((part: { type?: string }) => part.type === "tool_result")?.content ?? "");
	},
	async answer(send, model, turn) {
		const id = `${++ids}`;
		const message = { id: `msg_${id}`, type: "message", role: "assistant", model, content: [] };
		send({ type: "message_start", message: { ...message, usage: { input_tokens: 10, output_tokens: 0 } } });
		if ("tool" in turn) {
			const block = { type: "tool_use", id: `toolu_${id}`, name: turn.tool, input: {} };
			send({ type: "content_block_start", index: 0, content_block: block });
			const delta = { type: "input_json_delta", partial_json: JSON.stringify(turn.args) };
			send({ type: "content_block_delta", index: 0, delta });
		} else {
			send({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
			for (const text of pieces(turn.text)) {
				send({ type: "content_block_delta", index: 0, delta: { type: "text_delta", text } });
				await sleep(PIECE_MS);
			}
		}
		send({ type: "content_block_stop", index: 0 });
		const stop_reason = "tool" in turn ? "tool_use" : "end_turn";
		send({ type: "message_delta", delta: { stop_reason }, usage: { output_tokens: 5 } });
		send({ type: "message_stop" });
	},
};

async function startFake(api: Api): Promise<FakeModels> {
	const turns: Turn[] = [];
	const requests: ModelRequest[] = [];
	const reply = async (request: ModelRequest, response: ServerResponse) => {
		const turn = request.path.split("?")[0] === api.path ? turns.shift() : undefined;
		if (turn === undefined) {
			response.writeHead(500, { "content-type": "application/json" });
			response.end(JSON.stringify({ error: { message: `nothing scripted for ${request.path}` } }));
			return;
		}
		if ("error" in turn) {
			response.writeHead(turn.status, { "content-type": "application/json" });
			response.end(JSON.stringify({ type: "error", error: { type: "authentication_error", message: turn.error } }));
			return;
		}
		response.writeHead(200, { "content-type": "text/event-stream" });
		const send: Send = (event) => response.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
		const said =
			"text" in turn && typeof turn.text === "function" ? { text: turn.text(api.toolOutput(request.body)) } : turn;
		await api.answer(send, request.body.model, said as { text: string } | { tool: string; args: object });
		response.end();
	};
	const server = createServer(async (incoming, response) => {
		let text = "";
		for await (const chunk of incoming.setEncoding("utf8")) text += chunk;
		const request = { path: incoming.url ?? "/", headers: incoming.headers, body: text === "" ? {} : JSON.parse(text) };
		requests.push(request);
		await reply(request, response);
	});
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = server.address() as { port: number };
	return {
		url: `http://127.0.0.1:${port}`,
		requests,
		script: (...next) => {
			turns.splice(0, turns.length, ...next);
		},
		stop: () =>
			new Promise<void>((resolve) => {
				server.closeAllConnections();
				server.close(() => resolve());
			}),
	};
}

export const startFakeOpenAI = () => startFake(openai);
export const startFakeAnthropic = () => startFake(anthropic);
