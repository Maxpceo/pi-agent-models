import { defineConfig } from "vitest/config";

export const project = { lines: 90, branches: 85 };
export const areas = {
	domain: { glob: "src/domain/**", lines: 95, branches: 95 },
	storage: { glob: "src/infrastructure/storage.ts", lines: 95, branches: 90 },
	application: { glob: "src/application/**", lines: 90, branches: 85 },
	interfaces: { glob: "src/{api,cli}/**", lines: 90, branches: 85 },
	infrastructure: {
		glob: "src/{startup,infrastructure}/**",
		lines: 85,
		branches: 80,
	},
	ui: { glob: "src/menu/**", lines: 80, branches: 75 },
};
// File globs cannot separate the two decisions in the domain's public module.
export const decisions = {
	selection: { name: "select", lines: 95, branches: 95 },
	restrictions: { name: "assess", lines: 95, branches: 95 },
};
export default defineConfig({
	test: {
		include: ["tests/**/*.test.ts"],
		reporters: ["verbose"],
		coverage: {
			provider: "v8",
			include: ["src/**/*.{ts,tsx,mts,cts}"],
			reporter: ["text", "json", "json-summary"],
			reportOnFailure: true,
			thresholds: {
				...project,
				...Object.fromEntries(
					Object.values(areas).map(({ glob, ...limits }) => [glob, limits]),
				),
			},
		},
	},
});
