import { execFileSync, spawnSync } from "node:child_process";
import {
	cpSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { expect, test } from "vitest";

// Construct only in memory. Assertions must not print either stream on a leak.
const marker = ["ghp", "A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5p6Q7r8"].join("_");
const locate = (tool: string) =>
	execFileSync("/bin/sh", ["-c", `command -v ${tool}`], {
		encoding: "utf8",
	}).trim();
function repository() {
	const home = mkdtempSync(join(tmpdir(), "hooks-"));
	const target = join(home, "remote.git");
	const tools = join(home, "tools");
	const scanner = join(home, "scanner");
	const env = {
		HOME: home,
		PATH: `${tools}:${scanner}`,
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_ALLOW_PROTOCOL: "file",
		GIT_AUTHOR_NAME: "Example",
		GIT_AUTHOR_EMAIL: "example@example.invalid",
		GIT_COMMITTER_NAME: "Example",
		GIT_COMMITTER_EMAIL: "example@example.invalid",
	};
	let cwd = join(home, "source");
	function run(args: string[], failure?: string) {
		const result = spawnSync("git", args, {
			cwd,
			env,
			encoding: "utf8",
			timeout: 15000,
		});
		for (const output of [result.stdout, result.stderr])
			expect(output.includes(marker)).toBe(false);
		expect(result.error).toBeUndefined();
		expect(result.status).toBe(failure ? 1 : 0);
		if (failure) expect(result.stderr).toContain(failure);
		return result.stdout.trim();
	}
	const git = (...args: string[]) => run(args);
	const refs = () => git("ls-remote", "--refs", target);
	function blocked(reason: string, ...args: string[]) {
		const head = git("rev-parse", "HEAD"),
			before = refs();
		run(args, reason);
		expect(git("rev-parse", "HEAD")).toBe(head);
		expect(refs()).toBe(before);
	}
	const write = (value: string) =>
		writeFileSync(join(cwd, "demo.txt"), `${value}\n`);
	function stage(value: string) {
		write(value);
		git("add", "demo.txt");
	}
	function activate(shallow = false) {
		const checkout = join(home, "checkout");
		git(
			"clone",
			...(shallow ? ["--depth=1"] : []),
			pathToFileURL(cwd).href,
			checkout,
		);
		cwd = checkout;
		git("config", "--local", "core.hooksPath", ".githooks");
	}
	function setup() {
		mkdirSync(cwd);
		mkdirSync(tools);
		mkdirSync(scanner);
		symlinkSync(process.execPath, join(tools, "node"));
		symlinkSync(locate("git"), join(tools, "git"));
		symlinkSync(locate("gitleaks"), join(scanner, "gitleaks"));
		git("init", "--bare", target);
		git("init", "-b", "clean");
		cpSync(resolve(".githooks"), join(cwd, ".githooks"), { recursive: true });
		git("add", ".githooks");
		git("commit", "-m", "chore: prepare hooks");
		stage("safe");
		git("commit", "-m", "docs: add example");
	}
	return {
		setup,
		activate,
		git,
		write,
		stage,
		blocked,
		refs,
		target,
		wrongVersion() {
			const wrong = join(home, "wrong");
			mkdirSync(wrong);
			writeFileSync(join(wrong, "gitleaks"), "#!/bin/sh\necho 0.0.0\n", {
				mode: 0o755,
			});
			env.PATH = `${tools}:${wrong}`;
		},
		scanner(enabled: boolean) {
			env.PATH = enabled ? `${tools}:${scanner}` : tools;
		},
		cleanup: () => rmSync(home, { recursive: true, force: true }),
	};
}

test("installed hooks scan the index and message; missing scanner blocks even clean commits", () => {
	const t = repository();
	try {
		t.setup();
		t.activate();
		t.stage(marker);
		t.write("clean worktree");
		t.blocked(
			"Possible secret detected",
			"commit",
			"-m",
			"docs: update example",
		);
		t.stage("clean worktree");
		t.blocked("Possible secret detected", "commit", "-m", marker);
		t.scanner(false);
		t.blocked(
			"pre-commit: Cannot run gitleaks",
			"commit",
			"-m",
			"docs: update example",
		);
		t.wrongVersion();
		t.blocked(
			"pre-commit: Required: Gitleaks",
			"commit",
			"-m",
			"docs: update example",
		);
		t.scanner(true);
		t.git("commit", "-m", "docs: update example");
		expect(t.git("status", "--porcelain")).toBe("");
	} finally {
		t.cleanup();
	}
}, 30000);

for (const kind of ["commit", "tag"]) {
	test(`installed pre-push scans ${kind} messages even with clean files`, () => {
		const t = repository();
		try {
			t.setup();
			if (kind === "commit")
				t.git(
					"commit",
					"--allow-empty",
					"-m",
					"docs: synthetic example",
					"-m",
					marker,
				);
			else t.git("tag", "-a", "sample", "-m", marker);
			t.activate();
			t.blocked(
				"pre-push: Possible secret detected",
				"push",
				t.target,
				kind === "commit" ? "HEAD:refs/heads/topic" : "refs/tags/sample",
			);
		} finally {
			t.cleanup();
		}
	}, 30000);
}

for (const ref of ["refs/heads/topic", "refs/tags/sample"]) {
	test(`installed pre-push scans earlier commits on ${ref} and rejects incomplete or unavailable scans`, () => {
		const t = repository();
		try {
			t.setup();
			t.git("switch", "-c", "topic");
			t.stage(marker);
			t.git("commit", "-m", "docs: add synthetic marker");
			t.stage("safe");
			t.git("commit", "-m", "docs: remove marker");
			t.git("tag", "-a", "sample", "-m", "annotated example");
			t.git("switch", "clean");
			t.activate();
			t.git("branch", "topic", "origin/topic");
			t.blocked("Possible secret detected", "push", t.target, "clean", ref);
			expect(t.refs()).toBe("");
			t.git("push", t.target, `clean:${ref}`);
			expect(t.refs()).toBe(`${t.git("rev-parse", "clean")}\t${ref}`);
		} finally {
			t.cleanup();
		}
		const clean = repository();
		try {
			clean.setup();
			clean.activate(true);
			const push = ["push", clean.target, `HEAD:${ref}`];
			clean.blocked("Full history required", ...push);
			clean.git("fetch", "--unshallow", "origin");
			clean.scanner(false);
			clean.blocked("Cannot run gitleaks", ...push);
			clean.wrongVersion();
			clean.blocked("pre-push: Required: Gitleaks", ...push);
			clean.scanner(true);
			clean.git(...push);
			expect(clean.refs()).toBe(`${clean.git("rev-parse", "HEAD")}\t${ref}`);
		} finally {
			clean.cleanup();
		}
	}, 30000);
}
