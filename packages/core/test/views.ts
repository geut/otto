// Factory views for tests: a status as the bridge would send it in a view.
import type { FactoryView, StatusData } from "../src/protocol.ts";

/** A view of this status, with nothing waiting on the owner, read at `readAt` (now by default). */
export const viewOf = ({ tickets, agents }: StatusData, readAt = Date.now()): FactoryView => ({
	readAt,
	tickets: tickets.map((ticket) => ({ ...ticket, waiting: null })),
	agents,
});
