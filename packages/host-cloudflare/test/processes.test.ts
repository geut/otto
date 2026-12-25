// The ports the end-to-end tests give their servers, with test files running at the same time.
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { freePort } from "./processes.ts";

const children: ChildProcess[] = [];
const servers: Server[] = [];
afterEach(() => {
	for (const child of children.splice(0)) child.kill("SIGKILL");
	for (const server of servers.splice(0)) server.close();
});

const listen = async (port: number) => {
	const server = createServer().listen(port, "127.0.0.1");
	servers.push(server);
	await once(server, "listening");
	return (server.address() as { port: number }).port;
};

/** Another test file's process: asks for `count` ports at once, binds none of them, and stays alive. */
const competitor = async (count: number) => {
	const script = `
		const { freePort } = await import(${JSON.stringify(new URL("./processes.ts", import.meta.url).href)});
		process.send(await Promise.all(Array.from({ length: ${count} }, freePort)));
		process.on("message", () => {});`;
	const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
		stdio: ["ignore", "inherit", "inherit", "ipc"],
	});
	children.push(child);
	const [ports] = await Promise.race([
		once(child, "message"),
		once(child, "exit").then(([code]) =>
			Promise.reject(new Error(`the competitor exited (${code}) without its ports`)),
		),
	]);
	return ports as number[];
};

describe("freePort", () => {
	it("never gives two processes the same port while neither has bound it", async () => {
		// More ports each than one block holds, so blocks are also claimed mid-way, in competition.
		const given = (await Promise.all(Array.from({ length: 8 }, () => competitor(150)))).flat();
		expect(given).toHaveLength(8 * 150);
		expect(new Set(given).size).toBe(given.length);
		// Nor does this process get one of theirs: they are still unbound, but their processes live.
		expect(given).not.toContain(await freePort());
	});

	it("gives ports the kernel doesn't hand out to a server that listens on port 0", async () => {
		const port = await freePort();
		const byKernel = await Promise.all(Array.from({ length: 200 }, () => listen(0)));
		expect(port).toBeLessThan(Math.min(...byKernel));
	});

	it("passes over a port something else listens on", async () => {
		const port = await freePort();
		await listen(port + 1);
		expect(await freePort()).toBeGreaterThan(port + 1);
	});
});
