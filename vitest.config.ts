import { defineConfig } from "vitest/config";
export default defineConfig({
	test: {
		include: ["tests/**/*.test.ts"],
		reporters: ["verbose"],
		coverage: {
			provider: "v8",
			include: ["src/**/*.{ts,tsx,mts,cts}"],
			reporter: ["text", "json", "json-summary"],
			thresholds: {
				lines: 90,
				branches: 85,
				"src/domain/**": { lines: 95, branches: 95 },
				"src/application/**": { lines: 90, branches: 85 },
				"src/{api,cli}/**": { lines: 90, branches: 85 },
				"src/{startup,infrastructure}/**": { lines: 85, branches: 80 },
				"src/menu/**": { lines: 80, branches: 75 },
			},
		},
	},
});
