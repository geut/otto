import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		projects: [
			{ test: { name: "unit", include: ["packages/*/test/**/*.test.ts"], exclude: ["**/*.e2e.test.ts"] } },
			{
				test: {
					name: "e2e",
					include: ["packages/*/test/**/*.e2e.test.ts"],
					// Runs workerd under `wrangler dev`, stops and restarts it, and waits for Otto to hibernate.
					testTimeout: 180_000,
					hookTimeout: 120_000,
					fileParallelism: false,
				},
			},
		],
	},
});
