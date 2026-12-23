import { describe, expect, it } from "vitest";
import { decryptPush, testSubscriber, verifyVapid } from "../src/testing.ts";
import {
	encryptPayload,
	fromBase64Url,
	generateVapidKeys,
	importSender,
	toBase64Url,
	VAPID_TTL_SECONDS,
	vapidAuthorization,
} from "../src/webpush.ts";

/** RFC 8291 §5 and Appendix A. */
const RFC = {
	plaintext: "When I grow up, I want to be a watermelon",
	auth: "BTBZMqHH6r4Tts7J_aSIgg",
	uaPublic: "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
	asPublic: "BP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A8",
	asPrivate: "yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw",
	salt: "DGv6ra1nlYgDCS1FRnbzlw",
	body:
		"DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27ml" +
		"mlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPT" +
		"pK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
};

describe("Web Push encryption (RFC 8291)", () => {
	it("encrypts the RFC's example to its exact body, given its salt and server key", async () => {
		const body = await encryptPayload(
			new TextEncoder().encode(RFC.plaintext),
			{ p256dh: RFC.uaPublic, auth: RFC.auth },
			{ salt: fromBase64Url(RFC.salt), sender: await importSender(fromBase64Url(RFC.asPublic), RFC.asPrivate) },
		);
		expect(toBase64Url(body)).toBe(RFC.body);
	});

	it("round-trips a payload for keys the test made, with a fresh salt and sender key each time", async () => {
		const subscriber = await testSubscriber();
		const payload = new TextEncoder().encode(JSON.stringify({ title: "Otto", body: "Ünïcode ✓" }));
		const one = await encryptPayload(payload, subscriber.keys);
		const two = await encryptPayload(payload, subscriber.keys);
		expect(toBase64Url(one)).not.toBe(toBase64Url(two));
		expect(new TextDecoder().decode(await decryptPush(one, subscriber))).toBe(new TextDecoder().decode(payload));
		expect(new TextDecoder().decode(await decryptPush(two, subscriber))).toBe(new TextDecoder().decode(payload));
		// Another subscriber's keys don't open it.
		await expect(decryptPush(one, await testSubscriber())).rejects.toThrow();
	});

	it("refuses a payload too large for one record", async () => {
		const subscriber = await testSubscriber();
		await expect(encryptPayload(new Uint8Array(4_000), subscriber.keys)).rejects.toThrow(/too large/);
	});
});

describe("VAPID (RFC 8292)", () => {
	it("signs an ES256 JWT for the endpoint's origin, within 24 hours, that verifies with the public key", async () => {
		const keys = await generateVapidKeys();
		expect(fromBase64Url(keys.publicKey)).toHaveLength(65);
		const now = Date.UTC(2026, 11, 22, 12);
		const header = await vapidAuthorization(
			keys,
			"https://web.push.apple.com/QGuQyavXutnMpd2t?x=1",
			"mailto:owner@example.com",
			now,
		);
		const claims = await verifyVapid(header, keys.publicKey);
		expect(claims).toEqual({
			aud: "https://web.push.apple.com",
			exp: now / 1000 + VAPID_TTL_SECONDS,
			sub: "mailto:owner@example.com",
		});
		expect(claims.exp - now / 1000).toBeLessThanOrEqual(24 * 60 * 60);
		// Another key doesn't verify it.
		const other = (await generateVapidKeys()).publicKey;
		await expect(verifyVapid(header.replace(keys.publicKey, other), other)).rejects.toThrow(/signature/);
	});
});
