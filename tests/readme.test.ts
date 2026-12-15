import { spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { expect, test } from "vitest";
import pkg from "../package.json" with { type: "json" };

const read = (file: string) => readFileSync(file, "utf8");
const issues = "https://github.com/Maxpceo/pi-agent-models/issues";
const fixture = "tests/fixtures/architect.json";
const bin = pkg.bin["pi-agent-models"].replace(/^\.\//, "");
function run(home: string, cwd: string, input: string, command = "preview") {
	const result = spawnSync(process.execPath, [resolve(bin), command], {
		cwd,
		input,
		encoding: "utf8",
		env: { HOME: home, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" },
	});
	expect(result.status, result.stderr).toBe(command === "preview" ? 0 : 1);
	return JSON.parse(result.stdout);
}

test("README commands accept the unmodified example and refuse an unverified launch", () => {
	const home = mkdtempSync(join(tmpdir(), "example-"));
	try {
		const input = read(fixture);
		const pair = {
			model: { value: "demo/alpha", source: "group", scope: "project" },
			thinking: { value: "high", source: "role", scope: "project" },
		};
		expect(run(home, home, input)).toMatchObject({
			kind: "preview",
			role: "architect",
			current: pair,
		});
		expect(run(home, home, input, "resolve-launch")).toMatchObject({
			kind: "denied",
			role: "architect",
			...pair,
		});
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
});

for (const [file, translation] of [
	["README.md", "README.ru.md"],
	["README.ru.md", "README.md"],
] as const) {
	test(`${file}: contributor links, commands and discovery examples`, () => {
		const doc = read(file);
		const links = [...doc.matchAll(/\]\(([^)]+)\)/g)].map(
			(match) => match[1] as string,
		);
		expect(links).toEqual(
			expect.arrayContaining([
				translation,
				"LICENSE",
				"CHANGELOG.md",
				"CONTRIBUTING.md",
				"CONTRIBUTING.md#architecture",
				"SECURITY.md",
				issues,
				fixture,
				"tests/launch.test.ts",
				"tests/launch.sh",
			]),
		);
		for (const link of links) {
			if (link === issues) continue;
			const [target = "", fragment] = link.split("#");
			const path = realpathSync(target);
			expect(path.startsWith(realpathSync(".") + sep)).toBe(true);
			expect(statSync(path).isFile()).toBe(true);
			if (fragment)
				expect(read(path).toLowerCase().includes(`## ${fragment}\n`)).toBe(
					true,
				);
		}
		// Validate commands as data. Never execute arbitrary Markdown as a shell script.
		expect(
			doc
				.match(/```sh\n([^`]+)```/)?.[1]
				?.trim()
				.split("\n"),
		).toEqual([
			"npm ci",
			"npm run test:launch",
			`node ${bin} preview < ${fixture}`,
			`node ${bin} resolve-launch < ${fixture}`,
		]);
		const home = mkdtempSync(join(tmpdir(), "readme-"));
		try {
			const cwd = join(home, "project");
			mkdirSync(join(cwd, ".pi/agents"), { recursive: true });
			mkdirSync(join(cwd, "src"));
			writeFileSync(
				join(cwd, ".pi/agents/helper.md"),
				doc.match(/```yaml\n([^`]+)```/)?.[1] ?? "",
			);
			const [raw = "", rules = ""] = [
				...doc.matchAll(/```json\n([^`]+)```/g),
			].map((match) => match[1]);
			const request = JSON.parse(raw);
			writeFileSync(join(cwd, ".pi/agent-models.rules.json"), rules);
			for (const [model, kind] of [
				["demo/beta", "Model"],
				["other/example", "Provider"],
			] as const) {
				const assignments = { project: { roles: { architect: { model } } } };
				const input = JSON.stringify({ ...request, cwd, assignments });
				expect(run(home, cwd, input).current.reason).toBe(
					`${kind} denied by .pi/agent-models.rules.json`,
				);
			}
			for (const directory of [cwd, join(cwd, "src")]) {
				const input = JSON.stringify({ ...request, cwd: directory });
				expect(run(home, directory, input)).toMatchObject({
					kind: "preview",
					role: "architect",
					current: { reason: "Unverified child pair" },
				});
			}
		} finally {
			rmSync(home, { recursive: true, force: true });
		}
	});
}

test("SECURITY links directly to the repository's private reporting form", () => {
	expect(read("SECURITY.md")).toContain(
		"](https://github.com/Maxpceo/pi-agent-models/security/advisories/new)",
	);
});
