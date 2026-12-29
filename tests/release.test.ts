import { execFileSync, spawnSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { parse } from "yaml";
import pkg from "../package.json" with { type: "json" };
import { draft, scan, verifyBuild } from "../scripts/release.js";

function repository() {
	const cwd = mkdtempSync(join(tmpdir(), "release-"));
	const env = {
		HOME: cwd,
		PATH: process.env.PATH,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_ALLOW_PROTOCOL: "file",
	};
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
	git("init", "-q", "-b", "sample");
	const commit = (subject: string, parent?: string) =>
		execFileSync(
			"git",
			[
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=test@example.invalid",
				"commit-tree",
				git("write-tree"),
				"-m",
				subject,
				...(parent ? ["-p", parent] : []),
			],
			{ cwd, env, encoding: "utf8" },
		).trim();
	return {
		cwd,
		env,
		git,
		commit,
		close: () => rmSync(cwd, { recursive: true, force: true }),
	};
}

test("draft lists only included squash PRs from initial history or the nearest release, without publishing", () => {
	const t = repository();
	try {
		const first = t.commit("feat: example (#1)"),
			second = t.commit("fix: see #234 (#8)", first),
			last = t.commit("docs: instructions", second);
		t.git("update-ref", "refs/heads/sample", last);
		expect(draft(t.cwd, last)).toEqual({ previous: null, prs: [1, 8] });
		expect(t.git("tag", "--list")).toBe("");
		t.git("tag", "v0.1.0", first);
		t.git("tag", "unrelated", second);
		t.git("tag", "v1.0.0", t.commit("another history (#7)"));
		expect(draft(t.cwd, last)).toEqual({ previous: "v0.1.0", prs: [8] });
		expect(t.git("rev-parse", "HEAD")).toBe(last);
	} finally {
		t.close();
	}
});

test("only an exact tracked build and matching changelog can represent a candidate", () => {
	const files = new Map([["dist/startup/menu.js", Buffer.from("menu")]]);
	const notes = "## 1.2.3\n";
	expect(verifyBuild(files, files, "1.2.3", notes)).toBe(true);
	expect(verifyBuild(new Map(), files, "1.2.3", "## Unreleased\n")).toBe(false);
	for (const version of ["01.2.3", "1.2.3\n", "1.2.3-beta", "1.2.3junk"])
		expect(() => verifyBuild(files, files, version, notes)).toThrow();
	for (const bad of [
		new Map(),
		new Map([["dist/startup/menu.js", Buffer.from("other")]]),
		new Map([...files, ["dist/old.js", Buffer.from("old")] as const]),
	])
		expect(() => verifyBuild(bad, files, "1.2.3", notes)).toThrow();
	expect(() => verifyBuild(files, files, "1.2.3", "## 1.2.30\n")).toThrow();
});

test("unpacked package scan blocks a synthetic marker and never forwards the finding", () => {
	const dir = mkdtempSync(join(tmpdir(), "unpacked-"));
	try {
		mkdirSync(join(dir, "dist"));
		writeFileSync(join(dir, ".gitignore"), "dist/\n");
		const file = join(dir, "dist", "example.js");
		writeFileSync(file, "// safe\n");
		scan(dir);
		const marker = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_");
		writeFileSync(file, `const example = '${marker}';\n`);
		const result = spawnSync(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				"import {scan} from './scripts/release.ts'; scan(process.argv[1])",
				dir,
			],
			{ encoding: "utf8", env: { HOME: dir, PATH: process.env.PATH } },
		);
		expect((result.stdout + result.stderr).includes(marker)).toBe(false);
		expect(result.status).toBe(1);
		expect(result.stderr.includes("Possible secret")).toBe(true);
		writeFileSync(file, "// safe\n");
		scan(dir);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("release command rejects a dirty checkout even without import.meta.main", () => {
	const t = repository();
	try {
		t.git("update-ref", "HEAD", t.commit("fixture"));
		const script = join(t.cwd, "release.ts");
		// Node 24.0 and 24.1 do not define this property.
		writeFileSync(
			script,
			readFileSync("scripts/release.ts", "utf8").replaceAll(
				"import.meta.main",
				"undefined",
			),
		);
		const result = spawnSync(process.execPath, [script], {
			cwd: t.cwd,
			env: t.env,
			encoding: "utf8",
		});
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("Expected a clean checkout");
	} finally {
		t.close();
	}
});

test("tracked Git gate scans the candidate without disclosing findings and rejects a conflicting version tag", () => {
	const t = repository();
	try {
		for (const name of [
			".gitignore",
			"package.json",
			"package-lock.json",
			"LICENSE",
			"README.md",
			"tsconfig.json",
			"tsconfig.build.json",
			"src",
			"dist",
		])
			cpSync(name, join(t.cwd, name), { recursive: true });
		writeFileSync(join(t.cwd, "CHANGELOG.md"), `## ${pkg.version}\n`);
		writeFileSync(join(t.cwd, ".git/info/exclude"), "node_modules\n");
		symlinkSync(resolve("node_modules"), join(t.cwd, "node_modules"));
		const snapshot = (parent?: string) => {
			t.git("add", ".");
			t.git("add", "-f", "dist");
			const head = t.commit("fixture", parent);
			t.git("update-ref", "HEAD", head);
			return head;
		};
		const run = () =>
			spawnSync(process.execPath, [resolve("scripts/release.ts")], {
				cwd: t.cwd,
				env: t.env,
				encoding: "utf8",
			});
		const clean = snapshot();
		// This package-only control reaches installation, but has no test runner inputs.
		const control = run();
		expect(control.stdout, control.stderr).toContain("tracked candidate");
		expect(control.stderr).toContain("Candidate installation or update failed");
		const marker = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_");
		const doc = join(t.cwd, "README.md");
		const text = readFileSync(doc, "utf8");
		writeFileSync(doc, `${text}\nexample = '${marker}'\n`);
		const marked = snapshot(clean);
		const result = run();
		const output = result.stdout + result.stderr;
		expect(output.includes(marker)).toBe(false);
		expect(result.status).toBe(1);
		expect(
			result.stderr.includes("Possible secret in unpacked Git package"),
		).toBe(true);
		expect(output.includes("draft")).toBe(false);
		writeFileSync(doc, text);
		snapshot(marked);
		t.git("tag", `v${pkg.version}`, clean);
		const conflict = run();
		expect(conflict.status).toBe(1);
		expect(conflict.stderr).toContain("Version tag points to another commit");
		expect(conflict.stdout).not.toContain("draft");
	} finally {
		t.close();
	}
}, 30000);

test("a local Git transaction rejects unauthorized creation and every move or deletion of a release tag", () => {
	const t = repository();
	try {
		const first = t.commit("fixture"),
			next = t.commit("next", first);
		const ref = "refs/tags/v1.2.3";
		// Disposable repository only. The test driver controls this role, not the ref arguments.
		writeFileSync(
			join(t.cwd, ".git/hooks/reference-transaction"),
			`#!/bin/sh
[ "$1" = prepared ] || exit 0
while read -r old new ref; do
 case "$ref" in refs/tags/v*)
   # update-ref can send an all-zero old ID even for replacement.
   [ "$FIXTURE_ACTOR" = release ] || exit 1
   git show-ref --verify --quiet "$ref"
   [ "$?" = 1 ] || exit 1;;
 esac
done\n`,
			{ mode: 0o700 },
		);
		const change = (actor: string, value: string) =>
			spawnSync("git", ["update-ref", ref, value], {
				cwd: t.cwd,
				env: { ...t.env, FIXTURE_ACTOR: actor },
			}).status;
		expect(change("contributor", first)).not.toBe(0);
		expect(t.git("tag", "--list")).toBe("");
		expect(change("release", first)).toBe(0);
		for (const actor of ["contributor", "release"])
			for (const target of [next, "0".repeat(40)]) {
				expect(change(actor, target)).not.toBe(0);
				expect(t.git("rev-parse", ref)).toBe(first);
			}
	} finally {
		t.close();
	}
});

test("the fork check and independent main rehearsal have read-only checkout and pinned actions", () => {
	const workflow = parse(readFileSync(".github/workflows/check.yml", "utf8"));
	expect(workflow.on).toEqual({
		pull_request: null,
		push: { branches: ["main"] },
	});
	expect(workflow.permissions).toEqual({ contents: "read" });
	const { check, rehearse } = workflow.jobs;
	expect(rehearse.needs).toBe("check");
	expect(rehearse.if).toBe(
		"github.event_name == 'push' && github.ref == 'refs/heads/main'",
	);
	for (const job of [check, rehearse]) {
		expect(job.permissions).toBeUndefined();
		expect(job["runs-on"]).toBe("ubuntu-latest");
		expect(job.steps[0].with["persist-credentials"]).toBe(false);
		for (const step of job.steps)
			if (step.uses)
				expect(step.uses).toMatch(
					/^actions\/(?:checkout|setup-node)@[a-f0-9]{40}$/u,
				);
		expect(JSON.stringify(job)).not.toMatch(
			/secrets\.|github\.token|download-artifact|upload-artifact|contents: write/iu,
		);
	}
	expect(rehearse.steps.map((s: { run: string }) => s.run)).toContain(
		"npm run rehearse:release",
	);
});
