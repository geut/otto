// Web Push on WebCrypto only (`crypto.subtle`, global in Node and workerd): the VAPID key pair and its JWT (RFC 8292,
// ES256), and `aes128gcm` payload encryption for a subscription (RFC 8291, on RFC 8188). No host import, no dependency.

/** Bytes whose buffer is a plain `ArrayBuffer`, as WebCrypto takes them. */
export type Bytes = Uint8Array<ArrayBuffer>;

const encoder = new TextEncoder();

/** A WebCrypto key, named without the DOM's types (core typechecks under Node's and workerd's). */
type Key = Awaited<ReturnType<typeof crypto.subtle.importKey>>;
type KeyPair = { readonly privateKey: Key; readonly publicKey: Key };
type Jwk = { kty: string; crv: string; x: string; y: string; d?: string };

/** A key's raw form, as bytes. (Typed for both Node's and Workers' `exportKey`, which differ.) */
export const exportRaw = async (key: Key): Promise<Bytes> =>
	new Uint8Array((await crypto.subtle.exportKey("raw", key)) as ArrayBuffer);

const exportJwk = async (key: Key): Promise<Partial<Jwk>> =>
	(await crypto.subtle.exportKey("jwk", key)) as Partial<Jwk>;

/** `bytes` as unpadded base64url. */
export function toBase64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
}

/** Base64url (or base64), padded or not, as bytes. Throws for anything else. */
export function fromBase64Url(text: string): Bytes {
	if (!/^[A-Za-z0-9_+/-]*={0,2}$/.test(text)) throw new Error("not base64url");
	const base64 = text.replaceAll("-", "+").replaceAll("_", "/").replace(/=+$/, "");
	const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
	return bytes;
}

export function concat(...parts: Uint8Array[]): Bytes {
	const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
	let at = 0;
	for (const part of parts) {
		out.set(part, at);
		at += part.length;
	}
	return out;
}

/** A VAPID key pair as Otto keeps it: the private key as a JWK's coordinates, the public key as base64url raw point. */
export type VapidKeys = {
	/** The uncompressed P-256 point (65 bytes, 0x04 first), base64url: the `applicationServerKey` a browser takes. */
	readonly publicKey: string;
	/** The private scalar, base64url (the JWK's `d`). */
	readonly d: string;
};

/** A new VAPID key pair (ECDSA P-256). */
export async function generateVapidKeys(): Promise<VapidKeys> {
	const pair = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
		"sign",
		"verify",
	])) as KeyPair;
	const jwk = await exportJwk(pair.privateKey);
	const raw = await exportRaw(pair.publicKey);
	if (jwk.d === undefined) throw new Error("the VAPID key has no private part");
	return { publicKey: toBase64Url(raw), d: jwk.d };
}

/** The JWK of a P-256 key from its raw public point (and private scalar, when given). */
function jwkOf(publicRaw: Uint8Array, d?: string): Jwk {
	if (publicRaw.length !== 65 || publicRaw[0] !== 4) throw new Error("not an uncompressed P-256 point");
	return {
		kty: "EC",
		crv: "P-256",
		x: toBase64Url(publicRaw.subarray(1, 33)),
		y: toBase64Url(publicRaw.subarray(33, 65)),
		...(d === undefined ? {} : { d }),
	};
}

/** How long a VAPID JWT is good for: Apple takes at most 24 hours. */
export const VAPID_TTL_SECONDS = 12 * 60 * 60;

/**
 * The `Authorization` header for a push to `endpoint` (RFC 8292): `vapid t=<JWT>, k=<public key>`, the JWT signed
 * ES256 with `aud` the endpoint's origin, `exp` 12 hours from `now`, and `sub` the contact (`mailto:` or `https:`) when
 * known.
 */
export async function vapidAuthorization(
	keys: VapidKeys,
	endpoint: string,
	subject: string | undefined,
	now: number,
): Promise<string> {
	const header = toBase64Url(encoder.encode(JSON.stringify({ typ: "JWT", alg: "ES256" })));
	const claims = {
		aud: new URL(endpoint).origin,
		exp: Math.floor(now / 1000) + VAPID_TTL_SECONDS,
		...(subject === undefined ? {} : { sub: subject }),
	};
	const body = toBase64Url(encoder.encode(JSON.stringify(claims)));
	const key = await crypto.subtle.importKey(
		"jwk",
		jwkOf(fromBase64Url(keys.publicKey), keys.d),
		{ name: "ECDSA", namedCurve: "P-256" },
		false,
		["sign"],
	);
	// WebCrypto's ECDSA signature is r || s, which is JWS's ES256 form as is.
	const signature = new Uint8Array(
		await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, encoder.encode(`${header}.${body}`)),
	);
	return `vapid t=${header}.${body}.${toBase64Url(signature)}, k=${keys.publicKey}`;
}

/** HKDF-SHA-256 (extract and expand) of `ikm` with `salt` and `info`, `bytes` long. */
export async function hkdf(salt: Bytes, ikm: Bytes, info: Bytes, bytes: number): Promise<Bytes> {
	const key = await crypto.subtle.importKey("raw", ikm, "HKDF", false, ["deriveBits"]);
	return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt, info }, key, bytes * 8));
}

/** The ECDH shared secret of a private key and a raw public point. */
export async function ecdh(privateKey: Key, publicRaw: Bytes): Promise<Bytes> {
	const publicKey = await crypto.subtle.importKey("raw", publicRaw, { name: "ECDH", namedCurve: "P-256" }, false, []);
	// Workers' types name the peer key `$public`; the runtime, as WebCrypto, takes `public`.
	const algorithm = { name: "ECDH", public: publicKey } as unknown as Parameters<typeof crypto.subtle.deriveBits>[0];
	return new Uint8Array(await crypto.subtle.deriveBits(algorithm, privateKey, 256));
}

/**
 * The content encryption key and nonce of an RFC 8291 message: from the ECDH secret, the subscription's auth secret,
 * both public keys (user agent's first) and the record's salt.
 */
export async function contentKeys(
	secret: Bytes,
	auth: Bytes,
	uaPublic: Bytes,
	asPublic: Bytes,
	salt: Bytes,
): Promise<{ key: Key; nonce: Bytes }> {
	const ikm = await hkdf(auth, secret, concat(encoder.encode("WebPush: info\0"), uaPublic, asPublic), 32);
	const cek = await hkdf(salt, ikm, encoder.encode("Content-Encoding: aes128gcm\0"), 16);
	const nonce = await hkdf(salt, ikm, encoder.encode("Content-Encoding: nonce\0"), 12);
	const key = await crypto.subtle.importKey("raw", cek, "AES-GCM", false, ["encrypt", "decrypt"]);
	return { key, nonce };
}

/** A subscription's keys, as the browser's `PushSubscription.toJSON()` gives them (base64url). */
export type SubscriptionKeys = { readonly p256dh: string; readonly auth: string };

/** The record size Otto writes: one record holds any payload it sends. */
export const RECORD_SIZE = 4096;

export type EncryptOptions = {
	/** The record's salt (16 bytes); random by default. */
	readonly salt?: Bytes;
	/** The sender's ECDH key pair; a new one by default. An injected one must have its raw public point. */
	readonly sender?: { readonly privateKey: Key; readonly publicKey: Bytes };
};

/** The sender's ECDH key pair from a raw public point and its private scalar (base64url), as RFC 8291 §5 gives them. */
export async function importSender(publicKey: Bytes, d: string) {
	const privateKey = await crypto.subtle.importKey(
		"jwk",
		jwkOf(publicKey, d),
		{ name: "ECDH", namedCurve: "P-256" },
		false,
		["deriveBits"],
	);
	return { privateKey, publicKey };
}

/**
 * `payload` encrypted for the subscription with `aes128gcm` (RFC 8291): the body of the push request, a single record
 * of the header (salt, record size, the sender's public key) and the ciphertext of the payload and its delimiter.
 */
export async function encryptPayload(
	payload: Uint8Array,
	keys: SubscriptionKeys,
	options: EncryptOptions = {},
): Promise<Bytes> {
	const uaPublic = fromBase64Url(keys.p256dh);
	const auth = fromBase64Url(keys.auth);
	const salt = options.salt ?? crypto.getRandomValues(new Uint8Array(16));
	let sender = options.sender;
	if (sender === undefined) {
		const pair = (await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, true, [
			"deriveBits",
		])) as KeyPair;
		sender = {
			privateKey: pair.privateKey,
			publicKey: await exportRaw(pair.publicKey),
		};
	}
	const secret = await ecdh(sender.privateKey, uaPublic);
	const { key, nonce } = await contentKeys(secret, auth, uaPublic, sender.publicKey, salt);
	// The last (and only) record's delimiter is 0x02, with no padding after it.
	const plaintext = concat(payload, new Uint8Array([2]));
	if (plaintext.length + 16 > RECORD_SIZE - 86) throw new Error("the payload is too large for one record");
	const ciphertext = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, key, plaintext));
	const header = new Uint8Array(21);
	header.set(salt, 0);
	new DataView(header.buffer).setUint32(16, RECORD_SIZE);
	header[20] = sender.publicKey.length;
	return concat(header, sender.publicKey, ciphertext);
}

/**
 * Whether `p256dh` and `auth` are a subscription's keys: a point on P-256 that WebCrypto takes for ECDH (so a push can
 * be encrypted for it) and a 16-byte secret, base64url.
 */
export async function validKeys(keys: SubscriptionKeys): Promise<boolean> {
	let point: Bytes;
	try {
		point = fromBase64Url(keys.p256dh);
		if (point.length !== 65 || point[0] !== 4 || fromBase64Url(keys.auth).length !== 16) return false;
	} catch {
		return false;
	}
	try {
		await crypto.subtle.importKey("raw", point, { name: "ECDH", namedCurve: "P-256" }, false, []);
		return true;
	} catch {
		return false;
	}
}
