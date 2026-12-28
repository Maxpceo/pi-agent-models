import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { visibleWidth } from "@earendil-works/pi-tui";
import {
	afterEach,
	beforeEach,
	expect,
	onTestFinished,
	test,
	vi,
} from "vitest";
import {
	findProject,
	gitRead,
	readRules,
} from "../src/infrastructure/index.js";

import { mockFacts } from "./facts.js";

let home: string, root: string, sub: string;
function dir(path: string) {
	mkdirSync(path, { recursive: true });
	return path;
}
const digest = (path: string) =>
	createHash("sha256").update(realpathSync(path), "utf8").digest("hex");
function git(cwd: string, ...args: string[]) {
	return execFileSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			HOME: home,
			PATH: process.env.PATH,
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_ALLOW_PROTOCOL: "file",
		},
	});
}
beforeEach(() => {
	home = realpathSync(mkdtempSync(join(tmpdir(), "project-")));
	vi.stubEnv("HOME", home);
	vi.stubEnv("PI_CODING_AGENT_DIR", "~/profile");
	root = dir(join(home, "Пример repo"));
	sub = dir(join(root, "sub"));
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(home, { recursive: true, force: true });
});
function repo() {
	git(root, "init", "-q", "-b", "primary");
	git(
		root,
		"-c",
		"user.name=Synthetic",
		"-c",
		"user.email=test@example.com",
		"commit",
		"-qm",
		"Initial",
		"--allow-empty",
	);
	const linked = join(home, "task copy");
	git(root, "worktree", "add", "-q", "--detach", linked);
	return linked;
}
test("Git identity is independent of task root and cwd but local to a clone", async () => {
	const linked = repo();
	const id = digest(join(root, ".git"));
	const remote = join(home, "origin");
	git(home, "clone", "-q", "--bare", root, remote);
	git(root, "remote", "add", "origin", remote);
	const clone = join(home, "clone");
	git(home, "clone", "-q", remote, clone);
	const link = join(home, "alias");
	symlinkSync(linked, link);
	const status = () =>
		[root, linked, clone].map((cwd) => git(cwd, "status", "--porcelain"));
	const before = status();
	vi.stubEnv("GIT_DIR", join(clone, ".git"));
	for (const [cwd, taskRoot] of [
		[root, root],
		[sub, root],
		[linked, linked],
		[link, linked],
		[dir(join(linked, "sub")), linked],
	] as const) {
		expect(await findProject({ cwd })).toEqual({
			project: id,
			git: true,
			profile: join(home, "profile"),
			sharedRoot: root,
			taskRoot,
			catalogDir: join(taskRoot, ".pi/agents"),
			personalFile: join(home, "profile/agent-models/projects", `${id}.json`),
		});
	}
	const alias = join(home, "shared-git");
	symlinkSync(join(root, ".git"), alias);
	const aliased = await findProject({ cwd: linked }, async (cwd, args) =>
		args.includes("--git-common-dir") || args.includes("--absolute-git-dir")
			? `${alias}\n`
			: gitRead(cwd, args),
	);
	expect(aliased).toMatchObject({
		project: id,
		personalFile: join(home, "profile/agent-models/projects", `${id}.json`),
	});
	const second = digest(join(clone, ".git"));
	expect(second).not.toBe(id);
	expect(await findProject({ cwd: clone })).toMatchObject({
		project: second,
		sharedRoot: clone,
	});
	expect(
		await findProject({ cwd: sub, projectRoot: root, catalogDir: sub }),
	).toEqual({ error: "project" });
	expect(status()).toEqual(before);
	expect(existsSync(join(home, "profile"))).toBe(false);
});
test("a registered task must use the registered administrative directory", async () => {
	const linked = repo();
	const admin = git(linked, "rev-parse", "--absolute-git-dir").trim();
	const copy = join(home, "admin-copy");
	cpSync(admin, copy, { recursive: true });
	writeFileSync(join(copy, "commondir"), `${join(root, ".git")}\n`);
	writeFileSync(join(linked, ".git"), `gitdir: ${copy}\n`);
	for (const cwd of [linked, dir(join(linked, "sub"))]) {
		expect(git(cwd, "rev-parse", "--absolute-git-dir").trim()).toBe(copy);
		expect.soft(await findProject({ cwd })).toEqual({ error: "main" });
	}
});
test("two common directory candidates cannot establish project identity", async () => {
	const linked = repo();
	const found = await findProject({ cwd: linked }, (cwd, args) =>
		cwd === linked && args.includes("--git-common-dir")
			? Promise.resolve(`${join(root, ".git")}\n${home}\n`)
			: gitRead(cwd, args),
	);
	expect(found).toEqual({ error: "main" });
});
test("a settings directory cannot shadow an enclosing project", async () => {
	dir(join(root, ".pi/agents"));
	dir(join(sub, ".pi/agent-models.json"));
	const id = digest(root);
	for (const cwd of [sub, dir(join(sub, "nested"))])
		expect(await findProject({ cwd })).toMatchObject({
			taskRoot: root,
			project: id,
			personalFile: join(home, "profile/agent-models/projects", `${id}.json`),
		});
});
test("a non-Git replacement map ignores only a dangling unrelated home link", async () => {
	dir(join(root, ".pi/agents"));
	const link = join(home, ".pi");
	symlinkSync(join(home, "missing"), link);
	for (const cwd of [root, sub])
		expect
			.soft(await findProject({ cwd, suppliedCatalog: true }))
			.toMatchObject({ taskRoot: root });
	rmSync(link);
	symlinkSync(root, link);
	expect(await findProject({ cwd: sub, suppliedCatalog: true })).toEqual({
		error: "project",
	});
});
test("a registered task checkout cannot borrow a sibling's Git directory", async () => {
	const linked = repo(),
		other = join(home, "other");
	git(root, "worktree", "add", "-q", "--detach", other);
	cpSync(join(linked, ".git"), join(other, ".git"));
	for (const cwd of [other, dir(join(other, "sub"))]) {
		expect(git(cwd, "rev-parse", "--show-toplevel").trim()).toBe(other);
		expect.soft(await findProject({ cwd })).toEqual({ error: "main" });
	}
});
test("an explicit Git catalog ignores a dangling default home link with a separate profile", async () => {
	repo();
	symlinkSync(join(home, "missing"), join(home, ".pi"));
	for (const cwd of [root, sub])
		expect(await findProject({ cwd, suppliedCatalog: true })).toMatchObject({
			taskRoot: root,
		});
});
test("a profile must not be a regular file even for an explicit map", async () => {
	repo();
	writeFileSync(join(home, "profile"), "");
	for (const cwd of [root, sub])
		expect(await findProject({ cwd, suppliedCatalog: true })).toEqual({
			error: "project",
		});
});
test("a copied or multiply listed task checkout cannot borrow a project identity", async () => {
	const linked = repo();
	const copy = join(home, "copy");
	cpSync(linked, copy, { recursive: true });
	expect(git(copy, "rev-parse", "--show-toplevel").trim()).toBe(copy);
	for (const cwd of [copy, dir(join(copy, "sub"))]) {
		expect.soft(await findProject({ cwd })).toEqual({ error: "main" });
	}
	const alias = join(home, "duplicate");
	symlinkSync(linked, alias);
	const list = git(linked, "worktree", "list", "--porcelain", "-z");
	const second = list.slice(list.indexOf("\0\0") + 2);
	expect(
		await findProject({ cwd: linked }, async (cwd, args) =>
			args[0] === "worktree"
				? list + second.replace(linked, alias)
				: gitRead(cwd, args),
		),
	).toEqual({ error: "main" });
});
test("an otherwise valid Git task top level must contain cwd", async () => {
	const linked = repo();
	const found = await findProject({ cwd: linked }, async (cwd, args) =>
		cwd === linked && args.includes("--show-toplevel")
			? `${root}\n`
			: gitRead(cwd, args),
	);
	expect(found).toEqual({ error: "main" });
});
test("mount boundary excludes the parent volume for marker and explicit discovery", async () => {
	const mount = dir(join(root, "volume"));
	const child = dir(join(mount, "src"));
	dir(join(root, ".pi/agents"));
	const custom = dir(join(mount, "roles"));
	writeFileSync(
		join(home, "git"),
		`#!/bin/sh
echo "fatal: not a git repository (or any parent up to mount point $HOME/${basename(root)})" >&2
echo 'Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).' >&2
exit 128
`,
		{ mode: 0o755 },
	);
	vi.stubEnv("PATH", home);
	for (const cwd of [mount, child]) {
		expect.soft(await findProject({ cwd })).toEqual({ error: "project" });
		expect
			.soft(await findProject({ cwd, projectRoot: root, catalogDir: custom }))
			.toEqual({ error: "project" });
		expect
			.soft(await findProject({ cwd, projectRoot: mount, catalogDir: custom }))
			.toMatchObject({ project: digest(mount) });
	}
	dir(join(mount, ".pi/agents"));
	for (const cwd of [mount, child])
		expect(await findProject({ cwd })).toMatchObject({
			taskRoot: mount,
			project: digest(mount),
		});
});
vi.mock(import("node:fs/promises"), async (original) => ({
	...(await original()),
}));
test("a filesystem failure reading markers is not a Git failure", async () => {
	dir(join(root, ".pi/agents"));
	dir(join(sub, ".pi/agents"));
	const fs = await import("node:fs/promises");
	const original = fs.lstat;
	const stat = vi
		.spyOn(fs, "lstat")
		.mockImplementation(async (path, ...args) => {
			if (path === join(sub, ".pi"))
				throw Object.assign(Error("access"), { code: "EACCES" });
			return original(path, ...args);
		});
	try {
		expect(await findProject({ cwd: sub })).toEqual({ error: "project" });
	} finally {
		stat.mockRestore();
	}
});
test("a failed file read refuses the entire catalog before authorization", async () => {
	const fs = await import("node:fs/promises");
	const { wire } = await import("../src/startup/wire.js");
	const { readCatalog } = await import("../src/infrastructure/index.js");
	const folder = dir(join(root, ".pi/agents"));
	for (const file of ["a.md", "b.md"])
		writeFileSync(
			join(folder, file),
			"---\nname: architect\ndescription: test\n---",
		);
	const original = fs.readFile;
	const reads = vi
		.spyOn(fs, "readFile")
		.mockImplementation(async (path, options) => {
			if (path === join(folder, "b.md"))
				throw Object.assign(Error("access"), { code: "EACCES" });
			return original(path, options);
		});
	try {
		await expect(readCatalog(folder)).rejects.toMatchObject({ code: "EACCES" });
		const facts = vi.fn(
			mockFacts({
				model: "demo/alpha",
				thinking: "high",
			}),
		);
		const result = await wire(facts).api.resolveLaunch({
			protocolVersion: 1,
			discovery: true,
			cwd: sub,
			user: "demo",
			session: "sample",
			role: "architect",
			assignments: {},
		});
		expect(result).toMatchObject({
			kind: "denied",
			reason: "Catalog read failed",
		});
		expect(result).not.toHaveProperty("actions");
		expect(facts).not.toHaveBeenCalled();
	} finally {
		reads.mockRestore();
	}
});
test("encoded control characters are rejected in profile URLs", async () => {
	dir(join(root, ".pi/agents"));
	for (const encoded of ["%0A", "%09"]) {
		vi.stubEnv("PI_CODING_AGENT_DIR", `file://${home}/profile${encoded}extra`);
		expect(await findProject({ cwd: sub })).toEqual({ error: "project" });
	}
});
test("Git failure, invalid main records and a different common dir never fall back to markers", async () => {
	const linked = repo();
	dir(join(linked, ".pi/agents"));
	const other = dir(join(home, "other"));
	git(other, "init", "-q");
	const list = git(linked, "worktree", "list", "--porcelain", "-z");
	const records = list.slice(0, -2).split("\0\0");
	expect(records).toHaveLength(2);
	for (const result of [
		"",
		list + list,
		list.replace(root, other),
		list.replace(root, linked),
		`${records.toReversed().join("\0\0")}\0\0`,
		list.replace(root, sub),
		list.replace(root, join(home, "gone")),
		null,
	]) {
		const read = async (cwd: string, args: string[]) =>
			args[0] === "worktree" ? result : gitRead(cwd, args);
		expect(await findProject({ cwd: linked }, read)).toEqual({ error: "main" });
	}
	expect(
		await findProject({ cwd: linked }, async () => {
			throw Error("failure");
		}),
	).toEqual({ error: "git" });
	vi.stubEnv("PATH", home);
	expect(await findProject({ cwd: linked })).toEqual({ error: "git" });
});
test("unrelated Git exit 128 cannot authorize fallback even without a .git marker", async () => {
	dir(join(root, ".pi/agents"));
	writeFileSync(
		join(home, "git"),
		"#!/bin/sh\necho 'fatal: cannot read configuration' >&2\nexit 128\n",
		{ mode: 0o755 },
	);
	vi.stubEnv("PATH", home);
	await expect(
		gitRead(sub, ["rev-parse", "--git-common-dir"]),
	).rejects.toMatchObject({
		code: 128,
		stderr: "fatal: cannot read configuration\n",
	});
	expect(await findProject({ cwd: sub })).toEqual({ error: "git" });
});
test("canonical aliases of main are ambiguous but stale unrelated worktrees are harmless", async () => {
	const linked = repo();
	const alias = join(home, "main-alias");
	symlinkSync(root, alias);
	const list = git(linked, "worktree", "list", "--porcelain", "-z");
	const discover = (extra: string) =>
		findProject({ cwd: linked }, async (cwd, args) =>
			args[0] === "worktree"
				? `${list}worktree ${extra}\0HEAD ${git(root, "rev-parse", "HEAD").trim()}\0detached\0\0`
				: gitRead(cwd, args),
		);
	expect(await discover(join(home, "gone"))).toMatchObject({
		sharedRoot: root,
	});
	expect(await discover(alias)).toEqual({ error: "main" });
});
test("a nearer project marker cannot hide a broken Git ancestor", async () => {
	dir(join(root, ".git"));
	dir(join(sub, ".pi/agents"));
	expect(await findProject({ cwd: sub })).toEqual({ error: "git" });
});
test.each(["agents", "settings"])(
	"a sibling profile does not hide a project %s marker or make HOME a project",
	async (marker) => {
		for (const parent of [home, root]) {
			const pi = join(parent, ".pi");
			vi.stubEnv("PI_CODING_AGENT_DIR", dir(join(pi, "agent")));
			if (marker === "agents") dir(join(pi, "agents"));
			else writeFileSync(join(pi, "agent-models.json"), "{}");
			for (const cwd of [root, sub]) {
				const project = await findProject({ cwd });
				if (parent === home) expect(project).toEqual({ error: "project" });
				else
					expect(project).toMatchObject({
						project: digest(root),
						taskRoot: root,
					});
			}
		}
	},
);
test("nearest eligible marker, excluding personal Pi, and explicit paths without markers", async () => {
	dir(join(home, ".pi/agents"));
	const request = { cwd: sub };
	expect(await findProject(request)).toEqual({ error: "project" });
	const catalogDir = dir(join(root, "custom"));
	expect(
		await findProject({ ...request, projectRoot: root, catalogDir }),
	).toMatchObject({
		project: digest(root),
		git: false,
		catalogDir,
		taskRoot: root,
		sharedRoot: root,
	});
	expect(
		await findProject({
			cwd: dir(join(home, "sibling")),
			projectRoot: root,
			catalogDir,
		}),
	).toEqual({ error: "project" });
	const outside = dir(join(home, "sibling", "roles"));
	const alias = join(root, "redirect");
	symlinkSync(outside, alias);
	for (const cwd of [root, sub])
		expect(
			await findProject({ cwd, projectRoot: root, catalogDir: alias }),
		).toEqual({ error: "project" });
	for (const [projectRoot, catalog] of [
		[catalogDir, root],
		[root, home],
		[root, "relative"],
	] as const)
		expect(
			await findProject({ ...request, projectRoot, catalogDir: catalog }),
		).toEqual({ error: "project" });
	dir(join(root, ".pi/agents"));
	expect(await findProject(request)).toMatchObject({ project: digest(root) });
	dir(join(sub, ".pi"));
	writeFileSync(join(sub, ".pi/agent-models.json"), "{}");
	expect(await findProject(request)).toMatchObject({ project: digest(sub) });
	expect(
		await findProject({ ...request, projectRoot: root, catalogDir }),
	).toEqual({ error: "project" });
	vi.stubEnv("PI_CODING_AGENT_DIR", join(sub, ".pi"));
	expect(await findProject(request)).toMatchObject({ project: digest(root) });
	vi.stubEnv("PI_CODING_AGENT_DIR", "");
	expect(await findProject(request)).toMatchObject({
		personalFile: join(
			home,
			".pi/agent/agent-models/projects",
			`${digest(sub)}.json`,
		),
	});
});
test("a marker that is itself the personal profile is skipped, unlike a sibling", async () => {
	dir(join(root, ".pi/agents"));
	vi.stubEnv("PI_CODING_AGENT_DIR", dir(join(sub, ".pi/agents")));
	expect(await findProject({ cwd: sub })).toMatchObject({ taskRoot: root });
	writeFileSync(join(sub, ".pi/agent-models.json"), "{}");
	const catalogDir = dir(join(sub, "custom"));
	for (const cwd of [sub, dir(join(sub, "deeper"))]) {
		// The settings marker qualifies, but the default catalog is personal.
		expect(await findProject({ cwd })).toEqual({ error: "project" });
		expect(
			await findProject({ cwd, projectRoot: sub, catalogDir }),
		).toMatchObject({ taskRoot: sub, project: digest(sub), catalogDir });
	}
});
test("invalid input, broken Git and a catalog symlink outside the root are not projects", async () => {
	expect(await findProject({ cwd: "." })).toEqual({ error: "project" });
	dir(join(root, ".pi"));
	symlinkSync(home, join(root, ".pi/agents"));
	expect(await findProject({ cwd: sub })).toEqual({ error: "project" });
	writeFileSync(join(root, ".git"), "gitdir: broken");
	expect(await findProject({ cwd: sub })).toEqual({ error: "git" });
});

test.each(["agents", "settings", "custom", "git"] as const)(
	"menu and launch use the same Pi profile address before membership checks (%s)",
	async (mode) => {
		const { getAgentDir } = await import("@earendil-works/pi-coding-agent");
		const { createOperations } = await import("../src/application/index.js");
		const { bindMenu } = await import("../src/menu/index.js");
		const { readCatalog } = await import("../src/infrastructure/index.js");
		const linked = mode === "git" ? repo() : undefined;
		const custom =
			mode === "custom"
				? { projectRoot: root, catalogDir: dir(join(root, "other/agents")) }
				: {};
		if (custom.catalogDir)
			writeFileSync(
				join(custom.catalogDir, "helper.md"),
				"---\nname: architect\ndescription: custom only\n---",
			);
		if (mode === "settings")
			writeFileSync(join(dir(join(root, ".pi")), "agent-models.json"), "{}");
		if (mode === "agents" || linked) dir(join(root, ".pi/agents"));
		if (linked) dir(join(linked, ".pi/agents"));
		const id = digest(linked ? join(root, ".git") : root);
		const found = vi.fn((request: Parameters<typeof findProject>[0]) =>
			findProject(request),
		);
		const pair = { model: "demo/alpha", thinking: "low" };
		const ops = createOperations("0.1.0", mockFacts(pair), {
			readRules,
			findProject: found,
			readCatalog,
		});
		const menu = bindMenu(ops);
		const dirs = [
			root,
			sub,
			...(linked ? [linked, dir(join(linked, "sub"))] : []),
		];
		const snapshot = () =>
			dirs.map((cwd) =>
				linked
					? git(cwd, "status", "--porcelain")
					: readdirSync(cwd, { recursive: true, encoding: "utf8" }).map(
							(path) => [
								path,
								statSync(join(cwd, path)).isFile()
									? readFileSync(join(cwd, path), "utf8")
									: null,
							],
						),
			);
		const before = snapshot();
		const decoded = join(home, "Пример профиля");
		const url = pathToFileURL(decoded).href;
		for (const profile of ["~/one", join(home, "two"), url]) {
			vi.stubEnv("PI_CODING_AGENT_DIR", profile);
			if (profile === url) expect(getAgentDir()).toBe(decoded);
			const expected = join(
				getAgentDir(),
				"agent-models/projects",
				`${id}.json`,
			);
			for (const cwd of dirs) {
				const list = {
					...custom,
					cwd,
					protocolVersion: 1,
					discovery: true,
					user: "demo",
					session: "sample",
					assignments: {},
				} as const;
				const view = await menu(list, "en");
				const request = {
					...list,
					role: mode === "custom" ? "architect" : "absent",
				};
				const preview = await ops.preview(request);
				const launch = await ops.resolveLaunch(request);
				if (mode === "custom") {
					const current = {
						model: { value: pair.model, source: "unset" },
						thinking: { value: pair.thinking, source: "unset" },
					};
					expect(view.response).toMatchObject({
						kind: "list",
						groups: [{ name: null, roles: [{ role: "architect", current }] }],
					});
					expect(preview).toMatchObject({
						kind: "preview",
						role: "architect",
						current,
					});
					expect(launch).toMatchObject({
						kind: "allowed",
						role: "architect",
						...current,
						actions: {
							model: { action: "omit" },
							thinking: { action: "omit" },
						},
					});
				} else {
					const denied = {
						kind: "denied",
						reason:
							mode === "settings"
								? "Catalog read failed"
								: "Unknown launch name",
					};
					expect(view.response).toMatchObject(
						mode === "settings"
							? denied
							: { kind: "list", groups: [], conflicts: [], malformed: [] },
					);
					expect(preview).toMatchObject(denied);
					expect(launch).toMatchObject(denied);
					expect(launch).not.toHaveProperty("actions");
				}
				expect(JSON.stringify([view.response, preview, launch])).not.toContain(
					expected,
				);
				expect(found).toHaveBeenCalledTimes(3);
				for (const result of found.mock.results)
					expect(await result.value).toMatchObject({
						project: id,
						personalFile: expected,
					});
				expect(existsSync(getAgentDir())).toBe(false);
				found.mockClear();
			}
		}
		expect(snapshot()).toEqual(before);
	},
	15000,
);

test("canonical profile aliases and malformed profile paths cannot become projects", async () => {
	const personal = dir(join(root, ".pi"));
	dir(join(personal, "agents"));
	const alias = join(home, "profile");
	symlinkSync(personal, alias);
	expect(await findProject({ cwd: sub })).toEqual({ error: "project" });
	for (const value of ["relative/path", "~/bad\nprofile"]) {
		vi.stubEnv("PI_CODING_AGENT_DIR", value);
		expect(await findProject({ cwd: sub })).toEqual({ error: "project" });
	}
});

test("missing or malformed main worktree information refuses both menu and launch before reading task roles", async () => {
	const { createOperations } = await import("../src/application/index.js");
	const { bindMenu } = await import("../src/menu/index.js");
	const linked = repo();
	dir(join(linked, ".pi/agents"));
	const facts = vi.fn(),
		readCatalog = vi.fn();
	const ops = createOperations("0.1.0", facts, {
		readRules,
		readCatalog,
		findProject: (request) =>
			findProject(request, async (cwd, args) =>
				args[0] === "worktree" ? "not a worktree\0\0" : gitRead(cwd, args),
			),
	});
	const list = {
		discovery: true,
		cwd: linked,
		protocolVersion: 1,
		user: "demo",
		session: "sample",
		assignments: {},
	} as const;
	for (const request of [list, { ...list, catalog: { architect: null } }]) {
		const screen = await bindMenu(ops)(request, "ru");
		expect(screen.component(vi.fn(), vi.fn()).render(38).join(" ")).toContain(
			"Не подтверждена основная копия",
		);
		expect(
			await ops.resolveLaunch({ ...request, role: "architect" }),
		).toMatchObject({ kind: "denied", reason: "Main worktree not verified" });
	}
	expect(readCatalog).not.toHaveBeenCalled();
	expect(facts).not.toHaveBeenCalled();
});

test("personal Pi cannot supply a custom role directory, even through a home alias", async () => {
	const agents = dir(join(home, ".pi/agents"));
	const alias = join(root, "alias");
	symlinkSync(home, alias);
	const request = { cwd: sub, projectRoot: home, catalogDir: agents };
	expect(await findProject(request)).toEqual({ error: "project" });
	vi.stubEnv("HOME", alias);
	expect(await findProject({ cwd: sub })).toEqual({ error: "project" });
});

const rulesFile = ".pi/agent-models.rules.json";
const clear = { deniedProviders: [], deniedModels: [] };
const absent = { ...clear, absent: true };
const uncertain = { error: "unreadableRules", cause: "uncertain" };
const blocked = {
	deniedProviders: ["demo"],
	deniedModels: ["other/family/beta"],
};
const unreadable = { error: "unreadableRules" };
const rulesJSON = (rules: object) => JSON.stringify({ version: 1, ...rules });

test.each(["root", "parent"])(
	"readRules cannot confirm absence in a replaced %s",
	async (kind) => {
		const directory = kind === "root" ? root : dir(join(root, ".pi"));
		const missing = kind === "root" ? join(root, ".pi") : join(root, rulesFile);
		const fs = await import("node:fs/promises");
		const original = fs.lstat;
		const swap = vi
			.spyOn(fs, "lstat")
			.mockImplementation(async (path, ...args) => {
				if (path === missing && !existsSync(join(home, "previous"))) {
					renameSync(directory, join(home, "previous"));
					dir(directory);
				}
				return original(path, ...args);
			});
		try {
			expect(await readRules(root)).toEqual(uncertain);
			expect(existsSync(join(home, "previous"))).toBe(true);
		} finally {
			swap.mockRestore();
		}
	},
);

test("readRules refuses a file created on the first ENOENT and reads it on retry", async () => {
	dir(join(root, ".pi"));
	const file = join(root, rulesFile);
	const fs = await import("node:fs/promises");
	const original = fs.lstat;
	const check = vi
		.spyOn(fs, "lstat")
		.mockImplementation(async (path, ...args) => {
			try {
				return await original(path, ...args);
			} catch (error) {
				if (path === file && (error as NodeJS.ErrnoException).code === "ENOENT")
					writeFileSync(file, rulesJSON(blocked));
				throw error;
			}
		});
	try {
		expect(await readRules(root)).toEqual(uncertain);
		expect(await readRules(root)).toEqual(blocked);
	} finally {
		check.mockRestore();
	}
});

test("readRules refuses a parent redirected after resolving the rules path", async () => {
	const pi = dir(join(root, ".pi"));
	const file = join(root, rulesFile);
	const outside = dir(join(home, "outside"));
	writeFileSync(file, rulesJSON(blocked));
	writeFileSync(join(outside, basename(file)), rulesJSON(clear));
	const fs = await import("node:fs/promises");
	const original = fs.realpath;
	const swap = vi
		.spyOn(fs, "realpath")
		.mockImplementation(async (path, ...args) => {
			const resolved = await original(path, ...args);
			if (path === file && !existsSync(join(home, "previous"))) {
				renameSync(pi, join(home, "previous"));
				symlinkSync(outside, pi);
			}
			return resolved;
		});
	try {
		expect(await readRules(root)).toEqual(unreadable);
		expect(realpathSync(pi)).toBe(outside);
	} finally {
		swap.mockRestore();
	}
});

test.each([
	"EACCES",
	"retarget",
	"replace",
	"replace after read",
	"rewrite in place",
])(
	"readRules verifies the original path through the read: %s",
	async (mode) => {
		dir(join(root, ".pi"));
		const file = join(root, rulesFile),
			target = join(sub, "rules");
		writeFileSync(target, rulesJSON(clear).padEnd(rulesJSON(blocked).length));
		if (mode === "rewrite in place") utimesSync(target, 1, 1);
		symlinkSync(target, file);
		const fs = await import("node:fs/promises");
		const original = fs.open;
		const change = vi
			.spyOn(fs, "open")
			.mockImplementationOnce(async (path, flags) => {
				if (mode === "EACCES") throw Object.assign(Error(), { code: mode });
				const handle = await original(path, flags);
				const replace = () => {
					const replaced = mode === "retarget" ? file : target;
					if (mode !== "rewrite in place") rmSync(replaced);
					writeFileSync(replaced, rulesJSON(blocked));
				};
				if (mode === "replace after read" || mode === "rewrite in place") {
					const read = handle.readFile.bind(handle);
					vi.spyOn(handle, "readFile").mockImplementationOnce(async () => {
						const bytes = await read();
						replace();
						return bytes;
					});
				} else replace();
				return handle;
			});
		try {
			expect(await readRules(root)).toEqual(
				mode === "EACCES" ? { ...unreadable, cause: "access" } : unreadable,
			);
			expect(change).toHaveBeenCalledOnce();
			if (mode === "rewrite in place")
				expect(await readRules(root)).toEqual(blocked);
		} finally {
			change.mockRestore();
		}
	},
);

test("readRules requires directories for both the shared root and .pi", async () => {
	const file = join(root, ".pi");
	writeFileSync(file, "");
	expect(await readRules(root)).toEqual(unreadable);
	expect(await readRules(file)).toEqual(unreadable);
});

test("readRules uses only verified main, not the linked copy or current folder", async () => {
	const linked = repo();
	const folders = [root, sub, linked, dir(join(linked, "src"))];
	const check = async (rules: object) => {
		for (const cwd of folders) {
			const project = await findProject({ cwd, suppliedCatalog: true });
			if ("error" in project) throw Error(project.error);
			expect(await readRules(project.sharedRoot)).toEqual(rules);
		}
	};
	await check(absent);
	expect(existsSync(join(root, ".pi"))).toBe(false);
	dir(join(root, ".pi"));
	dir(join(linked, ".pi"));
	writeFileSync(join(root, rulesFile), rulesJSON(blocked));
	await check(blocked);
	writeFileSync(join(linked, rulesFile), rulesJSON(clear));
	await check(blocked);
	writeFileSync(join(root, rulesFile), rulesJSON(clear));
	writeFileSync(join(linked, rulesFile), rulesJSON(blocked));
	await check(clear);
	rmSync(join(root, rulesFile));
	await check(absent);
	expect(existsSync(join(root, rulesFile))).toBe(false);
}, 10000);
test("readRules reports only proven syntax locations and no excerpts", async () => {
	dir(join(root, ".pi"));
	const file = join(root, rulesFile);
	for (const [text, line] of [
		["{", 1],
		['{\n"secret":1,\n}', 3],
	] as const) {
		writeFileSync(file, text);
		expect(await readRules(root)).toEqual({ error: "invalidRules", line });
	}
});
test.each([
	"[]",
	"null",
	'{"version":1,"deniedModels":[]}',
	rulesJSON({ deniedProviders: [] }),
	rulesJSON({ ...clear, deniedModels: "demo/beta" }),
	rulesJSON({ ...clear, deniedModels: [false] }),
	rulesJSON({ ...clear, deniedProviders: ["demo/beta"] }),
	rulesJSON({ ...clear, deniedProviders: [" "] }),
	...[
		"demo",
		"/beta",
		"demo/",
		"demo//beta",
		"demo/beta/",
		"demo/beta:low",
	].map((model) => rulesJSON({ ...clear, deniedModels: [model] })),
	rulesJSON({ ...clear, extra: 1 }),
	rulesJSON({ ...clear, version: 2 }),
	rulesJSON({ ...clear, version: "1" }),
	'{"version":1,"deniedProviders":[],"deniedModels":["demo/beta"],"deniedModels":[]}',
	'{"version":1,"deniedProviders":[],"deniedModels":["demo/beta"],"denied\\u004dodels" :[]}',
	'{"version":2,"version":1,"deniedProviders":[],"deniedModels":[]}',
])("readRules rejects invalid contract %s", async (text) => {
	dir(join(root, ".pi"));
	writeFileSync(join(root, rulesFile), text);
	expect(await readRules(root)).toEqual({ error: "invalidRules" });
});
test("readRules rejects missing roots, inaccessible directories and links outside the root", async () => {
	const pi = join(root, ".pi"),
		file = join(root, rulesFile),
		outside = dir(join(home, "elsewhere"));
	expect(await readRules(join(root, "gone"))).toEqual(unreadable);
	symlinkSync(outside, pi);
	expect(await readRules(root)).toEqual(unreadable);
	rmSync(pi);
	symlinkSync("gone", pi);
	expect(await readRules(root)).toEqual(unreadable);
	rmSync(pi);
	dir(pi);
	const fs = await import("node:fs/promises");
	const stat = vi
		.spyOn(fs, "lstat")
		.mockRejectedValueOnce(Object.assign(Error("private"), { code: "EACCES" }));
	try {
		expect(await readRules(root)).toEqual({ ...unreadable, cause: "access" });
	} finally {
		stat.mockRestore();
	}
	symlinkSync(join(outside, "file"), file);
	expect(await readRules(root)).toEqual(unreadable);
	writeFileSync(join(outside, "file"), rulesJSON(clear));
	expect(await readRules(root)).toEqual(unreadable);
	rmSync(file);
	symlinkSync(join(sub, "file"), file);
	expect(await readRules(root)).toEqual(unreadable);
	writeFileSync(join(sub, "file"), rulesJSON(blocked));
	expect(await readRules(root)).toEqual(blocked);
	rmSync(file);
	dir(file);
	expect(await readRules(root)).toEqual(unreadable);
});
test("readRules refuses a FIFO with no writer without waiting for input", () => {
	dir(join(root, ".pi"));
	execFileSync("mkfifo", [join(root, rulesFile)]);
	// Kill the subprocess on regression: a pending FIFO open can outlive a test timeout.
	const output = execFileSync(
		process.execPath,
		[
			"--input-type=module",
			"--eval",
			`import { readRules } from './dist/infrastructure/index.js';
 console.log(JSON.stringify(await readRules(process.argv[1])));`,
			root,
		],
		{ encoding: "utf8", timeout: 1500, killSignal: "SIGKILL" },
	);
	expect(JSON.parse(output)).toEqual(unreadable);
});

test("readRules refuses a redirected root, invalid UTF-8 and a file replaced between stat and open", async () => {
	const alias = join(home, "alias");
	symlinkSync(root, alias);
	expect(await readRules(alias)).toEqual(unreadable);
	dir(join(root, ".pi"));
	const file = join(root, rulesFile);
	writeFileSync(file, Buffer.from([0xff]));
	expect(await readRules(root)).toEqual({ error: "invalidRules" });
	writeFileSync(file, rulesJSON(blocked));
	const other = join(sub, "replacement");
	writeFileSync(other, rulesJSON(clear));
	const fs = await import("node:fs/promises");
	const open = fs.open;
	const swapped = vi
		.spyOn(fs, "open")
		.mockImplementationOnce((_path, flags) => open(other, flags));
	try {
		expect(await readRules(root)).toEqual(unreadable);
	} finally {
		swapped.mockRestore();
	}
	expect(await readRules(root)).toEqual(blocked);
});

test("viewing valid settings with the profile inside either checkout or Git metadata creates no private files", async () => {
	const linked = repo();
	const main = join(dir(join(root, ".pi")), "agent-models.json");
	const bytes = JSON.stringify({
		version: 1,
		roles: { architect: { model: "demo/alpha", thinking: "high" } },
		groups: {},
	});
	writeFileSync(main, bytes);
	const { wire } = await import("../src/startup/wire.js");
	const app = wire(mockFacts({ model: "demo/alpha", thinking: "high" }));
	const request = {
		protocolVersion: 1 as const,
		discovery: true as const,
		cwd: linked,
		user: "demo",
		session: "sample",
		role: "architect",
		catalog: { architect: null },
		assignments: {},
	};
	for (const parent of [root, linked, join(root, ".git")]) {
		const profile = join(parent, "profile");
		vi.stubEnv("PI_CODING_AGENT_DIR", profile);
		const view = await app.menu(request, "en");
		expect(view.response).toMatchObject({
			current: {
				model: { scope: "project", value: "demo/alpha" },
				thinking: { scope: "project", value: "high" },
			},
		});
		expect(view.component(vi.fn(), vi.fn()).render(80).join("\n")).toContain(
			"Cannot update the local copy",
		);
		expect(await app.api.resolveLaunch(request)).toMatchObject({
			kind: "allowed",
		});
		expect(existsSync(profile)).toBe(false);
		expect(readFileSync(main, "utf8")).toBe(bytes);
	}
});

test("recovery identifies both project files in the main worktree from a linked checkout", async () => {
	const linked = repo();
	dir(join(root, ".pi"));
	writeFileSync(join(root, ".pi/agent-models.json"), "{");
	writeFileSync(join(root, rulesFile), "{");
	const { wire } = await import("../src/startup/wire.js");
	const app = wire();
	for (const cwd of [root, sub, linked, dir(join(linked, "sub"))]) {
		for (const [language, label] of [
			["en", "Main worktree"],
			["ru", "Основная копия"],
		] as const) {
			const view = await app.menu(
				{
					protocolVersion: 2,
					discovery: true,
					cwd,
					user: "demo",
					session: "sample",
					catalog: { architect: null },
					assignments: {},
				},
				language,
			);
			try {
				const frame = view
					.component(vi.fn(), vi.fn(), () => 36)
					.render(104)
					.join("\n");
				const prefix = cwd === root || cwd === sub ? "" : `${label} · `;
				expect(frame).toContain(`${prefix}.pi/agent-models.json`);
				expect(frame).toContain(`${prefix}.pi/agent-models.rules.json`);
				expect(frame).not.toContain(home);
			} finally {
				view.dispose();
			}
		}
	}
});

test("main assignment file alone supplies every checkout; profile copy survives corruption and absence", async () => {
	const linked = repo();
	const main = join(dir(join(root, ".pi")), "agent-models.json");
	const other = join(dir(join(linked, ".pi")), "agent-models.json");
	const bytes = JSON.stringify({
		version: 1,
		groups: {},
		roles: { architect: { model: "demo/alpha", thinking: "high" } },
	});
	writeFileSync(main, bytes);
	writeFileSync(other, bytes.replace("alpha", "beta"));
	const rules = join(root, ".pi/agent-models.rules.json");
	const policy = JSON.stringify({
		version: 1,
		deniedModels: ["demo/beta"],
		deniedProviders: [],
	});
	writeFileSync(rules, policy);
	const id = digest(join(root, ".git"));
	const copy = join(home, "profile/agent-models/shared", `${id}.json`);
	const { wire } = await import("../src/startup/wire.js");
	const app = wire(mockFacts({ model: "demo/alpha", thinking: "high" }));
	const request = {
		protocolVersion: 1 as const,
		discovery: true as const,
		user: "demo",
		session: "sample",
		role: "architect",
		catalog: { architect: null },
		assignments: {},
		cwd: linked,
	};
	for (const cwd of [root, sub, linked, dir(join(linked, "sub"))]) {
		const view = await app.menu({ ...request, cwd }, "en");
		expect(view.response).toMatchObject({
			current: {
				model: { scope: "project", value: "demo/alpha" },
				thinking: { value: "high", scope: "project" },
			},
		});
		expect(readFileSync(copy, "utf8")).toBe(bytes);
		expect(statSync(copy).mode & 0o777).toBe(0o600);
	}
	const empty = JSON.stringify({ version: 1, roles: {}, groups: {} });
	writeFileSync(main, empty);
	const seeded = {
		...request,
		assignments: {
			project: {
				roles: { architect: { model: "demo/beta", thinking: "off" } },
			},
		},
	};
	expect(await app.api.resolveLaunch(seeded)).toMatchObject({
		kind: "allowed",
		model: { source: "unset", scope: null, value: "demo/alpha" },
		thinking: { source: "unset", scope: null, value: "high" },
		actions: { model: { action: "omit" }, thinking: { action: "omit" } },
	});
	expect(readFileSync(copy, "utf8")).toBe(empty);
	writeFileSync(main, bytes);
	await app.menu(request, "en");
	expect(readFileSync(copy, "utf8")).toBe(bytes);
	for (const bad of [
		'{\n"version":1,\n}',
		"{}",
		bytes.replace("high", "bad"),
		bytes.replace("1", "2"),
	]) {
		writeFileSync(main, bad);
		const denied = await app.api.resolveLaunch(request);
		expect(denied).toMatchObject({
			kind: "denied",
			fix: expect.stringContaining(main),
		});
		if (bad.includes("\n"))
			expect(denied).toMatchObject({ fix: expect.stringContaining(":3") });
		expect(readFileSync(copy, "utf8")).toBe(bytes);
		expect(readFileSync(main, "utf8")).toBe(bad);
	}
	rmSync(main);
	expect(await app.api.resolveLaunch(request)).toMatchObject({
		kind: "allowed",
		model: { source: "unset" },
	});
	expect(readFileSync(copy, "utf8")).toBe(bytes);
	expect(readFileSync(other, "utf8")).toBe(bytes.replace("alpha", "beta"));
	expect(readFileSync(rules, "utf8")).toBe(policy);
});

test("lost main checkout after review keeps the linked file and draft intact; valid reads are profile-local", async () => {
	const linked = repo(),
		cwd = dir(join(linked, "sub"));
	const id = digest(join(root, ".git"));
	const main = join(dir(join(root, ".pi")), "agent-models.json");
	const shadow = join(dir(join(linked, ".pi")), "agent-models.json");
	const original = JSON.stringify({
		version: 1,
		groups: {},
		roles: { architect: { model: "demo/alpha", thinking: "high" } },
	});
	const foreign = original.replace("alpha", "beta");
	writeFileSync(main, original);
	writeFileSync(shadow, foreign);
	const copy = (profile: string) =>
		join(home, profile, "agent-models/shared", `${id}.json`);
	const { wire } = await import("../src/startup/wire.js");
	const app = wire(
		async (actions, target) =>
			mockFacts({
				model:
					actions.model.action === "send" ? actions.model.value : "demo/alpha",
				thinking: "high",
			})(actions, target),
		async () => ["demo/beta"],
	);
	const request = {
		protocolVersion: 1 as const,
		discovery: true as const,
		user: "demo",
		session: "sample",
		role: "architect",
		catalog: { architect: null },
		assignments: {},
		cwd,
	};
	const card = (await app.menu(request, "en")).component(vi.fn(), vi.fn());
	const edit = async (...keys: string[]) => {
		for (const key of keys) {
			await card.handleInput(key);
			card.render(200);
		}
		return card.render(200).join("\n");
	};
	expect(
		await edit(
			"\r",
			"p",
			"\x1b[B",
			"\x1b[B",
			"\r",
			"m",
			"beta",
			"\r",
			"s",
			"\r",
		),
	).toContain(main);
	expect(readFileSync(copy("profile"), "utf8")).toBe(original);
	vi.stubEnv("PI_CODING_AGENT_DIR", join(home, "second"));
	const next = original.replace("alpha", "extended");
	writeFileSync(main, next);
	await app.api.preview(request);
	expect(readFileSync(copy("second"), "utf8")).toBe(next);
	expect(readFileSync(copy("profile"), "utf8")).toBe(original);
	vi.stubEnv("PI_CODING_AGENT_DIR", "~/profile");
	const moved = join(home, "moved");
	renameSync(root, moved);
	const refusal = await edit("\r");
	expect(refusal).toMatch(/Git discovery failed|Main worktree not verified/);
	expect(refusal).toContain("Shared project settings");
	expect(refusal).toContain("demo/beta");
	expect(readFileSync(shadow, "utf8")).toBe(foreign);
	card.dispose();
	expect(readFileSync(join(moved, ".pi/agent-models.json"), "utf8")).toBe(next);
});

function concurrentEditor(cwd: string) {
	const child = spawn(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`
 import {wire} from './dist/startup/wire.js';
 const send=value=>process.send(value);
 const app=wire(async(actions,target)=>{
  const model=actions.model.value??'demo/extended';
  return {actions,target,piVersion:'1.10.0',trusted:true,availability:'available',model,
   thinking:actions.thinking.value??'high',supported:model==='demo/extended'?['off','high','max']:['off','high']};
 },async()=>['demo/alpha','demo/beta']);
 const input={protocolVersion:1,discovery:true,cwd:process.argv[1],catalog:{architect:'strong','code-reviewer':'strong'},user:'demo',session:String(process.pid),assignments:{}};
 let panel;
 process.on('message',async({keys,role})=>{
  if(role) panel?.dispose(); if(role) panel=(await app.menu({...input,role},'en')).component(()=>{},()=>{});
  for(const key of keys){await panel.handleInput(key);panel.render(120)}
  send(panel.render(120).map(line=>line.slice(5,-5).trimEnd()).join('\\n'));
 });
 `,
			cwd,
		],
		{
			env: {
				HOME: home,
				PATH: process.env.PATH,
				PI_CODING_AGENT_DIR: "~/profile",
				GIT_CONFIG_NOSYSTEM: "1",
			},
			stdio: ["ignore", "ignore", "inherit", "ipc"],
		},
	);
	const exit = once(child, "exit");
	const reply = async () =>
		(
			await once(child, "message", { signal: AbortSignal.timeout(6000) })
		)[0] as string;
	function press(keys: string[], role?: string) {
		const result = reply();
		child.send({ keys, role });
		return result;
	}
	return {
		press,

		async close() {
			child.kill("SIGKILL");
			await exit;
		},
	};
}

function personalPath() {
	return join(
		home,
		"profile/agent-models/projects",
		`${digest(join(root, ".git"))}.json`,
	);
}

test.each([true, false])(
	"linked process cannot open a second editor, crash=%s",
	async (crash) => {
		const linked = repo();
		const first = concurrentEditor(root);
		const second = concurrentEditor(dir(join(linked, "sub")));
		try {
			expect(
				await first.press(["\r", "m", "beta", "\r"], "architect"),
			).toContain("demo/beta");
			expect(await second.press([], "architect")).toContain(
				"The editor is already open in another session of this project.",
			);
			expect(await first.press(["s", "\r", "\r"])).toContain("Saved ·");
			expect(await second.press(["\r"])).toContain(
				"Close it there and try again.",
			);
			if (crash) await first.close();
			else await first.press(["\x1b", "\x1b"]);
			expect(await second.press(["\r"])).toContain("demo/beta");
			expect(
				JSON.parse(readFileSync(personalPath(), "utf8")).roles.architect,
			).toEqual({ model: "demo/beta" });
		} finally {
			await Promise.all([first.close(), second.close()]);
		}
	},
	15000,
);

function compactProjectBase() {
	// A caller's TMPDIR may already be longer than the entire compact frame.
	for (const name of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(name, undefined);
	const base = realpathSync(mkdtempSync(join(tmpdir(), "名-")));
	onTestFinished(() => rmSync(base, { recursive: true, force: true }));
	vi.stubEnv("HOME", base);
	return base;
}
test.each(["ru", "en"] as const)(
	"%s compact and full summaries distinguish a path space before a wide glyph from frame padding",
	async (lang) => {
		const { wire } = await import("../src/startup/wire.js");
		const pair = { model: "demo/alpha", thinking: "high" };
		const app = wire(mockFacts(pair), async () => [pair.model]);
		const prefix = lang === "ru" ? "Изменится файл: " : "File to change: ";
		const base = compactProjectBase();
		for (const [width, height, room, inset] of [
			[38, 16, 34, 2],
			[104, 36, 94, 5],
		] as const) {
			// Leave exactly one cell before 名, forcing the compact layout at 38 columns.
			const offset = visibleWidth(`${prefix}${base}/`) + 1;
			const n = (width === 38 ? 6 : 1) * room - offset;
			const stem = join(base, "x".repeat(n));
			expect(visibleWidth(prefix + stem) % room).toBe(room - 1);
			const frames: string[] = [];
			for (const space of ["", " ", " ".repeat(room)]) {
				const cwd = dir(`${stem}${space}名`);
				const file = join(cwd, ".pi/agent-models.json");
				writeFileSync(
					join(dir(join(cwd, ".pi/agents")), "architect.md"),
					"---\nname: architect\ndescription: test\n---",
				);
				const panel = (
					await app.menu(
						{
							protocolVersion: 1,
							discovery: true,
							cwd,
							user: "demo",
							session: "sample",
							assignments: {},
						},
						lang,
					)
				).component(vi.fn(), vi.fn(), () => height);
				try {
					for (const key of [
						"\r",
						"p",
						"\x1b[B",
						"\x1b[B",
						"\r",
						"m",
						"alpha",
						"\r",
						"s",
						"\r",
					]) {
						await panel.handleInput(key);
						panel.render(width);
					}
					const rows = panel.render(width);
					frames.push(rows.join("\n"));
					const visible = rows
						.slice(1, -1)
						.map((l) => l.slice(inset, -inset).trimEnd())
						.join("");
					if (space.length === room) {
						expect(visible).toContain(lang === "ru" ? "Увеличьте" : "Enlarge");
						await panel.handleInput("\r");
						expect(existsSync(file)).toBe(false);
						continue;
					}
					expect(visible).toContain(prefix + file);
					expect(visible.includes("→demo/alpha")).toBe(width === 38);
					expect(visible).toContain(
						lang === "ru" ? "› Сохранить изменения" : "› Save changes",
					);
					expect(existsSync(file)).toBe(false);
					await panel.handleInput("\r");
					expect(
						JSON.parse(readFileSync(file, "utf8")).roles.architect,
					).toEqual({ model: pair.model });
				} finally {
					panel.dispose();
				}
			}
			expect(frames[0]).not.toBe(frames[1]);
		}
	},
);
test("a long project read failure keeps its path pageable and allows only a visible Reload at minimum size", async () => {
	const { wire } = await import("../src/startup/wire.js");
	const pair = { model: "demo/alpha", thinking: "high" };
	const app = wire(mockFacts(pair), async () => [pair.model]);
	const cwd = dir(join(home, "a".repeat(200), "b".repeat(200)));
	const file = join(cwd, ".pi/agent-models.json");
	writeFileSync(
		join(dir(join(cwd, ".pi/agents")), "architect.md"),
		"---\nname: architect\ndescription: test\ngroup: strong\n---",
	);
	const panel = (
		await app.menu(
			{
				protocolVersion: 1,
				discovery: true,
				cwd,
				user: "demo",
				session: "sample",
				assignments: {},
			},
			"en",
		)
	).component(vi.fn(), vi.fn(), () => 16);
	const press = async (...keys: string[]) => {
		for (const key of keys) {
			await panel.handleInput(key);
			panel.render(38);
		}
		return panel
			.render(38)
			.slice(1, -1)
			.map((row) => row.slice(2, -2).trimEnd());
	};
	const down = "\x1b[B",
		enter = "\r";
	try {
		await press(
			"\x1b[A",
			enter,
			"p",
			down,
			down,
			enter,
			"\x1b[H",
			down,
			down,
			down,
			enter,
		);
		writeFileSync(file, "{");
		const failed = await press("\x1b", "\x1b");
		expect(failed.join("")).toContain("Invalid project settings JSON");
		expect(failed.join("")).toContain("› Enter Reload");
		const pages = failed.slice(2, 10);
		for (let i = 0; i < 3; i++)
			pages.push(...(await press("\x1b[6~")).slice(10, -1));
		expect(pages.join("")).toContain(file);
		rmSync(file);
		expect(await press(enter)).toEqual(failed);
		const refreshed = await press(enter);
		expect(refreshed.join("")).toContain("› architect");
		expect(refreshed.join("")).not.toContain("Enter Reload");
		expect(existsSync(file)).toBe(false);
	} finally {
		panel.dispose();
	}
});
test("38×16 RU Git: Save and switch receipt does not hide the selected Pi method or winning personal source", async () => {
	repo();
	const { wire } = await import("../src/startup/wire.js");
	const pair = { model: "demo/alpha", thinking: "high" };
	const app = wire(mockFacts(pair), async () => [pair.model]);
	writeFileSync(
		join(dir(join(root, ".pi/agents")), "architect.md"),
		"---\nname: architect\ndescription: test\ngroup: strong\n---",
	);
	let height = 36;
	const panel = (
		await app.menu(
			{
				protocolVersion: 1,
				discovery: true,
				cwd: sub,
				user: "demo",
				session: "sample",
				assignments: {
					personal: { groups: { strong: pair } },
					project: { roles: { architect: { model: "demo/old" } } },
				},
			},
			"ru",
		)
	).component(vi.fn(), vi.fn(), () => height);
	const down = "\x1b[B",
		enter = "\r";
	try {
		for (const key of [
			"\x1b[A",
			enter,
			"p",
			down,
			down,
			enter,
			"m",
			"alpha",
			enter,
			"\x1b[H",
			down,
			down,
			down,
			enter,
			down,
			enter,
			enter,
		]) {
			await panel.handleInput(key);
			panel.render(104);
		}
		expect(panel.render(104).join("")).toContain("Сохранено");
		height = 16;
		expect(panel.render(38).join("")).toContain("› Текущий выбор недоступен");
		await panel.handleInput(down);
		const pi = panel
			.render(38)
			.slice(1, -1)
			.map((l) => l.slice(2, -2).trim())
			.join(" ")
			.replace(/ +/g, " ");
		expect(pi).toContain("Git покажет изменение файла проекта.");
		expect(pi).toContain("› Использовать модель по умолчанию в Pi");
		expect(pi).toContain("Следовать изменениям Pi, независимо от группы");
		expect(pi).toContain("Мои настройки · Группа: strong");
	} finally {
		panel.dispose();
	}
});
test.each([
	["demo/alpha", `strong-${"a".repeat(48)}`],
	["pi", `strong-${"a".repeat(48)}`],
	["pi", "strong"],
] as const)(
	"38×16 RU Git: winning group source stays meaningful at Pi and complete in details (%s, %s)",
	async (model, group) => {
		repo();
		writeFileSync(
			join(dir(join(root, ".pi/agents")), "architect.md"),
			`---\nname: architect\ndescription: test\ngroup: ${group}\n---`,
		);
		const { wire } = await import("../src/startup/wire.js");
		const app = wire(
			mockFacts({ model: "demo/alpha", thinking: "high" }),
			async () => ["demo/alpha"],
		);
		const panel = (
			await app.menu(
				{
					protocolVersion: 1,
					discovery: true,
					cwd: sub,
					user: "demo",
					session: "sample",
					assignments: { personal: { groups: { [group]: { model } } } },
				},
				"ru",
			)
		).component(vi.fn(), vi.fn(), () => 16);
		const press = async (...keys: string[]) => {
			for (const key of keys) {
				await panel.handleInput(key);
				panel.render(38);
			}
			return panel
				.render(38)
				.slice(1, -1)
				.map((row) => row.slice(2, -2).trim());
		};
		try {
			const pi = await press(
				"\r",
				"p",
				"\x1b[B",
				"\x1b[B",
				"\r",
				"m",
				"\x1b[H",
			);
			const selected = pi.join(" ").replace(/ +/g, " ");
			expect(selected).toContain("› Использовать модель по умолчанию в Pi");
			expect(selected).toContain(
				"Следовать изменениям Pi, независимо от группы",
			);
			const source = pi.find((row) => row.includes("Мои настройки · Группа:"));
			expect(source).toMatch(/Группа: st.*…/);
			expect(source?.endsWith(" · Pi")).toBe(model === "pi");
			const pages: string[] = [];
			for (let i = 0; i < 4; i++)
				pages.push(...(await press("\x1b[6~")).slice(-6, -1));
			expect(pages.join("")).toContain(group);
			expect(existsSync(join(root, ".pi/agent-models.json"))).toBe(false);
		} finally {
			panel.dispose();
		}
	},
);
test("38×16 Git: choosing Pi after an unavailable project model keeps the winning personal group visible in Russian", async () => {
	repo();
	writeFileSync(
		join(dir(join(root, ".pi/agents")), "architect.md"),
		"---\nname: architect\ndescription: test\ngroup: strong\n---",
	);
	const { wire } = await import("../src/startup/wire.js");
	const app = wire(
		mockFacts({ model: "demo/alpha", thinking: "high" }),
		async () => ["demo/alpha"],
	);
	const view = await app.menu(
		{
			protocolVersion: 1,
			discovery: true,
			cwd: sub,
			user: "demo",
			session: "sample",
			assignments: {
				personal: { groups: { strong: { model: "demo/alpha" } } },
				project: { roles: { architect: { model: "demo/old" } } },
			},
		},
		"ru",
	);
	const panel = view.component(vi.fn(), vi.fn(), () => 16);
	const press = async (...keys: string[]) => {
		for (const key of keys) {
			await panel.handleInput(key);
			panel.render(38);
		}
		return panel
			.render(38)
			.slice(1, -1)
			.map((row) => row.slice(2, -2).trim())
			.join(" ")
			.replace(/ +/g, " ");
	};
	try {
		const missing = await press("\r", "p", "\x1b[B", "\x1b[B", "\r", "m");
		expect(missing).toContain("› Текущий выбор недоступен");
		const pi = await press("\x1b[B");
		expect(pi).toContain("Git покажет изменение файла проекта.");
		expect(pi).toContain("› Использовать модель по умолчанию в Pi");
		expect(pi).toContain("Мои настройки · Группа: strong");
		expect(existsSync(join(root, ".pi/agent-models.json"))).toBe(false);
	} finally {
		panel.dispose();
	}
});

test.each(["ru", "en"] as const)(
	"%s outside Git, shared changes from root and subdirectory show only the actual project file",
	async (lang) => {
		const { wire } = await import("../src/startup/wire.js");
		const app = wire(
			async (actions, target) =>
				mockFacts({
					model:
						actions.model.action === "send"
							? actions.model.value
							: "demo/alpha",
					thinking: "high",
				})(actions, target),
			async () => ["demo/beta"],
		);
		const ru = lang === "ru";
		root = dir(join(compactProjectBase(), "Git-public repo"));
		sub = dir(join(root, "sub"));
		const file = join(root, ".pi/agent-models.json");
		writeFileSync(
			join(dir(join(root, ".pi/agents")), "architect.md"),
			"---\nname: architect\ndescription: test\n---",
		);
		for (const cwd of [root, sub]) {
			const view = await app.menu(
				{
					protocolVersion: 1,
					discovery: true,
					user: "demo",
					session: "sample",
					cwd,
					assignments: {},
				},
				lang,
			);
			const panel = view.component(vi.fn(), vi.fn(), () => 16);
			const press = async (...keys: string[]) => {
				for (const key of keys) {
					await panel.handleInput(key);
					panel.render(38);
				}
				const rows = panel
					.render(38)
					.slice(1, -1)
					.map((l) => l.slice(2, -2).trimEnd());
				expect(rows.join("").replaceAll(file, "")).not.toMatch(
					/Git|publi|публикац/i,
				);
				return rows;
			};
			const enter = "\r",
				down = "\x1b[B";
			try {
				const hint = ru
					? "Изменится общий файл настроек проекта."
					: "The shared project settings file will change.";
				const prose = (rows: string[]) => rows.join(" ").replace(/ +/g, " ");
				expect(prose(await press(enter, "p", down, down))).toContain(
					ru
						? "Для всех пользователей этого проекта."
						: "For everyone using this project.",
				);
				expect(prose(await press(enter))).toContain(hint);
				expect(prose(await press("m"))).toContain(hint);
				const summary = await press("beta", enter, "s", enter);
				expect(summary.join("")).toContain(
					(ru ? "Изменится файл: " : "File to change: ") + file,
				);
				expect(summary.join("")).toContain(
					ru ? "› Сохранить изменения" : "› Save changes",
				);
				await press("\x1b[6~");
				await panel.handleInput(enter);
				await panel.handleInput(enter);
				expect(existsSync(file)).toBe(false);
				expect(await press()).toEqual(summary);
				await press(enter);
				expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
					version: 1,
					groups: {},
					roles: { architect: { model: "demo/beta" } },
				});
				expect(existsSync(join(sub, ".pi/agent-models.json"))).toBe(false);
			} finally {
				panel.dispose();
				rmSync(file, { force: true });
			}
		}
	},
);

test.each(["ru", "en"] as const)(
	"%s Git project: narrow Pi picker names the overriding personal group for either field",
	async (lang) => {
		const linked = repo();
		const { wire } = await import("../src/startup/wire.js");
		const pair = { model: "demo/alpha", thinking: "high" };
		const app = wire(mockFacts(pair), async () => [pair.model]);
		for (const cwd of [root, linked]) {
			const panel = (
				await app.menu(
					{
						protocolVersion: 1,
						discovery: true,
						user: "demo",
						session: "sample",
						cwd,
						role: "architect",
						catalog: { architect: "strong" },
						assignments: { personal: { groups: { strong: pair } } },
					},
					lang,
				)
			).component(vi.fn(), vi.fn(), () => 16);
			try {
				for (const key of [
					"\r",
					"p",
					"\x1b[B",
					"\x1b[B",
					"\r",
					"m",
					"\x1b[H",
					"\x1b",
					"t",
					"\x1b[H",
				]) {
					await panel.handleInput(key);
					const frame = panel
						.render(38)
						.slice(1, -1)
						.map((l) => l.slice(2, -2).trim())
						.join(" ");
					if (key === "\x1b[H") {
						expect(frame).toContain(
							lang === "ru"
								? "При сохранении Git покажет изменение файла проекта."
								: "Git will show a project file change when you save.",
						);
						expect(frame).toContain(
							lang === "ru"
								? "Следовать изменениям Pi, независимо от группы"
								: "Follow Pi even if the group changes",
						);
						expect(frame).toContain(
							lang === "ru"
								? "Мои настройки · Группа: strong"
								: "Personal · Group: strong",
						);
					}
				}
			} finally {
				panel.dispose();
			}
			expect(existsSync(join(cwd, ".pi/agent-models.json"))).toBe(false);
		}
	},
);

test("shared assignment frames in a linked subdirectory bind the path, affected role and exception before commit", async () => {
	const linked = repo();
	const path = join(dir(join(root, ".pi")), "agent-models.json");
	const old = JSON.stringify({
		version: 1,
		roles: {},
		groups: { strong: { model: "demo/opus", thinking: "high" } },
	});
	writeFileSync(path, old);
	const { wire } = await import("../src/startup/wire.js");
	const app = wire(
		async (actions, target) =>
			mockFacts({
				model:
					actions.model.action === "send"
						? actions.model.value
						: "demo/default",
				thinking: "high",
			})(actions, target),
		async () => ["demo/sonnet"],
	);
	const agents = dir(join(linked, ".pi/agents"));
	for (const name of ["architect", "code-reviewer"])
		writeFileSync(
			join(agents, `${name}.md`),
			`---\nname: ${name}\ndescription: test\ngroup: strong\n---`,
		);
	const data = {
		protocolVersion: 1 as const,
		discovery: true as const,
		user: "demo",
		session: "sample",
		cwd: dir(join(linked, "sub")),
		assignments: {
			personal: { roles: { "code-reviewer": { model: "demo/beta" } } },
		},
	};
	const view = await app.menu(data, "en");
	let height = 27;
	const panel = view.component(vi.fn(), vi.fn(), () => height);
	const press = async (...keys: string[]) => {
		for (const key of keys) {
			await panel.handleInput(key);
			panel.render(83);
		}
		return panel.render(83).join("\n");
	};
	const up = "\x1b[A",
		down = "\x1b[B",
		enter = "\r";
	const indexes = () =>
		[root, linked].map((cwd) => git(cwd, "ls-files", "--stage"));
	const before = indexes();
	expect(await press("arch", up, enter, "p", down, down, enter, "m")).toContain(
		"› Current choice unavailable",
	);
	const summary = await press(enter, "sonnet", enter, "\x1b[F", up, enter);
	expect(summary).toContain("Git: edit ");
	expect(summary).toContain("You now, team when published");
	expect(summary).toContain("1 of 2");
	expect(summary).toMatch(/→ architect/);
	expect(summary).toMatch(/= code-reviewer .*Personal/);
	expect(summary).toContain("Git");
	expect(summary).toContain("published");
	expect(summary.replaceAll(/\s*│\s*\n\s*│\s*/g, "")).toContain(path);
	await press("\x1b[6~");
	await panel.handleInput(enter);
	await panel.handleInput(enter);
	expect(readFileSync(path, "utf8")).toBe(old);
	height = 15;
	await press(enter);
	expect(readFileSync(path, "utf8")).toBe(old);
	height = 27;
	await press();
	await press(enter);
	expect(JSON.parse(readFileSync(path, "utf8")).groups.strong.model).toBe(
		"demo/sonnet",
	);
	panel.dispose();
	expect(indexes()).toEqual(before);
	expect(existsSync(join(linked, ".pi/agent-models.json"))).toBe(false);
});

test.each([
	["ru", false],
	["en", false],
	["ru", true],
	["en", true],
] as const)(
	"compact %s project summary shows all four members, refusing an oversized or lossy path, both fields=%s",
	async (lang, both) => {
		const { storage } = await import("../src/infrastructure/index.js");
		const { wire } = await import("../src/startup/wire.js");
		repo();
		const model = "anthropic/claude-sonnet-4-6";
		const app = wire(
			async (actions, target) =>
				mockFacts({
					model:
						actions.model.action === "send"
							? actions.model.value
							: "demo/alpha",
					thinking:
						actions.thinking.action === "send" ? actions.thinking.value : "low",
				})(actions, target),
			async () => [model],
		);
		dir(join(root, ".pi/agents"));
		const names = [
			"test-supervisor",
			"documentation-expert",
			"plan-consistency-reviewer",
			"plan-dead-zone-reviewer",
		];
		const data = {
			protocolVersion: 1 as const,
			discovery: true as const,
			user: "demo",
			session: "sample",
			cwd: sub,
			catalog: Object.fromEntries(names.map((role) => [role, "cheap"])),
			assignments: {
				personal: {
					roles: {
						"documentation-expert": {
							model: "demo/beta",
							...(both ? { thinking: "off" } : {}),
						},
					},
				},
			},
		};
		const short = "/example/project/.pi/agent-models.json";
		const address = vi.spyOn(storage, "sharedFile");
		const replace = vi.spyOn(storage, "replace").mockResolvedValue("saved");
		const read = vi.spyOn(storage, "read").mockImplementation(async (path) =>
			!path.endsWith("/.pi/agent-models.json")
				? null
				: {
						document: {
							version: 1,
							roles: {},
							groups: { cheap: { model: "demo/alpha", thinking: "low" } },
						},
						raw: "{}",
					},
		);
		const copy = vi.spyOn(storage, "remember").mockResolvedValue(true);
		try {
			for (const path of [
				`/${"x".repeat(800)}/.pi/agent-models.json`,
				`/名${"\u0301".repeat(200)}/.pi/agent-models.json`,
				short,
			]) {
				address.mockReturnValue(path);
				const ui = (await app.menu(data, lang)).component(
					vi.fn(),
					vi.fn(),
					() => 16,
				);
				for (const k of [
					"\x1b[A",
					"\r",
					"p",
					"\x1b[B",
					"\x1b[B",
					"\r",
					"m",
					"sonnet",
					"\r",
					"s",
					"\r",
				]) {
					await ui.handleInput(k);
					ui.render(38);
				}
				const frame = ui
					.render(38)
					.map((l) => l.slice(2, -2).trimEnd())
					.join("");
				if (path === short) {
					expect(frame).toContain(short);
					expect(frame).toContain(lang === "ru" ? "3 из 4" : "3 of 4");
					if (both) {
						expect(frame).toContain(lang === "ru" ? "Модель" : "Model");
						expect(frame).toContain("Thinking");
					}
					for (const role of names)
						expect(frame).toContain(
							(role === "documentation-expert" ? "= " : "→ ") + role,
						);
					expect(frame).toContain(lang === "ru" ? "Мои настройки" : "Personal");
					expect(frame).toContain("Git");
					expect(frame).toContain(
						lang === "ru" ? "после публикации" : "when published",
					);
				} else expect(frame).toContain(lang === "ru" ? "Увеличьте" : "Enlarge");
				await ui.handleInput("\r");
				ui.dispose();
				expect(replace).toHaveBeenCalledTimes(path === short ? 1 : 0);
			}
		} finally {
			address.mockRestore();
			replace.mockRestore();
			read.mockRestore();
			copy.mockRestore();
		}
	},
);

test("one application process shares ownership across worktrees but not independent projects", async () => {
	const linked = repo();
	const nested = dir(join(linked, "sub"));
	const other = dir(join(home, "separate"));
	dir(join(other, ".pi/agents"));
	const { wire } = await import("../src/startup/wire.js");
	const { storage } = await import("../src/infrastructure/index.js");
	const app = wire(
		mockFacts({ model: "demo/alpha", thinking: "high" }),
		async () => ["demo/alpha"],
	);
	const request = {
		protocolVersion: 1,
		discovery: true,
		cwd: root,
		catalog: { architect: "strong" },
		user: "demo",
		session: "one",
		assignments: {},
	} as const;
	const first = await app.menu(request, "en");
	const second = await app.menu(
		{ ...request, cwd: nested, session: "two" },
		"en",
	);
	const independent = await app.menu({ ...request, cwd: other }, "en");
	try {
		expect(first.response.kind).toBe("list");
		expect(second.response).toMatchObject({
			kind: "denied",
			reason: "Project editor busy",
		});
		expect(independent.response.kind).toBe("list");
		const location = await findProject({ cwd: nested });
		if ("error" in location) throw Error();
		expect(await storage.lock(location, async () => true)).toBe(true);
		expect(
			await app.api.resolveLaunch({
				...request,
				cwd: nested,
				role: "architect",
			}),
		).toMatchObject({ kind: "allowed" });
		first.dispose();
		const next = await app.menu(
			{ ...request, cwd: nested, session: "two" },
			"en",
		);
		try {
			expect(next.response.kind).toBe("list");
		} finally {
			next.dispose();
		}
	} finally {
		first.dispose();
		second.dispose();
		independent.dispose();
	}
});

test("browsing declared launch names is profile and project local and only refreshes a private validated copy", async () => {
	repo();
	const { wire } = await import("../src/startup/wire.js");
	const alternate = dir(join(home, "second"));
	const original = root;
	git(alternate, "init", "-q", "-b", "primary");
	for (const project of [original, alternate]) {
		const agents = dir(join(project, ".pi/agents"));
		writeFileSync(
			join(agents, "different-file.md"),
			"---\nname: architect\ndescription: test\ngroup: strong\n---",
		);
		const model = project === original ? "demo/alpha" : "demo/beta";
		const path = join(project, ".pi/agent-models.json");
		const shared = JSON.stringify({
			version: 1,
			roles: {},
			groups: { strong: { model, thinking: "high" } },
		});
		writeFileSync(path, shared);
		const status = () =>
			git(project, "status", "--porcelain", "--untracked-files=all");
		const before = status();
		for (const name of ["profile", "other"]) {
			const settings = dir(join(home, name, "agent-models"));
			vi.stubEnv("PI_CODING_AGENT_DIR", join(home, name));
			const id = digest(join(project, ".git")) + ".json";
			const personal = join(dir(join(settings, "projects")), id);
			const language = join(settings, "settings.json");
			const override = name === "profile" && project === original;
			const thinking = override ? "off" : "high";
			if (override) {
				writeFileSync(
					personal,
					JSON.stringify({
						version: 1,
						roles: { architect: { thinking } },
						groups: {},
					}),
				);
				writeFileSync(language, '{"version":1,"language":"en"}\n');
			}
			const bytes = () =>
				[path, personal, language].map((p) =>
					existsSync(p) ? readFileSync(p) : null,
				);
			const snapshot = bytes();
			const app = wire(
				(actions, target) =>
					mockFacts({
						model:
							actions.model.action === "send"
								? actions.model.value
								: "demo/default",
						thinking:
							actions.thinking.action === "send"
								? actions.thinking.value
								: "low",
					})(actions, target),
				async () => [model],
			);
			for (const cwd of [project, dir(join(project, "sub"))]) {
				const view = await app.menu(
					{
						protocolVersion: 1,
						discovery: true,
						cwd,
						user: "demo",
						session: "sample",
						assignments: {},
					},
					"en",
				);
				const panel = view.component(vi.fn(), vi.fn());
				try {
					const first = panel.render(104);
					expect(first.join("")).toMatch(
						new RegExp(`›   architect +${model} +${thinking}`),
					);
					const at = first.findIndex((line) => line.includes("›   architect"));
					expect(at).toBeGreaterThan(0);
					expect(first[at + 1]?.split("│")[1]?.trim().split(/ {2,}/)).toEqual([
						"Project · strong",
						override ? "My settings" : "Project · strong",
					]);
					expect(first.join("")).not.toContain("different-file");
					for (const key of [
						"\r",
						"\x1b",
						"\t",
						"\x1b[B",
						"\r",
						"\x1b",
						"\x1b",
					]) {
						await panel.handleInput(key);
						panel.render(104);
					}
					expect(panel.render(104)).toEqual(first);
				} finally {
					panel.dispose();
				}
				expect(bytes()).toEqual(snapshot);
				expect(status()).toBe(before);
				const copy = join(settings, "shared", id);
				expect(readFileSync(copy, "utf8")).toBe(shared);
				expect(statSync(copy).mode & 0o777).toBe(0o600);
			}
		}
	}
}, 15000);

test("rules replaced during a read or appearing during absence checks block both live sessions on launch and retry", async () => {
	const { createLiveSession } = await import("../src/application/index.js");
	const { wire } = await import("../src/startup/wire.js");
	const fs = await import("node:fs/promises");
	const file = join(root, rulesFile);
	dir(join(root, ".pi/agents"));
	const project = await findProject({ cwd: sub });
	if ("error" in project) throw Error(project.error);
	const pair = { model: "demo/alpha", thinking: "high" };
	const layer = { roles: { architect: pair } };
	const clients = [root, sub].map((cwd, index) => {
		const live = createLiveSession();
		if (index) live.replace(project, 0, layer);
		const input = {
			protocolVersion: 2 as const,
			discovery: true as const,
			cwd,
			role: "architect",
			session: "sample",
			user: "demo",
			catalog: { architect: null },
			assignments: { personal: layer },
		};
		return {
			live,
			input,
			app: wire(mockFacts(pair), undefined, live),
			scope: index ? "session" : "personal",
		};
	});
	const raw = rulesJSON(clear);
	writeFileSync(file, raw);
	for (const { app, input } of clients)
		expect(await app.api.resolveLaunch(input)).toMatchObject({
			kind: "allowed",
		});
	const { open, lstat } = fs;
	const replace = vi
		.spyOn(fs, "open")
		.mockImplementation(async (path, flags, mode) => {
			const handle = await open(path, flags, mode);
			if (path === file) {
				const read = handle.readFile.bind(handle);
				vi.spyOn(handle, "readFile").mockImplementationOnce(async () => {
					const bytes = await read();
					writeFileSync(`${file}.new`, raw);
					renameSync(`${file}.new`, file);
					return bytes;
				});
			}
			return handle;
		});
	const appear = vi
		.spyOn(fs, "lstat")
		.mockImplementation(async (path, ...args) => {
			try {
				return await lstat(path, ...args);
			} catch (error) {
				if (path === file) writeFileSync(file, raw);
				throw error;
			}
		});
	try {
		for (const absence of [false, true])
			for (const { app, input, scope } of clients) {
				for (let attempt = 0; attempt < 2; attempt++) {
					if (absence) rmSync(file);
					const answer = await app.api.resolveLaunch(input);
					expect(answer).toMatchObject({
						kind: "denied",
						reason: expect.stringContaining("Cannot read project rules"),
						model: { value: pair.model, scope },
						thinking: { value: pair.thinking, scope },
					});
					expect(answer).not.toHaveProperty("actions");
					const snapshot = await app.sessionOverlay(input);
					if (snapshot.kind === "denied") throw Error(snapshot.reason);
					if (absence) rmSync(file);
					const output: string[] = [];
					expect(
						await app.connectedCli(snapshot.value)(
							["resolve-launch"],
							(async function* () {
								yield JSON.stringify(input);
							})(),
							(line) => output.push(line),
							vi.fn(),
						),
					).toBe(1);
					expect(output).toEqual([`${JSON.stringify(answer)}\n`]);
				}
			}
	} finally {
		replace.mockRestore();
		appear.mockRestore();
		for (const { live } of clients) live.shutdown();
	}
});

test("shared recovery menu data and private copies stay local to the profile and project across process restarts", async () => {
	const { wire } = await import("../src/startup/wire.js");
	const { default: fixture } = await import("./fixtures/shared-recovery.json", {
		with: { type: "json" },
	});
	const linked = repo(),
		cwd = dir(join(linked, "src"));
	const id = digest(join(root, ".git"));
	const file = join(dir(join(root, ".pi")), "agent-models.json");
	const valid = JSON.stringify(fixture.project);
	const broken = '{\n"version":1,\n}';
	writeFileSync(file, valid);
	writeFileSync(
		join(root, ".pi/agent-models.rules.json"),
		JSON.stringify(fixture.rules),
	);
	const profile = join(home, "profile", "agent-models");
	const personal = join(dir(join(profile, "projects")), `${id}.json`);
	const permanent = JSON.stringify(fixture.personal);
	writeFileSync(personal, permanent);
	const copy = join(profile, "shared", `${id}.json`);
	const status = () =>
		[root, linked].map((tree) =>
			git(tree, "status", "--porcelain", "--ignored"),
		);
	const before = status();
	const request = {
		protocolVersion: 2 as const,
		discovery: true as const,
		cwd,
		user: "demo",
		session: "sample",
		catalog: { architect: "strong", "code-reviewer": "strong" },
		assignments: {},
	};
	const app = wire();
	const view = async (location: string) => {
		const menu = await app.menu({ ...request, cwd: location }, "en");
		try {
			return menu.response;
		} finally {
			menu.dispose();
		}
	};
	const preview = (location: string, profileName = "profile") =>
		JSON.parse(
			execFileSync(
				process.execPath,
				[resolve("dist/startup/bin.js"), "preview"],
				{
					cwd: location,
					env: {
						HOME: home,
						PATH: process.env.PATH,
						PI_CODING_AGENT_DIR: join(home, profileName),
					},
					input: JSON.stringify({
						...request,
						cwd: location,
						role: "architect",
					}),
					encoding: "utf8",
				},
			),
		);
	expect(preview(cwd).current.activePreset).toMatchObject({
		kind: "named",
		id: "review",
	});
	expect(readFileSync(copy, "utf8")).toBe(valid);
	expect(statSync(copy).mode & 0o777).toBe(0o600);
	const newer = valid.replace("high", "medium");
	writeFileSync(file, newer);
	expect(await view(root)).not.toHaveProperty("fileNotice");
	expect(readFileSync(copy, "utf8")).toBe(newer);
	writeFileSync(file, broken);
	expect(preview(sub).current.model).toMatchObject({
		scope: "personal",
		preset: "named",
	});
	expect(preview(linked, "other").current.reason).toContain(
		"Invalid project settings JSON",
	);
	expect(
		existsSync(join(home, "other/agent-models/shared", `${id}.json`)),
	).toBe(false);
	const notice = { code: "invalidShared", address: `${file}:3` };
	expect(await view(cwd)).toMatchObject({
		kind: "list",
		linkedWorktree: true,
		fileNotice: notice,
		suspendedRoles: [],
		rulesStatus: "loaded",
	});
	writeFileSync(
		personal,
		JSON.stringify({ ...fixture.personal, permanent: null }),
	);
	expect(await view(root)).toMatchObject({
		fileNotice: notice,
		suspendedRoles: ["architect", "code-reviewer"],
	});
	expect(readFileSync(copy, "utf8")).toBe(newer);
	expect(readFileSync(file, "utf8")).toBe(broken);
	writeFileSync(file, valid);
	writeFileSync(personal, permanent);
	expect(await view(sub)).not.toHaveProperty("fileNotice");
	expect(readFileSync(copy, "utf8")).toBe(valid);
	expect(readFileSync(personal, "utf8")).toBe(permanent);
	expect(status()).toEqual(before);
	const clone = join(home, "clone");
	git(home, "clone", "-q", root, clone);
	writeFileSync(join(dir(join(clone, ".pi")), "agent-models.json"), newer);
	preview(clone);
	expect(
		readFileSync(
			join(profile, "shared", `${digest(join(clone, ".git"))}.json`),
			"utf8",
		),
	).toBe(newer);
	expect(readFileSync(copy, "utf8")).toBe(valid);
});
