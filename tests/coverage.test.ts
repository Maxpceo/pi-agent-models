import { execFileSync, spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";

// The domain aggregate stays green when either named function is below its floor.
const floors = {
	total: [90, 85],
	domain: [95, 95],
	selection: [95, 95],
	restrictions: [95, 95],
	application: [90, 85],
	interfaces: [90, 85],
	infrastructure: [85, 80],
	storage: [95, 90],
	ui: [80, 75],
} as const;
function report(
	area: keyof typeof floors,
	metric: "lines" | "branches",
	deficit: number,
	vitestExit = 0,
	control?: "diff" | "missing" | "empty",
) {
	const cwd = realpathSync(mkdtempSync(join(tmpdir(), "coverage-")));
	try {
		const path = (module: string) => join(cwd, "src", module, "index.ts");
		const name = path("domain");
		if (control === "diff") {
			const git = (...args: string[]) =>
				execFileSync("git", args, {
					cwd,
					env: { HOME: cwd, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" },
				});
			git("init", "-q");
			mkdirSync(join(cwd, "src/domain"), { recursive: true });
			const source = Array.from(
				{ length: 200 },
				(_, i) => `// line ${i + 1}\n`,
			);
			writeFileSync(name, source.join(""));
			git("add", "src");
			git(
				"-c",
				"user.name=Example",
				"-c",
				"user.email=test@example.invalid",
				"commit",
				"-qm",
				"test: synthetic baseline",
			);
			source[195] = "// changed\n";
			writeFileSync(name, source.join(""));
		}

		const baseline = join(cwd, "base");
		function fixture(dir: string, loss: number) {
			mkdirSync(dir);
			const score = (id: string, key: string) =>
				area === id && metric === key
					? floors[area][key === "lines" ? 0 : 1] - loss
					: 100;
			const summary: Record<string, object> = {};
			for (const [id, file] of Object.entries({
				total: "total",
				domain: name,
				application: path("application"),
				interfaces: path("cli"),
				infrastructure: path("startup"),
				storage: join(cwd, "src/infrastructure/storage.ts"),
				ui: path("menu"),
			})) {
				const value = (key: string) => {
					// Infrastructure averages this sample with the equally sized storage
					// sample. Keep storage green while varying only the aggregate floor.
					const target = score(id, key);
					const covered = id === "infrastructure" ? 2 * target - 100 : target;
					return { total: 100, covered, pct: covered };
				};
				summary[file] = { lines: value("lines"), branches: value("branches") };
			}
			const rows = Array.from({ length: 200 }, (_, i) => i + 1);
			const counts = (key: string) =>
				rows.map((n) =>
					Number(
						(n - 1) % 100 < score(n <= 100 ? "selection" : "restrictions", key),
					),
				);
			const location = (line: number) => ({ start: { line } });
			const details = {
				[name]: {
					fnMap: [
						{ name: "select", loc: { start: { line: 1 }, end: { line: 100 } } },
						{
							name: "assess",
							loc: { start: { line: 101 }, end: { line: 200 } },
						},
					],
					statementMap: rows.map(location),
					s: counts("lines"),
					branchMap: rows.map((line) => ({
						line,
						locations: [location(line)],
					})),
					b: counts("branches").map((count) => [count]),
				},
			};
			if (loss && control === "missing") details[name]?.fnMap.pop();
			if (loss && control === "empty") {
				const fn = details[name]?.fnMap[1];
				if (fn) fn.loc.start.line = 201;
			}
			writeFileSync(
				join(dir, "coverage-summary.json"),
				JSON.stringify(summary),
			);
			writeFileSync(join(dir, "coverage-final.json"), JSON.stringify(details));
		}
		fixture(baseline, 0);
		fixture(join(cwd, "reports"), deficit);
		// Run the actual reporting chain with isolated, deterministic Vitest output.
		writeFileSync(
			join(cwd, "vitest"),
			`#!/bin/sh\nmv reports coverage || exit 2\nexit ${vitestExit}\n`,
			{ mode: 0o755 },
		);
		return spawnSync(
			process.execPath,
			[resolve("scripts/coverage.mjs"), "--run"],
			{
				cwd,
				encoding: "utf8",
				env: {
					PATH: `${cwd}:/usr/bin:/bin`,
					BASE_REVISION: control === "diff" ? "HEAD" : "0",
					HOME: cwd,
					GIT_CONFIG_NOSYSTEM: "1",
					BASE_COVERAGE: join(baseline, "coverage-summary.json"),
				},
			},
		);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
}
for (const area of Object.keys(floors) as (keyof typeof floors)[]) {
	for (const metric of ["lines", "branches"] as const) {
		test(`${area} ${metric}: exact threshold passes, one point below fails with a report`, () => {
			const exact = report(area, metric, 0);
			expect(exact.status, exact.stderr).toBe(0);
			const failed = report(area, metric, 1);
			expect(failed.status).toBe(1);
			expect(failed.stderr).toContain(`${area} ${metric}`);
			expect(failed.stdout).toContain("-1.00 pp");
			expect(failed.stdout).toContain("Changed product code:");
			if (area === "restrictions" || area === "selection") {
				const first = area === "selection" ? 95 : 195;
				expect(failed.stdout).toContain(
					metric === "lines"
						? `uncovered lines: ${first}`
						: `missed branches at: ${first}`,
				);
			}
		});
	}
}

test("Vitest failure still prints available reports and fails the chain", () => {
	const failed = report("total", "lines", 0, 7);
	expect(failed.status).toBe(7);
	expect(failed.stdout).toContain("Changed product code:");
});

test("coverage failure reports only misses in changed hunks", () => {
	for (const metric of ["lines", "branches"] as const) {
		const result = report("restrictions", metric, 1, 0, "diff");
		expect(result.status).toBe(1);
		const lines = metric === "lines" ? "196" : "none";
		const branches = metric === "branches" ? "196" : "none";
		expect(result.stdout.split("\n")).toContain(
			`src/domain/index.ts: 1 lines, 1 branches; uncovered lines: ${lines}; missed branches at: ${branches}`,
		);
	}
});

test("green totals cannot hide absent or empty restriction measurements", () => {
	for (const control of ["missing", "empty"] as const) {
		const result = report("restrictions", "lines", 1, 0, control);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain(
			control === "missing"
				? "Missing coverage for restrictions"
				: "restrictions lines",
		);
	}
});
