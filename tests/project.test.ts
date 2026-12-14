import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { findProject, gitRead } from "../src/infrastructure/index.js";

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
		const facts = vi.fn(async () => ({
			model: "demo/alpha",
			thinking: "high",
		}));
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
		const ops = createOperations("0.1.0", async () => pair, {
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
		expect(screen.component(vi.fn(), vi.fn()).render(38)).toContain(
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
