import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";

test("dependency review checks public metadata and reports same-version changes", () => {
	const cwd = mkdtempSync(join(tmpdir(), "lock-"));
	const env = { HOME: cwd, PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: "1" };
	const valid = {
		version: "1.0.0",
		resolved: "https://registry.npmjs.org/example/-/example-1.0.0.tgz",
		integrity: `sha512-${createHash("sha512").update("example").digest("base64")}`,
		license: "MIT",
	};
	function check(change: object, revision = "0") {
		const packages = { "node_modules/example": { ...valid, ...change } };
		writeFileSync(join(cwd, "package-lock.json"), JSON.stringify({ packages }));
		return spawnSync(
			process.execPath,
			[resolve("scripts/check-dependencies.mjs")],
			{
				cwd,
				encoding: "utf8",
				env: { ...env, BASE_REVISION: revision },
			},
		);
	}
	try {
		for (const change of [
			{ resolved: "file:local" },
			{ integrity: undefined },
			{ integrity: "sha512-bad" },
			{ license: undefined },
			{ license: " " },
		]) {
			const result = check(change);
			expect(result.status).toBe(1);
			expect(result.stderr).toContain("Review lockfile");
		}
		expect(check({}).status).toBe(0);
		const git = (...args: string[]) => execFileSync("git", args, { cwd, env });
		git("init", "-q");
		git("add", "package-lock.json");
		git(
			"-c",
			"user.name=Example",
			"-c",
			"user.email=test@example.invalid",
			"commit",
			"-qm",
			"test: synthetic baseline",
		);
		const license = check({ license: "ISC" }, "HEAD");
		expect(license.status).toBe(0);
		expect(license.stdout).toContain(
			"node_modules/example: 1.0.0 (MIT) -> 1.0.0 (ISC)",
		);
		expect(license.stdout).toContain("1 changed lock entries");
		const source = check({ resolved: `${valid.resolved}?revision=2` }, "HEAD");
		expect(source.status).toBe(0);
		expect(source.stdout).toContain("resolved");
		expect(source.stdout).not.toContain(valid.resolved);
	} finally {
		rmSync(cwd, { recursive: true, force: true });
	}
});
