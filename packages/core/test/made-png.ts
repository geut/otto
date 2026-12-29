// PNGs made at test time, for sizes no fixture should be checked in at.
import { crc32, deflateSync } from "node:zlib";

/** A grayscale PNG of `width` by `height`, of noise (which hardly compresses) or all black. */
export function madePng(width: number, height: number, noise: boolean): Uint8Array {
	const chunk = (type: string, data: Uint8Array) => {
		const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
		const length = Buffer.alloc(4);
		length.writeUInt32BE(data.length);
		const crc = Buffer.alloc(4);
		crc.writeUInt32BE(crc32(body));
		return Buffer.concat([length, body, crc]);
	};
	const header = Buffer.alloc(13);
	header.writeUInt32BE(width, 0);
	header.writeUInt32BE(height, 4);
	header[8] = 8;
	const rows = Buffer.alloc((width + 1) * height);
	let seed = 1;
	for (let i = 0; noise && i < rows.length; i++) {
		seed = (Math.imul(seed, 1_103_515_245) + 12_345) >>> 0;
		if (i % (width + 1) !== 0) rows[i] = seed >>> 24;
	}
	return new Uint8Array(
		Buffer.concat([
			Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
			chunk("IHDR", header),
			chunk("IDAT", deflateSync(rows)),
			chunk("IEND", new Uint8Array()),
		]),
	);
}
