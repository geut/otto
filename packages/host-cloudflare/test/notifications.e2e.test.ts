// Turning Otto's notifications on from the phone, in a real browser: `wrangler dev` runs the real Worker, which serves
// the built app (no Access: `OTTO_LOCAL_DEV`, where every caller is the owner), and full Chromium opens the page. It can't
// reach a real push service in the sandbox, so an init script stands in for `PushManager.subscribe`: it hands back a
// subscription on the fake push service (`fake-push.ts`) with keys the test made. Otto's pushes land there, the test
// decrypts them and delivers them to the page's real service worker (CDP `ServiceWorker.deliverPushMessage`), which
// shows them; a tap is the worker's own `notificationclick` on the notification it shows.
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHost, webSocketLink } from "@earendil-works/chord";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { OttoPrincipal } from "@otto/core/conversation";
import { Push } from "@otto/core/push";
import { decryptPush, type TestSubscriber, testSubscriber } from "@otto/core/testing";
import { type Browser, type BrowserContext, chromium, type Page, type Worker } from "playwright";
import { afterAll, beforeAll, beforeEach, describe, expect, it, onTestFailed } from "vitest";
import { type FakePush, startFakePush } from "./fake-push.ts";
import { config, freePort, sleep, start, wranglerBin } from "./processes.ts";

const IPHONE_SAFARI =
	"Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1";

/**
 * In the page, before its script: `PushManager.subscribe` hands back a subscription on the fake push service, at the
 * next of `endpoints` each time (a new subscription gets a new endpoint, as a real push service gives), and
 * `unsubscribe` forgets it, as a browser does.
 */
function stubPush({ endpoints, keys }: { endpoints: string[]; keys: { p256dh: string; auth: string } }): void {
	type Kept = { endpoint: string; key: string };
	const stored = (): Kept | null => JSON.parse(localStorage.getItem("fake-subscription") ?? "null");
	const subscription = ({ endpoint, key }: Kept) => ({
		endpoint,
		options: { userVisibleOnly: true, applicationServerKey: decode(key) },
		toJSON: () => ({ endpoint, expirationTime: null, keys }),
		unsubscribe: async () => {
			localStorage.removeItem("fake-subscription");
			return true;
		},
	});
	const bytes = (value: BufferSource) =>
		new Uint8Array(ArrayBuffer.isView(value) ? value.buffer : value).slice().buffer;
	const decode = (text: string) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0)).buffer;
	const encode = (buffer: ArrayBuffer) => btoa(String.fromCharCode(...new Uint8Array(buffer)));
	Object.defineProperty(PushManager.prototype, "subscribe", {
		value: async (options: PushSubscriptionOptionsInit) => {
			if (options.userVisibleOnly !== true) throw new DOMException("userVisibleOnly", "NotAllowedError");
			if (Notification.permission !== "granted") throw new DOMException("no permission", "NotAllowedError");
			const held = stored();
			if (held !== null) return subscription(held);
			const used = Number(localStorage.getItem("fake-subscriptions-made") ?? "0");
			const endpoint = endpoints[Math.min(used, endpoints.length - 1)] as string;
			localStorage.setItem("fake-subscriptions-made", String(used + 1));
			const kept = { endpoint, key: encode(bytes(options.applicationServerKey as BufferSource)) };
			localStorage.setItem("fake-subscription", JSON.stringify(kept));
			(window as unknown as { subscribedWith: string }).subscribedWith = kept.key;
			return subscription(kept);
		},
	});
	Object.defineProperty(PushManager.prototype, "getSubscription", {
		value: async () => {
			const kept = stored();
			return kept === null ? null : subscription(kept);
		},
	});
}

/** What `deliver` did, and with what. `report` is made once, on failure, while the browser context is still open. */
type Delivery = {
	context: BrowserContext;
	page: Page;
	worker: Worker;
	/** Every registration CDP told of, in order, and the ID of the one delivered to. */
	registrations: Registration[];
	registrationId?: string;
	sent: boolean;
	/** What the worker told of this delivery, in order, kept here as a worker that stops loses its own state. */
	seen: string[];
	/** Its `showNotification`: `not called`, `pending`, `shown` or `failed: …`. */
	showing: string;
	report?: string;
};
type Registration = { registrationId: string; scopeURL: string; isDeleted: boolean };

describe("the owner turns notifications on from the phone", () => {
	const dirs: string[] = [];
	const children: Array<ReturnType<typeof start>> = [];
	let port: number;
	let pushService: FakePush;
	let browser: Browser;
	const pageLog: string[] = [];
	/** The test's last `deliver`, for its report if the test fails. */
	let delivery: Delivery | undefined;
	let deliveries = 0;
	let phoneKeys: TestSubscriber;

	const appUrl = () => `http://127.0.0.1:${port}/`;
	const eventually = async (check: () => boolean | Promise<boolean>, timeoutMs = 20_000) => {
		const deadline = Date.now() + timeoutMs;
		while (!(await check())) {
			if (Date.now() > deadline) throw new Error("timed out");
			await sleep(100);
		}
	};
	/** A page of the app in a fresh browser context, linked to Otto. */
	const open = async (context: BrowserContext): Promise<Page> => {
		const page = await context.newPage();
		if (context.pages().length === 1) {
			context.on("serviceworker", (worker) => {
				worker.on("console", (message) => pageLog.push(`worker ${message.type()}: ${message.text()}`));
			});
		}
		page.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));
		page.on("pageerror", (error) => pageLog.push(`pageerror: ${error.message}`));
		await page.goto(appUrl());
		await eventually(async () => (await page.evaluate(() => document.body.dataset.reach)) === "up");
		return page;
	};
	const section = (page: Page) =>
		page.evaluate(() => {
			const node = document.getElementById("notifications") as HTMLElement;
			const button = document.getElementById("notifications-on") as HTMLButtonElement;
			return {
				shown: !node.hidden,
				state: node.dataset.state,
				text: document.getElementById("notifications-text")?.textContent ?? "",
				button: !button.hidden && node.checkVisibility() ? (button.textContent ?? "") : null,
			};
		});
	/** The app's service worker in `context`, once it controls `page`. */
	const serviceWorker = async (context: BrowserContext, page: Page): Promise<Worker> => {
		await page.evaluate(async () => {
			await navigator.serviceWorker.ready;
			if (navigator.serviceWorker.controller === null) {
				await new Promise((resolve) => navigator.serviceWorker.addEventListener("controllerchange", resolve));
			}
		});
		const worker = context.serviceWorkers().find((each) => each.url() === `${appUrl()}sw.js`);
		if (worker === undefined) throw new Error(`no service worker: ${context.serviceWorkers().map((w) => w.url())}`);
		return worker;
	};
	/**
	 * Delivers `data` to the page's service worker as a push, as the browser's push service would, and waits until the
	 * worker's `showNotification` for it settles. Only then may a test read the notifications: when `getNotifications`
	 * was polled during the show, some notifications never appeared in any later read, though the show succeeded (59 of
	 * 400 in a bare Chromium script; 0 of 1000 when read only after it settled). Why Chromium does this isn't established.
	 */
	const deliver = async (context: BrowserContext, page: Page, worker: Worker, data: string) => {
		const current: Delivery = {
			context,
			page,
			worker,
			registrations: [],
			sent: false,
			seen: [],
			showing: "not called",
		};
		delivery = current;
		// The worker tells of this delivery on its console, each line starting with `mark`.
		deliveries += 1;
		const mark = `delivery ${deliveries}: `;
		const show = "showNotification ";
		worker.on("console", (message) => {
			if (!message.text().startsWith(mark)) return;
			const told = message.text().slice(mark.length);
			current.seen.push(told);
			if (told.startsWith(show)) current.showing = told.slice(show.length);
		});
		// The worker's next `showNotification` is the real one, with its outcome told, as its next push is.
		await worker.evaluate(
			({ mark, show }) => {
				const scope = self as unknown as ServiceWorkerGlobalScope;
				const { registration } = scope;
				const tell = (what: string) => console.debug(mark + what);
				scope.addEventListener("error", (event) => tell(`error: ${event.message}`));
				scope.addEventListener("unhandledrejection", (event) => tell(`unhandled rejection: ${event.reason}`));
				// Told after the app's own listener ran, so after its `showNotification` began.
				scope.addEventListener("push", (event) => tell(`push fired with ${event.data?.text()}`), { once: true });
				const original = registration.showNotification;
				registration.showNotification = (...args) => {
					registration.showNotification = original;
					tell(`${show}pending`);
					const shown = original.apply(registration, args);
					shown.then(
						() => tell(`${show}shown`),
						(error) => tell(`${show}failed: ${error}`),
					);
					return shown;
				};
			},
			{ mark, show },
		);
		const cdp = await context.newCDPSession(page);
		const { registrations } = current;
		cdp.on("ServiceWorker.workerRegistrationUpdated", (event) => registrations.push(...event.registrations));
		await cdp.send("ServiceWorker.enable");
		await eventually(() => registrations.some((each) => !each.isDeleted && each.scopeURL === appUrl()));
		const registration = registrations.find((each) => !each.isDeleted && each.scopeURL === appUrl());
		current.registrationId = registration?.registrationId ?? "";
		await cdp.send("ServiceWorker.deliverPushMessage", {
			origin: appUrl().slice(0, -1),
			registrationId: current.registrationId,
			data,
		});
		current.sent = true;
		await cdp.detach();
		await eventually(() => {
			if (current.showing.startsWith("failed")) throw new Error(current.showing);
			return current.showing === "shown";
		}).catch((cause) => {
			throw new Error(`the push was sent to the worker, but its showNotification: ${current.showing}`, { cause });
		});
	};
	const notifications = (worker: Worker) =>
		worker.evaluate(async () =>
			(await (self as unknown as ServiceWorkerGlobalScope).registration.getNotifications()).map((each) => ({
				title: each.title,
				body: each.body,
				icon: each.icon,
				tag: each.tag,
				url: (each.data as { url?: string } | null)?.url,
			})),
		);
	/**
	 * Notes what became of the test's last `deliver`, for `onTestFailed` to print: it tells a push that never reached the
	 * worker from a worker that wasn't ready or a notification Chromium dropped. A test that delivers calls it when it
	 * fails, before it closes the context. Each part is bounded, and none asks the worker, which may have stopped. It
	 * reads the notifications only once the show settled, as reading during it can itself lose one (see `deliver`).
	 */
	const reportDelivery = async (): Promise<void> => {
		if (delivery === undefined || delivery.report !== undefined) return;
		const current = delivery;
		const { context, page, registrations, registrationId, sent, seen } = current;
		delivery.report = "unfinished";
		const part = (work: () => Promise<unknown>) =>
			Promise.race([work(), sleep(5_000).then(() => "no answer in 5 s")]).catch((error) => `can't tell: ${error}`);
		const [inPage, now, shown] = await Promise.all([
			part(() =>
				page.evaluate(async () => {
					const registration = await navigator.serviceWorker.getRegistration();
					return {
						url: location.href,
						controlledBy: navigator.serviceWorker.controller?.scriptURL ?? null,
						controllerState: navigator.serviceWorker.controller?.state ?? null,
						installing: registration?.installing?.state ?? null,
						waiting: registration?.waiting?.state ?? null,
						active: registration?.active?.state ?? null,
						permission: Notification.permission,
					};
				}),
			),
			part(async () => {
				const found = { registrations: [] as unknown[], versions: [] as unknown[] };
				const cdp = await context.newCDPSession(page);
				cdp.on("ServiceWorker.workerRegistrationUpdated", (event) => found.registrations.push(...event.registrations));
				cdp.on("ServiceWorker.workerVersionUpdated", (event) => found.versions.push(...event.versions));
				await cdp.send("ServiceWorker.enable");
				await sleep(500);
				await cdp.detach();
				return found;
			}),
			(async () => {
				const settled = () => current.showing === "shown" || current.showing.startsWith("failed");
				await eventually(settled, 5_000).catch(() => {});
				if (!settled()) return `not read: showNotification was still "${current.showing}" after 5 s more`;
				return part(() =>
					page.evaluate(async () => {
						const registration = await navigator.serviceWorker.getRegistration();
						return (await registration?.getNotifications())?.map(({ title, body, tag }) => ({ title, body, tag }));
					}),
				);
			})(),
		]);
		const line = (label: string, value: unknown) => `${label}: ${JSON.stringify(value)}`;
		delivery.report = [
			line("page and its service worker", inPage),
			line("registrations seen by the delivery", registrations),
			line("registration delivered to", registrationId ?? "none found"),
			line("CDP took the push", sent),
			line("the worker told", seen),
			line("showNotification", current.showing),
			line("notifications shown", shown),
			line("registrations and versions now", now),
		].join("\n");
	};
	/** The owner taps the notification tagged `tag`: the worker's `notificationclick` for it. */
	const tap = (worker: Worker, tag: string) =>
		worker.evaluate(async (tag) => {
			const scope = self as unknown as ServiceWorkerGlobalScope;
			const [notification] = await scope.registration.getNotifications({ tag });
			if (notification === undefined) throw new Error(`no notification tagged ${tag}`);
			scope.dispatchEvent(new NotificationEvent("notificationclick", { notification }));
		}, tag);

	/** A phone that turned notifications on with the fake push service's `path` as its endpoint. */
	const turnedOn = async (paths: string[], keys: TestSubscriber) => {
		const context = await browser.newContext({ viewport: { width: 360, height: 640 } });
		await context.addInitScript(stubPush, {
			endpoints: paths.map((path) => pushService.endpoint(path)),
			keys: keys.keys,
		});
		await context.grantPermissions(["notifications"], { origin: appUrl() });
		const page = await open(context);
		await serviceWorker(context, page);
		await eventually(async () => (await section(page)).button !== null);
		await page.getByRole("button", { name: "Turn on notifications" }).click();
		await eventually(async () => (await section(page)).state === "on");
		return { context, page };
	};

	beforeAll(async () => {
		port = await freePort();
		const state = mkdtempSync(join(tmpdir(), "otto-e2e-state-"));
		dirs.push(state);
		pushService = await startFakePush();
		phoneKeys = await testSubscriber();
		const host = start({
			name: "wrangler dev",
			args: [
				wranglerBin,
				"dev",
				"-c",
				config,
				"--ip",
				"127.0.0.1",
				"--port",
				String(port),
				"--inspector-port",
				String(await freePort()),
				"--persist-to",
				state,
				"--show-interactive-dev-session=false",
				// Test only: Otto takes the fake push service's loopback `http:` endpoint.
				"--var",
				"OTTO_PUSH_ALLOW_LOOPBACK_HTTP:true",
			],
			env: {},
		});
		children.push(host);
		await host.until("Ready on");
		// Full Chromium (new headless): the headless shell denies notifications whatever is granted.
		browser = await chromium.launch({ channel: "chromium" });
	});
	beforeEach(() => {
		delivery = undefined;
		onTestFailed(async () => {
			// Not noted yet when the test timed out: its context is still open.
			await reportDelivery();
			if (delivery !== undefined) {
				process.stderr.write(`\n----- last delivery -----\n${delivery.report}\n----- end of last delivery -----\n`);
			}
			for (const child of children) {
				process.stderr.write(`\n----- ${child.name} -----\n${child.output()}\n----- end of ${child.name} -----\n`);
			}
			process.stderr.write(`\n----- page console -----\n${pageLog.join("\n")}\n----- end of page console -----\n`);
		});
	});
	afterAll(async () => {
		await browser?.close();
		for (const child of children) child.kill();
		await pushService?.stop();
		for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
	});

	it("serves the service worker at /sw.js, with the app's CSP", async () => {
		const response = await fetch(`${appUrl()}sw.js`);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("javascript");
		expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
		expect(await response.text()).toContain("notificationclick");
	});

	it("offers to turn notifications on where permission isn't decided", async () => {
		const context = await browser.newContext({ viewport: { width: 360, height: 640 } });
		try {
			const page = await open(context);
			expect(await page.evaluate(() => Notification.permission)).toBe("default");
			await eventually(async () => (await section(page)).button !== null);
			expect(await section(page)).toMatchObject({ shown: true, state: "off", button: "Turn on notifications" });
			// The service worker registered, with the whole app as its scope.
			expect(await page.evaluate(async () => (await navigator.serviceWorker.ready).scope)).toBe(appUrl());
		} finally {
			await context.close();
		}
	});

	it("turns them on with a tap: Otto keeps the subscription, its confirmation arrives and shows, and the app says so", async () => {
		const context = await browser.newContext({ viewport: { width: 360, height: 640 } });
		try {
			await context.addInitScript(stubPush, { endpoints: [pushService.endpoint("phone")], keys: phoneKeys.keys });
			const page = await open(context);
			const worker = await serviceWorker(context, page);
			await eventually(async () => (await section(page)).button !== null);
			// The owner allows notifications when the browser asks.
			await context.grantPermissions(["notifications"], { origin: appUrl() });
			await page.getByRole("button", { name: "Turn on notifications" }).click();
			await eventually(async () => (await section(page)).state === "on");
			expect(await section(page)).toEqual({
				shown: true,
				state: "on",
				text: "Notifications are on.",
				button: null,
			});
			// Subscribed with Otto's VAPID key, the one Otto signs with.
			expect(await page.evaluate(() => (window as unknown as { subscribedWith: string }).subscribedWith)).toBeTruthy();
			// Otto kept it, and sent its confirmation there.
			await eventually(() => pushService.requests.some((request) => request.path === "/phone"));
			const [sent] = pushService.requests.filter((request) => request.path === "/phone");
			if (sent === undefined) throw new Error("no push");
			const payload = new TextDecoder().decode(await decryptPush(sent.body, phoneKeys));
			expect(JSON.parse(payload)).toMatchObject({ title: "Otto", tag: "otto-test", url: "/" });
			// It arrives at the phone's service worker, which shows it with Otto's title, body and icon.
			await deliver(context, page, worker, payload);
			await eventually(async () => (await notifications(worker)).length === 1);
			expect(await notifications(worker)).toEqual([
				{
					title: "Otto",
					body: expect.stringContaining("Notifications are on"),
					icon: expect.stringMatching(/^data:image\/png;base64,/),
					tag: "otto-test",
					url: appUrl(),
				},
			]);
			// Opened again later, the app still says they are on.
			const again = await open(context);
			await eventually(async () => (await section(again)).state === "on");
			expect((await section(again)).button).toBeNull();
		} catch (error) {
			await reportDelivery();
			throw error;
		} finally {
			await context.close();
		}
	});

	it("shows a push's text as text, and a tap brings the open Otto window to the push's URL, or to the start page for another origin's", async () => {
		const context = await browser.newContext({ viewport: { width: 360, height: 640 } });
		try {
			await context.grantPermissions(["notifications"], { origin: appUrl() });
			const page = await open(context);
			const worker = await serviceWorker(context, page);
			const markup = '<img src=x onerror="alert(1)"> <b>decide</b>';
			await deliver(
				context,
				page,
				worker,
				JSON.stringify({ title: "<i>Otto</i>", body: markup, url: "/?at=1", tag: "here" }),
			);
			await deliver(
				context,
				page,
				worker,
				JSON.stringify({ title: "Otto", body: "elsewhere", url: "https://evil.test/x", tag: "away" }),
			);
			await eventually(async () => (await notifications(worker)).length === 2);
			const shown = await notifications(worker);
			expect(shown).toContainEqual({
				title: "<i>Otto</i>",
				body: markup,
				icon: expect.stringMatching(/^data:image\/png;base64,/),
				tag: "here",
				url: `${appUrl()}?at=1`,
			});
			expect(shown).toContainEqual(expect.objectContaining({ tag: "away", url: appUrl() }));

			await tap(worker, "here");
			await eventually(() => page.url() === `${appUrl()}?at=1`);
			await eventually(async () => (await notifications(worker)).every((each) => each.tag !== "here"));
			await page.waitForLoadState();
			await tap(worker, "away");
			await eventually(() => page.url() === appUrl());
			expect(context.pages().map((each) => each.url())).toEqual([appUrl()]);
		} catch (error) {
			await reportDelivery();
			throw error;
		} finally {
			await context.close();
		}
	});

	it("pushes a new Needs you once, and its tap opens the app at that Needs you's line, marked; once answered, it says so", async () => {
		const keys = await testSubscriber();
		const { context, page } = await turnedOn(["needs-you-phone"], keys);
		try {
			const worker = await serviceWorker(context, page);
			const pushes = () => pushService.requests.filter((request) => request.path === "/needs-you-phone");
			const payloads = async () =>
				Promise.all(
					pushes().map(
						async (request) =>
							JSON.parse(new TextDecoder().decode(await decryptPush(request.body, keys))) as {
								title: string;
								body: string;
								url: string;
								tag: string;
							},
					),
				);
			const confirmations = pushes().length;
			// Otto raises a Needs you (the scripted model calls `ask_owner` for "unsure …").
			await page.getByLabel("Say to Otto").fill("unsure PR 9");
			await page.getByRole("button", { name: "Send", exact: true }).click();
			await eventually(() => pushes().length > confirmations);
			const [pushed] = (await payloads()).filter((payload) => payload.tag.startsWith("needs-you:"));
			if (pushed === undefined) throw new Error("no Needs you push");
			const id = pushed.tag.slice("needs-you:".length);
			expect(id).toMatch(/^[0-9a-f]{8}$/);
			expect(pushed).toEqual({
				title: "Otto needs you",
				body: "What to do about PR 9?",
				url: `/?needs-you=${id}`,
				tag: `needs-you:${id}`,
			});
			expect(pushes().at(-1)?.headers.urgency).toBe("high");
			// Exactly one, however long the run goes on.
			await sleep(1_000);
			expect((await payloads()).filter((payload) => payload.tag === pushed.tag)).toHaveLength(1);

			// The owner scrolls away, then the notification arrives and they tap it.
			await page.evaluate(() => document.querySelector("main")?.scrollTo({ top: 0 }));
			await deliver(context, page, worker, JSON.stringify(pushed));
			await eventually(async () => (await notifications(worker)).some((each) => each.tag === pushed.tag));
			expect((await notifications(worker)).find((each) => each.tag === pushed.tag)).toMatchObject({
				title: "Otto needs you",
				body: "What to do about PR 9?",
				url: `${appUrl()}?needs-you=${id}`,
			});
			await tap(worker, pushed.tag);
			const marked = page.locator("#log .line.marked");
			await eventually(async () => (await marked.count()) === 1);
			expect(await marked.locator(".text").textContent()).toContain(`[Needs you ${id}: "What to do about PR 9?"]`);
			expect(await marked.getAttribute("aria-current")).toBe("true");
			// In view, controls and all, within the Conversation's scrolled area.
			await eventually(() =>
				page.evaluate(() => {
					const line = document.querySelector("#log .line.marked")?.getBoundingClientRect();
					const main = document.querySelector("main")?.getBoundingClientRect();
					return line !== undefined && main !== undefined && line.top >= main.top && line.bottom <= main.bottom;
				}),
			);
			// With room to spare: a wider system font wraps the lines above the Conversation, which leaves it less height.
			const spare = await page.evaluate(() => {
				const line = document.querySelector("#log .line.marked") as HTMLElement;
				return (document.querySelector("main") as HTMLElement).clientHeight - line.offsetHeight;
			});
			expect(spare).toBeGreaterThanOrEqual(32);
			// Its controls have the keyboard's focus.
			const controls = marked.locator(".controls");
			await eventually(() => controls.evaluate((node) => node === document.activeElement));
			expect(await controls.getByRole("button", { name: "Merge PR 9: What to do about PR 9?" }).count()).toBe(1);
			// Used, the ID leaves the URL; nothing says it can't be shown.
			await eventually(() => page.url() === appUrl());
			expect(await page.locator("#opened").isHidden()).toBe(true);

			// Answered, then opened from the notification again: the app says so, and shows the Conversation.
			await page.getByLabel("Say to Otto").fill(`/answer ${id} 1`);
			await page.getByRole("button", { name: "Send", exact: true }).click();
			await eventually(
				async () => (await page.locator("#log").textContent())?.includes(`Answered Needs you ${id}`) ?? false,
			);
			await page.goto(`${appUrl()}?needs-you=${id}`);
			await eventually(async () => (await page.locator("#opened").isVisible()) === true);
			expect(await page.locator("#opened").textContent()).toBe(
				`Needs you ${id} was already answered. Here is the Conversation.`,
			);
			expect(await page.locator("#log .line.marked").count()).toBe(0);
			expect(await page.locator("#log").textContent()).toContain(`[Needs you ${id}:`);
			await eventually(() => page.url() === appUrl());
		} catch (error) {
			await reportDelivery();
			throw error;
		} finally {
			await context.close();
		}
	});

	it("shows the name the owner gives Otto, without a reload: the header, its lines, its answering note, its pushes", async () => {
		const keys = await testSubscriber();
		const { context, page } = await turnedOn(["named-phone"], keys);
		const say = async (text: string) => {
			await page.getByLabel("Say to Otto").fill(text);
			await page.getByRole("button", { name: "Send", exact: true }).click();
		};
		const labels = () => page.locator("#log .line.otto > .who").allTextContents();
		const renamed = async (name: string) => {
			await say(`/character name ${name}`);
			await eventually(async () => (await page.locator("h1").textContent()) === name);
			// Every line of Otto's, the ones already drawn included.
			await eventually(async () => {
				const seen = await labels();
				return seen.length > 0 && seen.every((label) => label === name);
			});
		};
		try {
			expect(await page.locator("h1").textContent()).toBe("Otto");
			await say("before the rename");
			// Its own reply, finished: an earlier test's lines are Otto's too, and its note still says Otto until then.
			await eventually(
				async () =>
					((await page.locator("#log").textContent()) ?? "").includes('heard "before the rename"') &&
					(await page.locator("#answer").isHidden()),
			);
			expect(new Set(await labels())).toEqual(new Set(["Otto"]));
			await page.evaluate(() => {
				(window as unknown as { loaded: boolean }).loaded = true;
				// The note shows only until the answer's first words: keep every one shown.
				const answer = document.getElementById("answer") as HTMLElement;
				const notes: string[] = [];
				const clipped: string[] = [];
				Object.assign(window, { notes, clipped });
				new MutationObserver(() => {
					const note = answer.querySelector(".note");
					if (!note?.textContent) return;
					notes.push(note.textContent);
					if (note.scrollWidth > note.clientWidth) clipped.push(note.textContent);
				}).observe(answer, { childList: true, subtree: true });
			});
			await renamed("<b>Ada</b>");
			await renamed("Ada");
			await say("unsure PR 21");
			await eventually(async () =>
				((await page.locator("#log").textContent()) ?? "").includes('"What to do about PR 21?"]'),
			);
			expect(new Set(await labels())).toEqual(new Set(["Ada"]));
			const notes = await page.evaluate(() => (window as unknown as { notes: string[] }).notes);
			expect(notes).toContain("Ada is answering…");
			expect(notes).not.toContain("Otto is answering…");
			expect(await page.evaluate(() => (window as unknown as { loaded?: boolean }).loaded)).toBe(true);
			const titles = async () =>
				Promise.all(
					pushService.requests
						.filter((request) => request.path === "/named-phone")
						.map(
							async (request) =>
								(JSON.parse(new TextDecoder().decode(await decryptPush(request.body, keys))) as { title: string })
									.title,
						),
				);
			await eventually(async () => (await titles()).includes("Ada needs you"));

			// The longest name, unspaced and wider than this 360 px page: it wraps, in the labels and in the note. The header cuts it on
			// its one line.
			const long = "W".repeat(32);
			await renamed(long);
			await say("with a long name");
			await eventually(async () =>
				((await page.locator("#log").textContent()) ?? "").includes('heard "with a long name"'),
			);
			const seen = await page.evaluate(() => ({
				notes: (window as unknown as { notes: string[] }).notes,
				clipped: (window as unknown as { clipped: string[] }).clipped,
				header: [...document.querySelectorAll("header, h1")].map((node) => ({
					text: node.querySelector("h1")?.textContent ?? node.textContent,
					inside: node.getBoundingClientRect().right <= innerWidth,
				})),
				labels: [...document.querySelectorAll("#log .line.otto > .who")].map((node) => ({
					text: node.textContent,
					over: node.scrollWidth - node.clientWidth,
				})),
			}));
			expect(seen.notes).toContain(`${long} is answering…`);
			expect(seen.clipped).toEqual([]);
			expect(seen.header).toEqual([
				{ text: long, inside: true },
				{ text: long, inside: true },
			]);
			expect(seen.labels.length).toBeGreaterThan(0);
			for (const label of seen.labels) expect(label).toEqual({ text: long, over: 0 });
		} finally {
			// The other tests share this Otto.
			await renamed("Otto").catch(() => {});
			await context.close();
		}
	});

	it("opens a Needs you taller than the screen, and older than the newest lines, at its decision and controls", async () => {
		// A short screen: the test worker's model writes at 10 tokens a second, so the Needs you stays short too.
		const context = await browser.newContext({ viewport: { width: 320, height: 400 } });
		try {
			const page = await open(context);
			// A long topic: the decision, both options and the reasoning each hold it, so the line is taller than the view.
			const topic = "PR 12, the one that moves the storage of every ticket";
			await page.getByLabel("Say to Otto").fill(`unsure ${topic}`);
			await page.getByRole("button", { name: "Send", exact: true }).click();
			let id = "";
			await eventually(async () => {
				id =
					/\[Needs you ([0-9a-f]{8}): "What to do about PR 12,/.exec(
						(await page.locator("#log").textContent()) ?? "",
					)?.[1] ?? "";
				return id !== "";
			}, 40_000);
			// Lines after it, so the newest lines fill the view.
			for (const line of ["one", "two", "three", "four"]) {
				await page.getByLabel("Say to Otto").fill(line);
				await page.getByRole("button", { name: "Send", exact: true }).click();
				await eventually(async () => (await page.locator("#log").textContent())?.includes(`heard "${line}"`) ?? false);
			}
			/** Where the Needs you's line is, against the Conversation's view: its top (the decision) shown or not. */
			const where = () =>
				page.evaluate((id) => {
					const main = document.querySelector("main")?.getBoundingClientRect();
					const line = [...document.querySelectorAll("#log .line.otto")].find((each) =>
						each.textContent?.includes(`[Needs you ${id}:`),
					);
					const box = line?.getBoundingClientRect();
					// The controls start with the decision too: a line taller than the view is opened at them.
					const decision = line?.querySelector(".controls .decision")?.getBoundingClientRect();
					const button = line?.querySelector(".controls button")?.getBoundingClientRect();
					if (main === undefined || box === undefined || decision === undefined || button === undefined)
						return undefined;
					return {
						taller: box.height > main.height,
						decisionShown: decision.top >= main.top - 1 && decision.bottom <= main.bottom,
						controlsShown: button.top >= main.top && button.bottom <= main.bottom,
						focused: line?.querySelector(".controls") === document.activeElement,
						marked: line?.classList.contains("marked") ?? false,
					};
				}, id);
			// Opened at the start page, the app shows the newest lines: the decision is out of view.
			const plain = await context.newPage();
			await plain.goto(appUrl());
			await eventually(async () => (await plain.locator("#log").textContent())?.includes('heard "four"') ?? false);
			await sleep(300);
			const before = await plain.evaluate((id) => {
				const main = document.querySelector("main")?.getBoundingClientRect();
				const line = [...document.querySelectorAll("#log .line.otto")].find((each) =>
					each.textContent?.includes(`[Needs you ${id}:`),
				);
				const box = line?.getBoundingClientRect();
				return main !== undefined && box !== undefined && box.top >= main.top - 1 && box.top + 40 <= main.bottom;
			}, id);
			expect(before).toBe(false);
			await plain.close();
			// Opened at it, as its notification's tap does: the line is marked and its top, the decision, is in view.
			await page.goto(`${appUrl()}?needs-you=${id}`);
			await eventually(async () => (await where())?.marked === true);
			// It stays there while the rest of the Conversation settles.
			await sleep(500);
			expect(await where()).toEqual({
				taller: true,
				decisionShown: true,
				controlsShown: true,
				focused: true,
				marked: true,
			});
		} finally {
			await context.close();
		}
	});

	it("shows a push with its own icon even with no network (as after the owner's login ended), within the worker's CSP", async () => {
		const context = await browser.newContext({ viewport: { width: 360, height: 640 } });
		try {
			await context.grantPermissions(["notifications"], { origin: appUrl() });
			const page = await open(context);
			const worker = await serviceWorker(context, page);
			await worker.evaluate(() => {
				const scope = self as unknown as { violations: string[] } & ServiceWorkerGlobalScope;
				scope.violations = [];
				scope.addEventListener("securitypolicyviolation", (event) =>
					scope.violations.push(`${event.violatedDirective} ${event.blockedURI}`),
				);
			});
			// Nothing reaches Otto's origin now: no `/icon-192.png`, as when Access would answer with its login page.
			await context.setOffline(true);
			await deliver(
				context,
				page,
				worker,
				JSON.stringify({ title: "Otto", body: "offline", url: "/", tag: "offline" }),
			);
			await eventually(async () => (await notifications(worker)).some((each) => each.tag === "offline"));
			const [shown] = (await notifications(worker)).filter((each) => each.tag === "offline");
			// The icon is a PNG the worker carries.
			const png = Buffer.from((shown?.icon ?? "").replace(/^data:image\/png;base64,/, ""), "base64");
			expect([...png.subarray(1, 4)]).toEqual([0x50, 0x4e, 0x47]);
			expect(png.readUInt32BE(16)).toBeGreaterThanOrEqual(64);
			expect(await worker.evaluate(() => (self as unknown as { violations: string[] }).violations)).toEqual([]);
		} catch (error) {
			await reportDelivery();
			throw error;
		} finally {
			await context.close();
		}
	});

	it("says notifications are on only on a phone whose own subscription Otto keeps: a dropped one offers the button again, live, and a tap subscribes anew", async () => {
		const keysA = await testSubscriber();
		const keysB = await testSubscriber();
		// A's first subscription expires; a new one gets a new endpoint.
		const a = await turnedOn(["phone-a", "phone-a-renewed"], keysA);
		const b = await turnedOn(["phone-b"], keysB);
		try {
			const sentTo = (path: string) => pushService.requests.filter((request) => request.path === `/${path}`).length;
			// Phone A's push service says its subscription is gone, for good: Otto drops it on the next push, and keeps B's.
			pushService.set("phone-a", { status: 410 });
			const before = { a: sentTo("phone-a"), b: sentTo("phone-b") };
			const client = createHost<OttoPrincipal>({ onError: () => {} });
			await client.load([], BACKGROUND_CONTEXT);
			client.connect(
				webSocketLink(new WebSocket(`ws://127.0.0.1:${port}/chord`) as never),
				{ principal: { kind: "otto" } },
				BACKGROUND_CONTEXT,
			);
			const push = await client.get(Push, {}, BACKGROUND_CONTEXT);
			try {
				// A confirmation push to every subscription, asked over Chord as the phone does.
				await push.test(BACKGROUND_CONTEXT);
				await eventually(() => sentTo("phone-b") > before.b && sentTo("phone-a") > before.a);
				await eventually(
					async () => !(await push.keeps({ endpoint: pushService.endpoint("phone-a") }, BACKGROUND_CONTEXT)),
				);
				expect(push.subscribed.value).toBe(true);
			} finally {
				push.release();
				await client.close(BACKGROUND_CONTEXT);
			}
			// A, still open, offers to turn them on again without a reload; B, still open, still says they are on.
			await eventually(async () => (await section(a.page)).state === "off");
			expect(await section(a.page)).toMatchObject({ shown: true, button: "Turn on notifications", text: "" });
			expect(await section(b.page)).toMatchObject({ state: "on", button: null });
			// A taps it: the expired subscription is replaced by a new one, which Otto keeps and confirms. The old endpoint
			// still answers 410 and gets nothing more.
			const old = sentTo("phone-a");
			await a.page.getByRole("button", { name: "Turn on notifications" }).click();
			await eventually(async () => (await section(a.page)).state === "on");
			await eventually(() => sentTo("phone-a-renewed") > 0);
			const [confirmation] = pushService.requests.filter((request) => request.path === "/phone-a-renewed");
			if (confirmation === undefined) throw new Error("no confirmation");
			expect(JSON.parse(new TextDecoder().decode(await decryptPush(confirmation.body, keysA)))).toMatchObject({
				tag: "otto-test",
			});
			await sleep(500);
			expect(sentTo("phone-a")).toBe(old);
			expect(await section(a.page)).toMatchObject({ state: "on", button: null });
			expect(await section(b.page)).toMatchObject({ state: "on", button: null });
		} finally {
			await a.context.close();
			await b.context.close();
		}
	});

	it("offers the button again when Otto drops this phone's subscription while it is being turned on", async () => {
		const keysA = await testSubscriber();
		const b = await turnedOn(["mid-b"], await testSubscriber());
		const context = await browser.newContext({ viewport: { width: 360, height: 640 } });
		try {
			await context.addInitScript(stubPush, { endpoints: [pushService.endpoint("mid-a")], keys: keysA.keys });
			await context.grantPermissions(["notifications"], { origin: appUrl() });
			// The page's Chord socket, through a proxy: once the page gives Otto its subscription, Otto's replies are held
			// back, so Otto's drop happens while the page is still turning notifications on.
			let holding = false;
			const held: Array<() => void> = [];
			await context.routeWebSocket(/\/chord$/, (ws) => {
				const server = ws.connectToServer();
				ws.onMessage((message) => {
					if (!holding && String(message).includes('"keys":')) holding = true;
					server.send(message);
				});
				server.onMessage((message) => (holding ? held.push(() => ws.send(message)) : ws.send(message)));
			});
			const page = await open(context);
			await eventually(async () => (await section(page)).button !== null);
			// A's push service says its subscription is gone.
			pushService.set("mid-a", { status: 410 });
			await page.getByRole("button", { name: "Turn on notifications" }).click();
			await eventually(() => holding);
			// Otto keeps A's subscription, then drops it on a push (from elsewhere) that its push service answers 410.
			const client = createHost<OttoPrincipal>({ onError: () => {} });
			await client.load([], BACKGROUND_CONTEXT);
			client.connect(
				webSocketLink(new WebSocket(`ws://127.0.0.1:${port}/chord`) as never),
				{ principal: { kind: "otto" } },
				BACKGROUND_CONTEXT,
			);
			const push = await client.get(Push, {}, BACKGROUND_CONTEXT);
			try {
				const endpoint = pushService.endpoint("mid-a");
				await eventually(async () => await push.keeps({ endpoint }, BACKGROUND_CONTEXT));
				await push.test(BACKGROUND_CONTEXT);
				await eventually(async () => !(await push.keeps({ endpoint }, BACKGROUND_CONTEXT)));
				expect(push.subscribed.value).toBe(true);
			} finally {
				push.release();
				await client.close(BACKGROUND_CONTEXT);
			}
			expect((await section(page)).state).toBe("off");
			// Otto's replies reach the page now: the subscribe's, and the drop, while it is still turning on.
			holding = false;
			for (const send of held.splice(0)) send();
			// Turning on ends with the button back, without a reload; B is still on.
			await eventually(async () => {
				const shown = await section(page);
				return shown.state === "off" && shown.button === "Turn on notifications";
			});
			await sleep(500);
			expect(await section(page)).toMatchObject({ state: "off", button: "Turn on notifications" });
			expect(await section(b.page)).toMatchObject({ state: "on", button: null });
		} finally {
			await context.close();
			await b.context.close();
		}
	});

	it("keeps the Conversation working when the service worker doesn't load, and says notifications can't be turned on", async () => {
		const context = await browser.newContext({ viewport: { width: 360, height: 640 } });
		try {
			await context.route("**/sw.js", (route) => route.fulfill({ status: 500, body: "broken" }));
			const page = await context.newPage();
			page.on("console", (message) => pageLog.push(`${message.type()}: ${message.text()}`));
			await page.goto(appUrl());
			await eventually(async () => (await page.evaluate(() => document.body.dataset.reach)) === "up");
			await eventually(async () => (await section(page)).state === "failed");
			expect(await section(page)).toMatchObject({ shown: true, button: null });
			expect((await section(page)).text).toContain("can't be turned on here");
			// The page still answers at once, and a line said there is answered.
			const started = Date.now();
			await page.evaluate(() => 1);
			expect(Date.now() - started).toBeLessThan(1_000);
			await page.getByLabel("Say to Otto").fill("still here");
			await page.getByRole("button", { name: "Send", exact: true }).click();
			await eventually(async () => (await page.locator("#log").textContent())?.includes('heard "still here"') ?? false);
		} finally {
			await context.close();
		}
	});

	it("says notifications are blocked, and how to allow them, when permission is denied", async () => {
		// The owner blocked notifications in the browser's settings: a profile that blocks them (CDP's permission override
		// has no "denied" in headless Chromium).
		const profile = mkdtempSync(join(tmpdir(), "otto-e2e-browser-"));
		dirs.push(profile);
		mkdirSync(join(profile, "Default"));
		writeFileSync(
			join(profile, "Default", "Preferences"),
			JSON.stringify({ profile: { default_content_setting_values: { notifications: 2 } } }),
		);
		const context = await chromium.launchPersistentContext(profile, {
			channel: "chromium",
			viewport: { width: 360, height: 640 },
		});
		try {
			const page = await open(context);
			expect(await page.evaluate(() => Notification.permission)).toBe("denied");
			await eventually(async () => (await section(page)).state === "denied");
			const shown = await section(page);
			expect(shown).toMatchObject({ shown: true, button: null });
			expect(shown.text).toMatch(/^Notifications are blocked\..*settings/);
		} finally {
			await context.close();
		}
	});

	it("tells an iPhone in Safari, with no PushManager, to add Otto to the Home Screen", async () => {
		const context = await browser.newContext({
			viewport: { width: 390, height: 844 },
			userAgent: IPHONE_SAFARI,
			hasTouch: true,
			isMobile: true,
		});
		try {
			// iOS Safari's tab: no Web Push.
			await context.addInitScript(() => {
				delete (window as { PushManager?: unknown }).PushManager;
			});
			const page = await open(context);
			await eventually(async () => (await section(page)).state === "install");
			const shown = await section(page);
			expect(shown).toMatchObject({ shown: true, button: null });
			expect(shown.text).toContain("add Otto to your Home Screen");
			// Nothing is wider than the phone.
			expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
		} finally {
			await context.close();
		}
	});
});
