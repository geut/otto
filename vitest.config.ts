import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		projects: [
			{
				test: {
					name: "unit",
					include: ["packages/*/test/**/*.test.ts", ".github/scripts/*.test.ts"],
					exclude: ["**/*.e2e.test.ts"],
				},
			},
			{
				test: {
					name: "e2e",
					include: ["packages/*/test/**/*.e2e.test.ts"],
					// Runs workerd under `wrangler dev`, stops and restarts it, and waits for Otto to hibernate.
					testTimeout: 180_000,
					hookTimeout: 120_000,
					// Builds the phone app once, before any file runs. The files share its `packages/phone/dist`, and a build
					// deletes and rewrites it, so nothing else may build it during a run: not a test's `wrangler dev`, a manual
					// build, `npm run dev` or a second e2e run in this checkout. `--watch` doesn't rebuild it: restart the run.
					globalSetup: ["packages/host-cloudflare/test/build-phone.ts"],
					maxWorkers: 4,
					// Projects with different `maxWorkers` can't share a group: a plain `vitest run` runs the unit tests first.
					sequence: { groupOrder: 1 },
				},
			},
		],
	},
});
