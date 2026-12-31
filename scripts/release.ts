// Read-only rehearsal. Build from Git objects, never from a PR artifact or local dist.
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const git = (cwd: string, ...args: string[]) =>
	execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		stdio: ["ignore", "pipe", "pipe"],
	}).trimEnd();
const versionPattern = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;

export function draft(cwd: string, revision: string, currentTag?: string) {
	if (git(cwd, "rev-parse", "--is-shallow-repository") !== "false")
		throw Error("Full history required");
	const tags = git(cwd, "tag", "--merged", revision, "--list", "v*")
		.split("\n")
		.filter((t) => t !== currentTag && versionPattern.test(t.slice(1)));
	const previous = tags.length
		? git(
				cwd,
				"describe",
				"--first-parent",
				"--tags",
				"--abbrev=0",
				...tags.map((t) => `--match=${t}`),
				revision,
			)
		: null;
	const range = previous ? `${previous}..${revision}` : revision;
	// Only emit numeric PR references, never commit subjects or author data.
	const subjects = git(
		cwd,
		"log",
		"--first-parent",
		"--reverse",
		"--format=%s",
		range,
		"--",
	);
	const prs = Array.from(subjects.matchAll(/\(#([1-9]\d*)\)$/gmu), (m) =>
		Number(m[1]),
	);
	return { previous, prs };
}

export function scan(cwd: string) {
	const run = (...args: string[]) =>
		spawnSync("gitleaks", args, {
			cwd,
			encoding: "utf8",
			env: { PATH: process.env.PATH, HOME: dirname(cwd) },
		});
	const version = run("version");
	if (version.status !== 0 || version.stdout.trim() !== "8.30.1")
		throw Error("Gitleaks 8.30.1 required");
	const result = run(
		"dir",
		".",
		"--ignore-gitleaks-allow",
		"--redact=100",
		"--no-banner",
		"--log-level=error",
		"--exit-code=23",
	);
	if (result.status === 23)
		throw Error("Possible secret in unpacked Git package");
	if (result.status !== 0 || result.stderr)
		throw Error("Incomplete package scan");
}

type Files = Map<string, Buffer>;
export function verifyBuild(
	tracked: Files,
	compiled: Files,
	version: string,
	changelog: string,
) {
	if (
		typeof version !== "string" ||
		!versionPattern.test(version) ||
		!compiled.size
	)
		throw Error("Invalid stable version or empty build");
	const heading = changelog.match(/^## (.+)$/mu)?.[1];
	if (!tracked.size && heading === "Unreleased") return false;
	if (
		heading !== version ||
		tracked.size !== compiled.size ||
		[...compiled].some(([name, bytes]) => !tracked.get(name)?.equals(bytes))
	)
		throw Error(
			"Candidate requires a matching CHANGELOG heading and exact tracked dist",
		);
	return true;
}

const allowedPaths = [
	/^(?:src|dist|scripts|tests)\/(?:[a-zA-Z0-9_-]+\/)*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*\.(?:ts|mjs|js|json|sh|py)$/u,
	/^\.github\/(?:workflows\/check\.yml|ISSUE_TEMPLATE\/(?:bug|proposal)\.md|PULL_REQUEST_TEMPLATE\.md|dependabot\.yml)$/u,
	/^\.githooks\/(?:pre-commit|pre-push|commit-msg|scan\.mjs)$/u,
	/^(?:README(?:\.ru)?|AGENTS|CHANGELOG|CONTRIBUTING|SECURITY|CODE_OF_CONDUCT)\.md$/u,
	/^(?:\.gitignore|LICENSE|package(?:-lock)?\.json|tsconfig(?:\.build)?\.json|vitest\.config\.ts)$/u,
];

function prepare(scratch: string, revision: string) {
	const root = join(scratch, "package");
	const tracked: Files = new Map();
	const entries = git(".", "ls-tree", "-rz", revision)
		.split("\0")
		.filter(Boolean);
	for (const row of entries) {
		const match = /^(100644|100755) blob ([a-f0-9]+)\t(.+)$/u.exec(row);
		if (!match) throw Error("Not a regular Git file");
		const [, mode, oid, name] = match;
		if (!oid || !name || !allowedPaths.some((pattern) => pattern.test(name)))
			throw Error("Review unexpected distribution entry");
		const bytes = execFileSync("git", ["cat-file", "blob", oid], {
			stdio: ["ignore", "pipe", "pipe"],
		});
		if (bytes.includes(0) || !Buffer.from(bytes.toString()).equals(bytes))
			throw Error("Review binary distribution entry");
		if (name.startsWith("dist/")) tracked.set(name, bytes);
		const path = join(root, name);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, bytes, {
			flag: "wx",
			mode: mode === "100755" ? 0o755 : 0o644,
		});
	}
	scan(root);
	const read = (name: string) => readFileSync(join(root, name), "utf8");
	const pkg = JSON.parse(read("package.json")),
		lock = JSON.parse(read("package-lock.json"));
	if (
		pkg.name !== "pi-agent-models" ||
		pkg.license !== "Apache-2.0" ||
		lock.packages[""].license !== pkg.license ||
		lock.version !== pkg.version ||
		lock.packages[""].version !== pkg.version ||
		createHash("sha256").update(read("LICENSE")).digest("hex") !==
			"cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30" ||
		lock.packages["node_modules/yaml"].version !== pkg.dependencies.yaml ||
		lock.packages["node_modules/yaml"].license !== "ISC"
	)
		throw Error("Review package identity, lock and licenses");
	const out = join(scratch, "compiled");
	const modules = join(root, "node_modules");
	symlinkSync(resolve("node_modules"), modules);
	execFileSync(
		process.execPath,
		[
			join(modules, "typescript/bin/tsc"),
			"-p",
			"tsconfig.build.json",
			"--outDir",
			out,
		],
		{ cwd: root, stdio: "pipe" },
	);
	rmSync(modules);
	const compiled: Files = new Map();
	for (const entry of readdirSync(out, {
		recursive: true,
		withFileTypes: true,
	})) {
		if (entry.isDirectory()) continue;
		const path = join(entry.parentPath, entry.name);
		const name = `dist${path.slice(out.length)}`;
		if (!entry.isFile() || !/^dist\/[a-z]+\/[a-z-]+\.(?:d\.ts|js)$/u.test(name))
			throw Error("Unexpected build entry");
		compiled.set(name, readFileSync(path));
	}
	const exact = verifyBuild(
		tracked,
		compiled,
		pkg.version,
		read("CHANGELOG.md"),
	);
	if (!exact) {
		for (const [name, bytes] of compiled) {
			mkdirSync(dirname(join(root, name)), { recursive: true });
			writeFileSync(join(root, name), bytes, { flag: "wx" });
		}
		scan(root);
	}
	console.log(
		`${entries.length} tracked files, ${compiled.size} build files, ${exact ? "tracked candidate" : "rehearsal only: no tracked dist"}`,
	);
	return { root, exact, version: pkg.version };
}

if (
	import.meta.main ??
	(process.argv[1] && realpathSync(process.argv[1]) === import.meta.filename)
) {
	const scratch = mkdtempSync(join(tmpdir(), "rehearse-"));
	try {
		const revision = git(".", "rev-parse", "HEAD");
		if (
			(process.env.GITHUB_ACTIONS && process.env.GITHUB_SHA !== revision) ||
			git(".", "status", "--porcelain")
		)
			throw Error("Expected a clean checkout of the checked commit");
		const { root, exact, version } = prepare(scratch, revision);
		const tag = exact ? git(".", "tag", "--list", `v${version}`) : "";
		if (
			tag &&
			git(".", "rev-parse", "--verify", `refs/tags/${tag}^{commit}`) !==
				revision
		)
			throw Error("Version tag points to another commit");
		const { previous, prs } = draft(".", revision, tag);
		const report = join(scratch, "result.json");
		const run = spawnSync(
			resolve("node_modules/.bin/vitest"),
			[
				"run",
				"tests/installation.test.ts",
				"-t",
				"Git candidate",
				"--reporter=json",
				`--outputFile=${report}`,
			],
			{
				stdio: "pipe",
				env: {
					...process.env,
					RELEASE_TREE: root,
					RELEASE_COMMIT: exact ? revision : "",
				},
			},
		);
		if (run.status !== 0)
			throw Error(
				"Candidate installation or update failed; run the installation tests locally.",
			);
		const result = JSON.parse(readFileSync(report, "utf8"));
		if (!result.success || result.numPassedTests !== 3)
			throw Error("Expected both README checks and the independent update");
		console.log("Passed: README.md, README.ru.md and independent update (3/3)");
		console.log(
			`${tag ? "Verified existing local tag" : "Unpublished draft"} · v${version} · ${revision} · since ${previous ?? "initial history"}`,
		);
		console.log(
			`Changes: https://github.com/Maxpceo/pi-agent-models/blob/${revision}/CHANGELOG.md`,
		);
		for (const n of prs)
			console.log(`- https://github.com/Maxpceo/pi-agent-models/pull/${n}`);
	} catch (error) {
		// Subprocess failures may carry raw scanner/build output. Do not forward it.
		console.error(
			error instanceof Error &&
				error.constructor === Error &&
				!("status" in error) &&
				!("path" in error)
				? error.message
				: "Release rehearsal failed; inspect the clean checkout locally.",
		);
		process.exitCode = 1;
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}
