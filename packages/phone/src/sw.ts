// Otto's service worker (`/sw.js`, scope `/`): it shows each push as a notification and opens the app at the push's URL
// on a tap. It serves no fetch: the app's files come from the network, behind Access, as before. Bundled by `build.ts`.
// What it shows and where a tap goes are decided in `notify.ts`.
import { notificationOf, openFromNotification, openUrl, type WindowClients } from "./notify.ts";

// The worker's global scope, as far as this file uses it (the page's `dom` lib has no service worker types).
type ExtendableEvent = Event & { waitUntil(promise: Promise<unknown>): void };
type PushEvent = ExtendableEvent & { readonly data: { text(): string } | null };
type NotificationClickEvent = ExtendableEvent & {
	readonly notification: Notification & { readonly data: { readonly url?: unknown } | null };
};
type Scope = {
	readonly location: Location;
	readonly registration: ServiceWorkerRegistration;
	readonly clients: WindowClients & { claim(): Promise<void> };
	skipWaiting(): Promise<void>;
	addEventListener(type: "install" | "activate", listener: (event: ExtendableEvent) => void): void;
	addEventListener(type: "push", listener: (event: PushEvent) => void): void;
	addEventListener(type: "notificationclick", listener: (event: NotificationClickEvent) => void): void;
};

/** The notifications' icon, a `data:` PNG that `build.ts` puts in the bundle: no fetch, so no Access login, to show it. */
declare const NOTIFICATION_ICON: string;

const worker = self as unknown as Scope;
const origin = worker.location.origin;

// A new version takes over at once: it holds no state, and the page needs nothing from the old one.
worker.addEventListener("install", (event) => event.waitUntil(worker.skipWaiting()));
worker.addEventListener("activate", (event) => event.waitUntil(worker.clients.claim()));

// Every push shows a notification (subscribed with `userVisibleOnly`), even one whose payload can't be read.
worker.addEventListener("push", (event) => {
	let payload: string | null = null;
	try {
		payload = event.data?.text() ?? null;
	} catch {}
	const { title, options } = notificationOf(payload, origin, NOTIFICATION_ICON);
	event.waitUntil(worker.registration.showNotification(title, options));
});

worker.addEventListener("notificationclick", (event) => {
	event.notification.close();
	event.waitUntil(openFromNotification(worker.clients, openUrl(event.notification.data?.url, origin), origin));
});
