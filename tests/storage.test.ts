import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import {
	chmodSync,
	constants,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import {
	changePreset,
	fileRevision,
	type LibraryDocument,
	ownership,
	type PresetChange,
	type Project,
	readSettings,
} from "../src/application/index.js";
import {
	checkMutation,
	findProject,
	storage,
} from "../src/infrastructure/index.js";

let home: string, project: Project, file: string;
const data = {
	roles: { architect: { thinking: "high" } },
	groups: {},
	version: 1 as const,
};
const raw = `${JSON.stringify(data, null, 2)}\n`;
beforeEach(async () => {
	home = realpathSync(mkdtempSync(join(tmpdir(), "store-")));
	vi.stubEnv("HOME", home);
	vi.stubEnv("PI_CODING_AGENT_DIR", join(home, "profile"));
	const cwd = join(home, "root");
	mkdirSync(join(cwd, ".pi/agents"), { recursive: true });
	const found = await findProject({ cwd });
	if ("error" in found) throw Error(found.error);
	project = found;
	file = found.personalFile;
});
afterEach(() => {
	vi.unstubAllEnvs();
	rmSync(home, { recursive: true, force: true });
});
test("personal recovery rechecks both versions, preserves the backup and respects live readers", async () => {
	mkdirSync(dirname(file), { recursive: true });
	const copy = file + ".bak";
	const damaged = Buffer.from([255, 0]);
	writeFileSync(file, damaged);
	expect(await storage.inspectRecovery?.(project)).toBeNull();
	writeFileSync(copy, raw);
	const plan = await storage.inspectRecovery?.(project);
	if (!plan) throw Error();
	const run = () =>
		storage.lock(project, () =>
			plan.restore({
				active: () => true,
				begin: () => true,
				published: vi.fn(),
			}),
		);
	if (!storage.holdLibrary) throw Error();
	const first = await storage.holdLibrary(project);
	const second = await storage.holdLibrary(project);
	first();
	expect(await run()).toBe("locked");
	const other = {
		...project,
		personalFile: join(home, "second", "projects", "other.json"),
	};
	mkdirSync(dirname(other.personalFile), { recursive: true });
	writeFileSync(other.personalFile, damaged);
	writeFileSync(other.personalFile + ".bak", raw);
	const independent = await storage.inspectRecovery?.(other);
	if (!independent) throw Error();
	expect(
		await storage.lock(other, () =>
			independent.restore({
				active: () => true,
				begin: () => true,
				published: vi.fn(),
			}),
		),
	).toBe("saved");
	second();
	writeFileSync(copy, "{}");
	expect(await run()).toBe("changed");
	writeFileSync(copy, raw);
	writeFileSync(file, "{}");
	expect(await run()).toBe("changed");
	writeFileSync(file, damaged);
	chmodSync(file, 0o400);
	expect(await run()).toBe("permission");
	chmodSync(file, 0o600);
	expect(await run()).toBe("saved");
	expect(readFileSync(file, "utf8")).toBe(raw);
	expect(readFileSync(copy, "utf8")).toBe(raw);
});

test("only absence seeds personal settings; preserve exact previous bytes and refuse stale replacement", async () => {
	expect(await storage.read(file)).toBeNull();
	const change = (old: string | null) =>
		storage.lock(project, () => storage.replace(project, old, data));
	expect(await change(null)).toBe("saved");
	expect(existsSync(`${file}.bak`)).toBe(false);
	writeFileSync(file, raw);
	expect(await change(null)).toBe("changed");
	expect(await change(raw)).toBe("saved");
	expect(readFileSync(`${file}.bak`, "utf8")).toBe(raw);
	expect(await storage.read(file)).toMatchObject({
		document: data,
	});
});
test("writes neither personal nor service files into a Git checkout", async () => {
	execFileSync("git", ["init", "-q", home]);
	await expect(
		storage.lock(project, () => storage.replace(project, null, data)),
	).resolves.toBe("unsafeLocation");
	expect(existsSync(project.profile)).toBe(false);
	expect(existsSync(join(home, ".pi"))).toBe(false);
});
test("folder, target and backup permissions are independent, no truncation or redirected backup", async () => {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, raw);
	writeFileSync(`${file}.bak`, "previous");
	const save = () =>
		storage.lock(project, () => storage.replace(project, raw, data));
	for (const path of [dirname(file), file, `${file}.bak`]) {
		chmodSync(path, 0o500);
		try {
			expect(await save()).toBe(
				path === `${file}.bak` ? "backupFailed" : "permission",
			);
		} finally {
			chmodSync(path, 0o700);
		}
		expect(readFileSync(file, "utf8")).toBe(raw);
		expect(readFileSync(`${file}.bak`, "utf8")).toBe("previous");
	}
	rmSync(`${file}.bak`);
	symlinkSync(file, `${file}.bak`);
	expect(await save()).toBe("backupFailed");
	expect(readFileSync(file, "utf8")).toBe(raw);
});

test("corrupt encodings and duplicate escaped keys are not absence; never follow redirected folders or files", async () => {
	mkdirSync(dirname(file), { recursive: true });
	for (const source of [
		"{",
		'{"roles":{},"r\\u006fles":{}}',
		Buffer.from([255]),
	]) {
		writeFileSync(file, source);
		expect(await storage.read(file)).toEqual(
			source === "{"
				? { error: "invalidJson", line: 1 }
				: { error: "invalidJson" },
		);
	}
	rmSync(file);
	symlinkSync(join(home, "unknown"), file);
	expect(await storage.read(file)).toEqual({ error: "unreadable" });
	rmSync(dirname(file), { recursive: true });
	symlinkSync(home, dirname(file));
	expect(await storage.read(file)).toEqual({ error: "unreadable" });
	expect(await storage.lock(project, async () => {})).toBe("unsafeLocation");
});
test("a broken repository above a separate profile is not a safe location", async () => {
	mkdirSync(project.profile);
	writeFileSync(join(project.profile, ".git"), "gitdir: broken");
	expect(await storage.lock(project, async () => {})).toBe("unsafeLocation");
	expect(existsSync(dirname(file))).toBe(false);
});
test("a changed on-disk revision is detected before rotating the backup", async () => {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, raw);
	writeFileSync(`${file}.bak`, "previous");
	expect(
		await storage.lock(project, () => storage.replace(project, "stale", data)),
	).toBe("changed");
	expect(readFileSync(file, "utf8")).toBe(raw);
	expect(readFileSync(`${file}.bak`, "utf8")).toBe("previous");
});

async function pendingSave(cwd: string, shared: boolean) {
	const { wire } = await import("../src/startup/wire.js");
	const { mockFacts } = await import("./facts.js");
	const app = wire(
		async (actions, target) =>
			mockFacts({
				model: "demo/alpha",
				thinking:
					actions.thinking.action === "send" ? actions.thinking.value : "low",
			})(actions, target),
		async () => [],
	);
	const panel = (
		await app.menu(
			{
				protocolVersion: 1,
				discovery: true,
				cwd,
				user: "demo",
				session: "retry",
				catalog: { architect: "strong" },
				role: "architect",
				assignments: {},
			},
			"en",
		)
	).component(vi.fn(), vi.fn());
	const press = async (...keys: string[]) => {
		for (const key of keys) {
			await panel.handleInput(key);
			panel.render(120);
		}
		return panel.render(120).join("\n");
	};
	const draft = shared
		? await press(
				"\r",
				"p",
				"\x1b[B",
				"\x1b[B",
				"\r",
				"t",
				"\x1b[H",
				"\x1b[B",
				"\x1b[B",
				"\r",
				"s",
				"\r",
			)
		: await press("g", "u", "\r", "m", "\x1b[H", "\r", "s", "\r");
	if (!shared) expect(draft).toContain("In this scope · Model: Follow Pi");
	expect(draft).toContain("› Save changes");
	return async (installed: boolean) => {
		const writes = vi.spyOn(storage, "replace");
		try {
			expect(await press("\r")).toContain(
				installed ? "The file has changed." : "Saved ·",
			);
			expect(writes).toHaveBeenCalledTimes(installed ? 0 : 1);
		} finally {
			writes.mockRestore();
			panel.dispose();
		}
	};
}

test.each(["backup", "install", "acknowledge"])(
	"process death at %s: lock is exclusive, then reusable; both versions remain whole",
	async (point) => {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, raw);
		const previous = JSON.stringify({ version: 1, roles: {}, groups: {} });
		writeFileSync(`${file}.bak`, previous);
		const retry = await pendingSave(project.taskRoot, false);
		const child = spawn(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
 import fs from 'node:fs/promises';
 import {syncBuiltinESMExports} from 'node:module';
 const [project,point]=JSON.parse(process.argv[1]);
 const {personalFile:file}=project;
 const rename=fs.rename;
 function pause(){process.send('paused');return new Promise(()=>{});}
 fs.rename=async(a,b)=>{
  if(point==='backup'&&b===file+'.bak'||point==='install'&&b===file)return pause();
  await rename(a,b);
  if(point==='acknowledge'&&b===file)return pause();
 };
 syncBuiltinESMExports();
 const {storage}=await import('./dist/infrastructure/index.js');
 const old=await fs.readFile(file,'utf8');
 setTimeout(()=>process.exit(2),10000);
 await storage.lock(project,()=>storage.replace(project,old,{version:1,roles:{},groups:{strong:{model:'pi'}}}));
 `,
				JSON.stringify([project, point]),
			],
			{
				stdio: ["ignore", "ignore", "inherit", "ipc"],
				env: { PATH: process.env.PATH, HOME: home },
			},
		);
		const exited = once(child, "exit");
		try {
			await once(child, "message", { signal: AbortSignal.timeout(5000) });
			expect(await storage.lock(project, async () => {})).toBe("locked");
		} finally {
			child.kill("SIGKILL");
			await exited;
		}
		const read = await storage.lock(project, () => storage.read(file));
		if (point === "acknowledge")
			expect(read).toMatchObject({
				document: {
					version: 1,
					roles: {},
					groups: { strong: { model: "pi" } },
				},
			});
		else expect(read).toMatchObject({ raw });
		expect(readFileSync(`${file}.bak`, "utf8")).toBe(
			point === "backup" ? previous : raw,
		);
		await retry(point === "acknowledge");
		expect(readFileSync(`${file}.bak`, "utf8")).toBe(raw);
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
			version: 1,
			roles: {},
			groups: { strong: { model: "pi" } },
		});
	},
	12000,
);

vi.mock(import("node:fs/promises"), async (original) => ({
	...(await original()),
}));
test("a file replaced mid-read is not an authoritative snapshot", async () => {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, raw);
	const fs = await import("node:fs/promises");
	const open = fs.open;
	const swap = vi
		.spyOn(fs, "open")
		.mockImplementationOnce(async (path, flags) => {
			const handle = await open(path, flags);
			rmSync(file);
			writeFileSync(file, "{}");
			return handle;
		});
	try {
		expect(await storage.read(file)).toEqual({ error: "changed" });
	} finally {
		swap.mockRestore();
	}
});
test("a short backup cannot replace either complete version; a failed check releases the lock", async () => {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, raw);
	writeFileSync(`${file}.bak`, "previous");
	const fs = await import("node:fs/promises");
	const read = fs.readFile;
	const truncate = vi
		.spyOn(fs, "readFile")
		.mockImplementationOnce(read)
		.mockResolvedValueOnce(Buffer.from("{"));
	const save = () =>
		storage.lock(project, () => storage.replace(project, raw, data));
	try {
		expect(await save()).toBe("backupFailed");
		expect(truncate).toHaveBeenCalledTimes(2);
	} finally {
		truncate.mockRestore();
	}
	expect(readFileSync(file, "utf8")).toBe(raw);
	expect(readFileSync(`${file}.bak`, "utf8")).toBe("previous");
	expect(await save()).toBe("saved");
});

test("safe profile does not permit a lock directory inside a different repository", async () => {
	const pi = join(home, ".pi");
	execFileSync("git", ["init", "-q", pi]);
	expect(await storage.lock(project, async () => {})).toBe("unsafeLocation");
	expect(await storage.acquireEditor(project)).toBe("unsafeLocation");
	expect(existsSync(join(pi, "agent-models-locks"))).toBe(false);
	expect(existsSync(project.profile)).toBe(false);
	writeFileSync(storage.sharedFile(project), raw);
	expect(await storage.remember(project, raw)).toBe(false);
	expect(existsSync(join(pi, "agent-models-locks"))).toBe(false);
});

test.each([1, 2, 3])(
	"unstable save read %i is retryable but a stable different revision refuses replacement",
	async (point) => {
		const { createOperations } = await import("../src/application/index.js");
		const { mockFacts } = await import("./facts.js");
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, raw);
		const api = createOperations(
			"0.1.0",
			async (actions, target) =>
				mockFacts({
					model:
						actions.model.action === "send"
							? actions.model.value
							: "demo/alpha",
					thinking:
						actions.thinking.action === "send" ? actions.thinking.value : "off",
				})(actions, target),
			{
				findProject: async () => project,
				readRules: async () => ({ deniedModels: [], deniedProviders: [] }),
				readCatalog: async () => ({ entries: [], malformed: [] }),
			},
			storage,
			async () => ["demo/beta"],
		);
		const request = {
			protocolVersion: 1 as const,
			project: "demo",
			user: "demo",
			session: "session",
			cwd: project.taskRoot,
			catalog: { architect: null },
			assignments: {},
		};
		const owner = await api.begin?.(request);
		if (!owner || "kind" in owner) throw Error();
		const card = await owner.open(request, { role: "architect" });
		if ("kind" in card) throw Error();
		const draft = await card.edit({ field: "model", value: "demo/beta" });
		const fs = await import("node:fs/promises");
		const open = fs.open;
		let reads = 0;
		const next = JSON.stringify({
			version: 1,
			groups: {},
			roles: { architect: { thinking: "off" } },
		});
		const swapped = vi
			.spyOn(fs, "open")
			.mockImplementation(async (path, flags, mode) => {
				const handle = await open(path, flags, mode);
				if (
					path === file &&
					typeof flags === "number" &&
					!(flags & constants.O_WRONLY) &&
					++reads === point
				) {
					rmSync(file);
					writeFileSync(file, next);
				}
				return handle;
			});
		const lock = vi.spyOn(storage, "lock");
		try {
			expect(await draft.save()).toBe(
				point === 1 ? "unstablePersonal" : "unstable",
			);
			expect(lock).toHaveBeenCalledTimes(1);
			expect(reads).toBe(point);
			expect(await draft.save()).toBe("changed");
			expect(readFileSync(file, "utf8")).toBe(next);
			writeFileSync(file, raw);
			expect(await draft.save()).toBe("saved");
		} finally {
			owner.close();
			swapped.mockRestore();
			lock.mockRestore();
		}
		expect(readFileSync(`${file}.bak`, "utf8")).toBe(raw);
		expect(JSON.parse(readFileSync(file, "utf8")).roles.architect).toEqual({
			model: "demo/beta",
			thinking: "high",
		});
	},
);
test.each(["project", "personal"] as const)(
	"%s replacement detects an edit during the last permission check",
	async (scope) => {
		const path = scope === "project" ? storage.sharedFile(project) : file;
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, raw);
		const external = raw.replace("high", "off");
		const fs = await import("node:fs/promises");
		const open = fs.open;
		let checks = 0;
		const edit = vi
			.spyOn(fs, "open")
			.mockImplementation(async (name, flags, mode) => {
				const handle = await open(name, flags, mode);
				if (
					name === path &&
					typeof flags === "number" &&
					flags & constants.O_WRONLY &&
					++checks === 2
				)
					writeFileSync(path, external);
				return handle;
			});
		try {
			const result = await storage.lock(project, () =>
				storage.replace(project, raw, data, scope),
			);
			expect(checks).toBe(2);
			expect(result).toBe("changed");
			expect(readFileSync(path, "utf8")).toBe(external);
		} finally {
			edit.mockRestore();
		}
	},
);

test("a failed final source read reports access refusal before rename", async () => {
	const path = storage.sharedFile(project);
	writeFileSync(path, raw);
	const fs = await import("node:fs/promises");
	const before = await fs.stat(path);
	const open = fs.open;
	const read = vi
		.spyOn(fs, "open")
		.mockImplementation(async (name, flags, mode) => {
			if (
				name === path &&
				typeof flags === "number" &&
				!(flags & constants.O_WRONLY)
			)
				throw Object.assign(Error(), { code: "EACCES" });
			return open(name, flags, mode);
		});
	const rename = vi.spyOn(fs, "rename");
	try {
		expect(
			await storage.lock(project, () =>
				storage.replace(project, raw, data, "project"),
			),
		).toBe("permission");
		expect(rename).not.toHaveBeenCalled();
		expect((await fs.stat(path)).ino).toBe(before.ino);
		expect(readFileSync(path, "utf8")).toBe(raw);
	} finally {
		read.mockRestore();
		rename.mockRestore();
	}
});

test("a paused reader cannot publish an older copy over the next reader, including inside the writer lock", async () => {
	const path = storage.sharedFile(project);
	const copy = join(
		project.profile,
		"agent-models/shared",
		`${project.project}.json`,
	);
	writeFileSync(path, raw);
	const next = raw.replace("high", "low");
	const fs = await import("node:fs/promises");
	const rename = fs.rename;
	const paused = Promise.withResolvers<void>();
	const resume = Promise.withResolvers<void>();
	const pause = vi
		.spyOn(fs, "rename")
		.mockImplementationOnce(async (from, to) => {
			paused.resolve();
			await resume.promise;
			return rename(from, to);
		});
	const { DatabaseSync } = await import("node:sqlite");
	const exec = DatabaseSync.prototype.exec;
	const contended = Promise.withResolvers<void>();
	const lock = vi
		.spyOn(DatabaseSync.prototype, "exec")
		.mockImplementation(function (
			this: InstanceType<typeof DatabaseSync>,
			sql,
		) {
			try {
				return exec.call(this, sql);
			} catch (error) {
				if ((error as { errcode?: number }).errcode === 5) contended.resolve();
				throw error;
			}
		});
	const first = storage.remember(project, raw);
	try {
		await Promise.race([paused.promise, first]);
		writeFileSync(path, next);
		const second = storage.lock(project, () => storage.remember(project, next));
		// The second publisher must hit SQLITE_BUSY before the first can resume.
		expect(await Promise.race([second, contended.promise])).toBeUndefined();
		resume.resolve();
		expect(await Promise.all([first, second])).toEqual([true, true]);
		expect(readFileSync(copy, "utf8")).toBe(next);
	} finally {
		resume.resolve();
		pause.mockRestore();
		lock.mockRestore();
		await first;
	}
});

test("copy cleanup failures do not mask source drift or invalidate a stable original", async () => {
	const path = storage.sharedFile(project);
	writeFileSync(path, raw);
	const fs = await import("node:fs/promises");
	const cleanup = vi.spyOn(fs, "rm").mockRejectedValue(Error());
	const rename = vi.spyOn(fs, "rename").mockRejectedValue(Error());
	try {
		expect(await storage.remember(project, raw)).toBe(false);
		writeFileSync(path, raw.replace("high", "off"));
		expect(await storage.remember(project, raw)).toBe("changed");
	} finally {
		cleanup.mockRestore();
		rename.mockRestore();
	}
});

test("a source read error during copy verification is not a profile failure", async () => {
	const path = storage.sharedFile(project);
	writeFileSync(path, raw);
	expect(await storage.remember(project, raw)).toBe(true);
	rmSync(path);
	symlinkSync(file, path);
	expect(await storage.remember(project, raw)).toBe("unreadable");
	expect(
		readFileSync(
			join(project.profile, "agent-models/shared", `${project.project}.json`),
			"utf8",
		),
	).toBe(raw);
});

test("shared first creation, replacement and deletion preflight respect file and parent permissions separately", async () => {
	const path = join(project.sharedRoot, ".pi/agent-models.json");
	const { statSync } = await import("node:fs");
	const save = (old: string | null) =>
		storage.lock(project, () => storage.replace(project, old, data, "project"));
	expect(await save(null)).toBe("saved");
	expect(JSON.parse(readFileSync(path, "utf8"))).toEqual(data);
	expect(existsSync(file)).toBe(false);
	writeFileSync(path, raw);
	const inode = statSync(path).ino;
	for (const target of [path, dirname(path)]) {
		chmodSync(target, 0o500);
		try {
			expect(await save(raw)).toBe("permission");
			await expect(checkMutation(path, "delete")).rejects.toThrow();
		} finally {
			chmodSync(target, 0o700);
		}
		expect(statSync(path).ino).toBe(inode);
		expect(readFileSync(path, "utf8")).toBe(raw);
	}
	await checkMutation(path, "delete");
	rmSync(path);
	await expect(checkMutation(path, "delete")).rejects.toThrow();
});

test("a redirected or open staging directory and a failed atomic rename never overwrite the destination", async () => {
	const path = storage.sharedFile(project);
	const dir = join(project.profile, "agent-models/shared");
	const { statSync } = await import("node:fs");
	writeFileSync(path, raw);
	const before = statSync(path).ino;
	const save = () =>
		storage.lock(project, () => storage.replace(project, raw, data, "project"));
	mkdirSync(dir, { recursive: true });
	chmodSync(dir, 0o755);
	expect(await save()).toBe("unsafeLocation");
	rmSync(dir, { recursive: true });
	symlinkSync(project.sharedRoot, dir);
	expect(await save()).toBe("unsafeLocation");
	rmSync(dir);
	const fs = await import("node:fs/promises");
	const rename = vi
		.spyOn(fs, "rename")
		.mockRejectedValueOnce(Object.assign(Error(), { code: "EXDEV" }));
	try {
		expect(await save()).toBe("renameFailed");
		expect(rename).toHaveBeenCalledExactlyOnceWith(
			expect.stringContaining(`${dir}/.`),
			path,
		);
	} finally {
		rename.mockRestore();
	}
	expect(statSync(path).ino).toBe(before);
	expect(readFileSync(path, "utf8")).toBe(raw);
	expect(await storage.remember(project, "stale")).toBe("changed");
	expect(await fs.readdir(dir)).toEqual([]);
});

function testWorktrees() {
	const main = project.sharedRoot,
		linked = join(home, "task copy");
	const git = (cwd: string, ...args: string[]) =>
		execFileSync("git", args, {
			cwd,
			encoding: "utf8",
			env: {
				HOME: home,
				PATH: process.env.PATH,
				GIT_CONFIG_NOSYSTEM: "1",
				GIT_OPTIONAL_LOCKS: "0",
				GIT_ALLOW_PROTOCOL: "file",
			},
		});
	git(main, "init", "-q", "-b", "primary");
	const path = storage.sharedFile(project);
	writeFileSync(path, raw);
	writeFileSync(join(main, ".gitignore"), "ignored\n*.tmp\n");
	const rules = join(main, ".pi/agent-models.rules.json");
	writeFileSync(
		rules,
		JSON.stringify({
			version: 1,
			deniedModels: [],
			deniedProviders: ["blocked"],
		}),
	);
	git(main, "add", ".");
	git(
		main,
		"-c",
		"user.name=Synthetic",
		"-c",
		"user.email=test@example.invalid",
		"commit",
		"-qm",
		"Initial",
	);
	git(main, "worktree", "add", "-q", "--detach", linked);
	return { main, linked, git, path };
}

test.each(["prepare", "install", "acknowledge"])(
	"shared writer SIGKILL during %s leaves no temp in either tree, Git metadata or index",
	async (point) => {
		const { readdirSync, statSync } = await import("node:fs");
		const { main, linked, git, path } = testWorktrees();
		writeFileSync(
			join(linked, ".pi/agent-models.json"),
			raw.replace("high", "low"),
		);
		for (const root of [main, linked])
			writeFileSync(join(root, "ignored"), "unchanged");
		const cwd = join(linked, "sub");
		mkdirSync(cwd);
		const location = await findProject({ cwd });
		if ("error" in location) throw Error();
		const snapshot = () =>
			[main, linked].map((root) => ({
				status: git(
					root,
					"status",
					"--porcelain",
					"--ignored",
					"--untracked-files=all",
				),
				files: readdirSync(root, { recursive: true, encoding: "utf8" })
					.sort()
					.filter((f) => join(root, f) !== path)
					.map((f) => [
						f,
						statSync(join(root, f)).isFile()
							? readFileSync(join(root, f))
							: null,
					]),
			}));
		const before = snapshot();
		expect(await storage.remember(location, raw)).toBe(true);
		const next = {
			version: 1,
			roles: { architect: { thinking: "off" } },
			groups: {},
		};
		const retry = await pendingSave(cwd, true);
		const child = spawn(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
 import fs from 'node:fs/promises';import {syncBuiltinESMExports} from 'node:module';
 const [project,point,file,raw,next]=JSON.parse(process.argv[1]);
 const {open,rename}=fs;
 const pause=path=>{process.send(path);return new Promise(()=>{});};
 fs.open=async(path,flags,mode)=>{
  const handle=await open(path,flags,mode);
  if(point==='prepare'&&flags==='wx')handle.writeFile=async text=>{await handle.write(text.slice(0,5));return pause(path);};
  return handle;
 };
 fs.rename=async(a,b)=>{
  if(b===file&&point==='install')return pause(a);
  await rename(a,b);
  if(b===file&&point==='acknowledge')return pause(a);
 };
 syncBuiltinESMExports();
 const {storage}=await import('./dist/infrastructure/index.js');
 setTimeout(()=>process.exit(2),10000);
 await storage.lock(project,()=>storage.replace(project,raw,next,'project'));
 `,
				JSON.stringify([location, point, path, raw, next]),
			],
			{
				stdio: ["ignore", "ignore", "inherit", "ipc"],
				env: { PATH: process.env.PATH, HOME: home },
			},
		);
		const exited = once(child, "exit");
		try {
			const [staging] = await once(child, "message", {
				signal: AbortSignal.timeout(5000),
			});
			expect(dirname(staging)).toBe(
				join(location.profile, "agent-models/shared"),
			);
			expect(statSync(dirname(staging)).mode & 0o777).toBe(0o700);
			expect(statSync(dirname(staging)).dev).toBe(statSync(path).dev);
			expect(await storage.lock(location, async () => {})).toBe("locked");
		} finally {
			child.kill("SIGKILL");
			await exited;
		}
		const installed = point === "acknowledge";
		const after = snapshot();
		if (installed && before[0])
			before[0].status = ` M .pi/agent-models.json\n${before[0].status}`;
		expect(after).toEqual(before);
		expect(
			readFileSync(
				join(
					location.profile,
					"agent-models/shared",
					`${location.project}.json`,
				),
				"utf8",
			),
		).toBe(raw);
		const bytes = `${JSON.stringify(next, null, 2)}\n`;
		expect(readFileSync(path, "utf8")).toBe(installed ? bytes : raw);
		await retry(installed);
		expect(readFileSync(path, "utf8")).toBe(bytes);
		if (!installed && before[0])
			before[0].status = ` M .pi/agent-models.json\n${before[0].status}`;
		expect(snapshot()).toEqual(before);
		expect(
			await storage.lock(location, () =>
				storage.replace(location, bytes, data, "project"),
			),
		).toBe("saved");
	},
	12000,
);

test("missing .pi, a foreign device, and a late permission change do not bypass the preflight", async () => {
	const path = storage.sharedFile(project),
		dir = dirname(path);
	const fs = await import("node:fs/promises");
	const save = (old: string | null) =>
		storage.lock(project, () => storage.replace(project, old, data, "project"));
	rmSync(dir, { recursive: true });
	const real = fs.lstat;
	const fakeVolume = vi.spyOn(fs, "lstat").mockImplementation(async (name) => {
		const stat = await real(name);
		if (name === project.sharedRoot) stat.dev += 1;
		return stat;
	});
	try {
		expect(await save(null)).toBe("unsafeLocation");
		expect(existsSync(dir)).toBe(false);
	} finally {
		fakeVolume.mockRestore();
	}
	expect(await save(null)).toBe("saved");
	const bytes = readFileSync(path, "utf8");
	const before = await real(path);
	const read = fs.readFile;
	const revoke = vi
		.spyOn(fs, "readFile")
		.mockImplementationOnce(async (file) => {
			chmodSync(path, 0o400);
			return read(file);
		});
	try {
		expect(await save(bytes)).toBe("permission");
	} finally {
		revoke.mockRestore();
	}
	expect((await real(path)).ino).toBe(before.ino);
	expect(readFileSync(path, "utf8")).toBe(bytes);
});

test("JSON diagnostics include an unambiguous line but never guess between repeated tokens or echo contents", async () => {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, '{\n"broken":\n');
	expect(await storage.read(file)).toEqual({ error: "invalidJson", line: 3 });
	writeFileSync(file, '{\n"broken":\n}\n}');
	expect(await storage.read(file)).toEqual({ error: "invalidJson" });
});

test("short shared preparation never creates a project directory or installs a partial file", async () => {
	const dir = dirname(storage.sharedFile(project));
	rmSync(dir, { recursive: true });
	const fs = await import("node:fs/promises");
	const short = vi
		.spyOn(fs, "readFile")
		.mockResolvedValueOnce(Buffer.from("{"));
	try {
		expect(
			await storage.lock(project, () =>
				storage.replace(project, null, data, "project"),
			),
		).toBe("stageFailed");
	} finally {
		short.mockRestore();
	}
	expect(existsSync(dir)).toBe(false);
});

test("a read-only profile or language lock is not contention", async () => {
	const { languageStorage } = await import("../src/infrastructure/index.js");
	const path = await languageStorage.file();
	const dir = dirname(path);
	const lock = join(dir, "settings.sqlite");
	mkdirSync(dir, { recursive: true });
	const run = vi.fn(async () => true);
	// Check both a first save and a directory with an existing lock.
	for (const target of [dir, lock, dir]) {
		if (target === lock) writeFileSync(lock, "");
		chmodSync(target, 0o500);
		try {
			expect(await languageStorage.lock(path, run)).toBe("permission");
		} finally {
			chmodSync(target, 0o700);
		}
	}
	expect(
		await languageStorage.lock(path, () => languageStorage.lock(path, run)),
	).toBe("locked");
	expect(run).not.toHaveBeenCalled();
	expect(existsSync(path)).toBe(false);
});

test("language lock serializes the whole profile independently of project writes", async () => {
	const { languageStorage: settings } = await import(
		"../src/infrastructure/index.js"
	);
	const path = await settings.file();
	expect(path).toBe(join(project.profile, "agent-models/settings.json"));
	expect(await settings.read(path)).toBeNull();
	expect(existsSync(project.profile)).toBe(false);
	const entered = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	const first = settings.lock(path, async () => {
		entered.resolve();
		await release.promise;
		return settings.replace(path, null, "ru");
	});
	await entered.promise;
	const second = vi.fn(() => settings.replace(path, null, "en"));
	const later = settings.lock(path, second);
	try {
		expect(await storage.lock(project, async () => true)).toBe(true);
		expect(second).not.toHaveBeenCalled();
	} finally {
		release.resolve();
	}
	expect(await first).toBe("saved");
	expect(await later).toBe("changed");
	const current = readFileSync(path, "utf8");
	expect(JSON.parse(current)).toEqual({ version: 1, language: "ru" });
	chmodSync(path, 0o400);
	expect(
		await settings.lock(path, () => settings.replace(path, current, "en")),
	).toBe("permission");
	expect(readFileSync(path, "utf8")).toBe(current);
	chmodSync(path, 0o600);
	expect(
		await settings.lock(path, () => settings.replace(path, current, "en")),
	).toBe("saved");
	expect(readFileSync(`${path}.bak`, "utf8")).toBe(current);
});

test("language cannot write inside Git, into a redirected directory, or through a stale profile", async () => {
	const owner = await languageOwner();
	const first = await owner.language?.();
	if (!first?.save) throw Error();
	const repo = join(home, "git");
	execFileSync("git", ["init", "-q", repo]);
	vi.stubEnv("PI_CODING_AGENT_DIR", repo);
	expect(await first.save("en")).toBe("unsafeLocation");
	expect(existsSync(project.profile)).toBe(false);
	owner.close();
	const gitOwner = await languageOwner();
	expect(await (await gitOwner.language?.())?.save?.("ru")).toBe(
		"unsafeLocation",
	);
	gitOwner.close();
	expect(existsSync(join(repo, "agent-models"))).toBe(false);
	const other = join(home, "other");
	mkdirSync(other);
	vi.stubEnv("PI_CODING_AGENT_DIR", other);
	symlinkSync(repo, join(other, "agent-models"));
	const redirected = await languageOwner();
	expect((await redirected.language?.())?.save).toBeUndefined();
	vi.stubEnv("PI_CODING_AGENT_DIR", "relative");
	expect((await redirected.language?.())?.save).toBeUndefined();
	redirected.close();
});
async function languageOwner() {
	const { languageStorage, readRules, readCatalog } = await import(
		"../src/infrastructure/index.js"
	);
	const { createOperations } = await import("../src/application/index.js");
	const app = createOperations(
		"1",
		undefined,
		{ findProject, readRules, readCatalog },
		storage,
		async () => [],
		languageStorage,
	);
	const owner = await app.begin?.({
		protocolVersion: 1,
		discovery: true,
		cwd: project.taskRoot,
		user: "demo",
		session: "owner",
		assignments: {},
		catalog: { architect: null },
	});
	if (!owner || "kind" in owner) throw Error();
	return owner;
}
test.each([true, false])(
	"profile symlink change cannot seed language before first read or retry; retry=%s",
	async (retry) => {
		const alias = join(home, "alias");
		const other = join(home, "other");
		mkdirSync(other);
		mkdirSync(project.profile);
		symlinkSync(project.profile, alias);
		vi.stubEnv("PI_CODING_AGENT_DIR", alias);
		const owner = await languageOwner();
		try {
			if (retry) {
				const settings = join(project.profile, "agent-models/settings.json");
				mkdirSync(dirname(settings));
				writeFileSync(settings, "{");
				expect((await owner.language?.())?.save).toBeUndefined();
			}
			rmSync(alias);
			symlinkSync(other, alias);
			expect((await owner.language?.())?.save).toBeUndefined();
			expect(existsSync(join(other, "agent-models"))).toBe(false);
		} finally {
			owner.close();
		}
	},
);
test("first language save through a linked parent binds the same canonical profile after directory creation", async () => {
	const { languageStorage } = await import("../src/infrastructure/index.js");
	const alias = join(home, "alias");
	symlinkSync(home, alias);
	vi.stubEnv("PI_CODING_AGENT_DIR", join(alias, "profile"));
	const path = await languageStorage.file();
	expect(await languageStorage.lock(path, () => languageStorage.file())).toBe(
		path,
	);
});

test("editor ownership and writer permissions use separate SQLite keys", async () => {
	const owner = await storage.acquireEditor(project);
	if (typeof owner !== "function") throw Error();
	try {
		expect(await storage.acquireEditor(project)).toBe("editorBusy");
		expect(await storage.lock(project, async () => true)).toBe(true);
		const db = join(
			home,
			".pi/agent-models-locks",
			`${project.project}.sqlite`,
		);
		chmodSync(db, 0o400);
		expect(await storage.lock(project, async () => true)).toBe("permission");
		chmodSync(db, 0o600);
		expect(await storage.lock(project, async () => true)).toBe(true);
	} finally {
		owner();
	}
});

test("a read-only editor lock is a permission failure, not another editor", async () => {
	const release = await storage.acquireEditor(project);
	if (typeof release !== "function") throw Error();
	release();
	const db = join(
		home,
		".pi/agent-models-locks",
		`${project.project}.editor.sqlite`,
	);
	chmodSync(db, 0o400);
	try {
		expect(await storage.acquireEditor(project)).toBe("permission");
	} finally {
		chmodSync(db, 0o600);
	}
	const again = await storage.acquireEditor(project);
	if (typeof again !== "function") throw Error(again);
	again();
});

async function draftFor(scope: "project" | "personal" | "session") {
	const { createOperations } = await import("../src/application/index.js");
	const { readCatalog, readRules } = await import(
		"../src/infrastructure/index.js"
	);
	const { mockFacts } = await import("./facts.js");
	const app = createOperations(
		"1",
		async (actions, target) =>
			mockFacts({
				model:
					actions.model.action === "send" ? actions.model.value : "demo/alpha",
				thinking: "high",
			})(actions, target),
		{ findProject, readCatalog, readRules },
		storage,
		async () => ["demo/beta"],
	);
	const request = {
		protocolVersion: 1,
		discovery: true,
		cwd: project.taskRoot,
		user: "demo",
		session: "owner",
		assignments: {},
		catalog: { architect: null },
	} as const;
	const owner = await app.begin?.(request);
	if (!owner || "kind" in owner) throw Error();
	const card = await owner.open(request, { role: "architect" }, scope);
	if ("kind" in card) throw Error(card.reason);
	const draft = await card.edit({ field: "model", value: "demo/beta" });
	return { owner, draft };
}

const preset = {
	name: "Ревью",
	roles: { detective: { model: "pi", thinking: "off" } },
	groups: { strong: { model: "demo/alpha", thinking: "pi" } },
};
const library = {
	...data,
	version: 2 as const,
	presets: { p1: preset, p2: { name: "Other", roles: {}, groups: {} } },
	permanent: { kind: "named" as const, id: "p1" },
};
test.each(["reader", "before", "after"])(
	"personal recovery survives linked process termination: %s",
	async (point) => {
		const { main, linked, git } = testWorktrees();
		const cwd = join(linked, "src");
		mkdirSync(cwd);
		const p = await findProject({ cwd: main });
		if ("error" in p) throw Error();
		const target = p.personalFile;
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, point === "reader" ? JSON.stringify(library) : "{");
		writeFileSync(target + ".bak", raw);
		const child = spawn(
			process.execPath,
			[
				"--input-type=module",
				"-e",
				`
		import fs from "node:fs/promises";
		import {syncBuiltinESMExports} from "node:module";
		const [point,cwd,target]=JSON.parse(process.argv[1]);
		setTimeout(()=>process.exit(2),15000);
		const pause=()=>{process.send("ready");return new Promise(()=>{});};
		const rename=fs.rename;
		fs.rename=async(a,b)=>{
			if(b===target && point==="before")return pause();
			await rename(a,b);
			if(b===target && point==="after")return pause();
		};
		syncBuiltinESMExports();
		const {createLiveSession,createOperations}=await import("./dist/application/index.js");
		const {findProject,readCatalog,readRules,storage}=await import("./dist/infrastructure/index.js");
		const input={cwd,protocolVersion:2,user:"demo",session:"sample",catalog:{architect:"strong"},discovery:true,assignments:{}};
		const facts=async(actions,target)=>({actions,target,piVersion:"1.10.0",trusted:true,availability:"available",model:"demo/alpha",thinking:"low",supported:["low","high","off"]});
		const app=createOperations("0.1.0",facts,{findProject,readCatalog,readRules},storage,async()=>["demo/alpha"],undefined,createLiveSession());
		const owner=await app.begin(input);
		if(point==="reader"){
			const lib=await owner.library(input);
			const plan=await lib.plan({scope:"session",id:"p2"});
			if(await plan.save()!=="saved")throw Error("activation failed");
			owner.close();
			await pause();
		} else await (await owner.recovery()).save();
	`,
				JSON.stringify([point, cwd, target]),
			],
			{
				stdio: ["ignore", "ignore", "inherit", "ipc"],
				env: {
					HOME: point === "reader" ? join(home, "isolated") : home,
					PATH: process.env.PATH,
					PI_CODING_AGENT_DIR: join(home, "profile"),
				},
			},
		);
		const exited = once(child, "exit");
		const restore = async () => {
			const plan = await storage.inspectRecovery?.(p);
			if (!plan) throw Error();
			return storage.lock(p, () =>
				plan.restore({
					active: () => true,
					begin: () => true,
					published: vi.fn(),
				}),
			);
		};
		try {
			await once(child, "message", { signal: AbortSignal.timeout(6000) });
			if (point === "reader") {
				writeFileSync(target, "{");
				expect(await restore()).toBe("locked");
			}
		} finally {
			child.kill("SIGKILL");
			await exited;
		}
		expect(readFileSync(target, "utf8")).toBe(point === "after" ? raw : "{");
		expect(readFileSync(target + ".bak", "utf8")).toBe(raw);
		if (point !== "after") expect(await restore()).toBe("saved");
		for (const root of [main, linked])
			expect(git(root, "status", "--porcelain")).toBe("");
	},
	12000,
);

async function presetRevision(change: PresetChange, target = project) {
	const release = await storage.acquireEditor(target);
	if (typeof release !== "function") throw Error(release);
	const owner = ownership(target, release);
	try {
		const before = await storage.read(target.personalFile);
		const base = readSettings(before, "personal");
		if (typeof base === "string") throw Error(base);
		const next = changePreset(base, change);
		if (typeof next === "string") throw Error(next);
		const previous = before && "raw" in before ? before.raw : null;
		const confirm = fileRevision(storage, owner, "personal", previous);
		return {
			close: owner.close,
			save: () => confirm((install) => install(next)),
		};
	} catch (error) {
		owner.close();
		throw error;
	}
}
test("first preset migrates only on publication and reads back once after failure or lost acknowledgement", async () => {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, raw);
	const id = storage.newPresetId();
	expect(storage.newPresetId()).not.toBe(id);
	const change = { kind: "create", id, preset } as const;
	const cancelled = await presetRevision(change);
	cancelled.close();
	expect(await cancelled.save()).toBe("writeFailed");
	expect(readFileSync(file, "utf8")).toBe(raw);
	expect(existsSync(`${file}.bak`)).toBe(false);
	const draft = await presetRevision(change);
	const replace = storage.replace;
	const writes = vi.spyOn(storage, "replace");
	try {
		mkdirSync(`${file}.bak`);
		expect(await draft.save()).toBe("backupFailed");
		expect(readFileSync(file, "utf8")).toBe(raw);
		rmSync(`${file}.bak`, { recursive: true });
		writes.mockImplementationOnce(async (...args) => {
			await replace(...args);
			throw Error("lost acknowledgement");
		});
		expect(await draft.save()).toBe("saved");
		expect(await draft.save()).toBe("saved");
		expect(writes).toHaveBeenCalledTimes(2);
		expect(readFileSync(`${file}.bak`, "utf8")).toBe(raw);
		expect(readSettings(await storage.read(file), "personal")).toEqual({
			...data,
			version: 2,
			presets: { [id]: preset },
			permanent: null,
		});
	} finally {
		writes.mockRestore();
		draft.close();
	}
});
test("stale preset revisions cannot merge even a byte-only change or rotate a good backup", async () => {
	mkdirSync(dirname(file), { recursive: true });
	const original = JSON.stringify(library);
	writeFileSync(file, original);
	writeFileSync(`${file}.bak`, raw);
	const draft = await presetRevision({ kind: "rename", id: "p1", name: "New" });
	try {
		writeFileSync(file, `${original}\n`);
		expect(await draft.save()).toBe("changed");
		expect(readFileSync(file, "utf8")).toBe(`${original}\n`);
		expect(readFileSync(`${file}.bak`, "utf8")).toBe(raw);
	} finally {
		draft.close();
	}
});
test("one preset changes at a time; stable reference and own keys survive rename and copy", async () => {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, JSON.stringify(library));
	const changed = {
		...preset,
		name: " New ",
		roles: { detective: { thinking: "pi" } },
	};
	const copy = { ...changed, name: "Copy" };
	let expected: LibraryDocument = library;
	for (const change of [
		{ kind: "rename", id: "p1", name: " New " },
		{ kind: "edit", id: "p1", preset: changed },
		{ kind: "create", id: "__proto__", preset: copy },
	] as const) {
		const before = readFileSync(file, "utf8");
		const draft = await presetRevision(change);
		try {
			expect(await draft.save()).toBe("saved");
		} finally {
			draft.close();
		}
		expect(readFileSync(`${file}.bak`, "utf8")).toBe(before);
		expected = {
			...expected,
			presets: {
				...expected.presets,
				[change.id]:
					change.kind === "rename"
						? { ...preset, name: change.name }
						: change.preset,
			},
		};
		expect(readSettings(await storage.read(file), "personal")).toEqual(
			expected,
		);
	}
});
test("a copied preset owns its role and group maps even when seeded from the same document", () => {
	const next = changePreset(library, {
		kind: "create",
		id: "p3",
		preset: { ...library.presets.p1, name: "Copy" },
	});
	if (typeof next === "string") throw Error(next);
	expect(next.presets.p3?.roles.detective).not.toBe(
		next.presets.p1?.roles.detective,
	);
	expect(next.presets.p3?.groups.strong).not.toBe(
		next.presets.p1?.groups.strong,
	);
});
test("create never overwrites, edit never inserts and invalid changes have no document", () => {
	expect(changePreset(library, { kind: "create", id: "p1", preset })).toBe(
		"changed",
	);
	expect(changePreset(library, { kind: "edit", id: "missing", preset })).toBe(
		"changed",
	);
	expect(
		changePreset(library, { kind: "rename", id: "p1", name: "Other" }),
	).toBe("taken");
	expect(changePreset(library, { kind: "rename", id: "p1", name: "\t" })).toBe(
		"blank",
	);
	expect(changePreset(null, { kind: "create", id: "\n", preset })).toBe("type");
	expect(
		changePreset(null, {
			kind: "create",
			id: "p",
			preset: { ...preset, roles: { x: { model: "bad" } } },
		}),
	).toBe("type");
	const source = structuredClone(preset);
	const document = changePreset(null, {
		kind: "create",
		id: "p",
		preset: source,
	});
	source.roles.detective.model = "demo/beta";
	expect(document).toEqual({
		version: 2,
		roles: {},
		groups: {},
		permanent: null,
		presets: { p: preset },
	});
});
test("strict personal schema: required maps, exact keys, unique names, IDs, values and local references", async () => {
	const parse = (document: unknown) =>
		readSettings({ document, raw: JSON.stringify(document) }, "personal");
	expect(parse(library)).toEqual(library);
	expect(parse({ ...library, presets: {}, permanent: null })).toEqual({
		...library,
		presets: {},
		permanent: null,
	});
	expect(parse({ ...library, version: 3 })).toBe("version");
	expect(
		readSettings(
			{ raw: JSON.stringify(library), document: library },
			"project",
		),
	).toBe("version");
	expect(
		await storage.lock(project, () =>
			storage.replace(project, null, library, "project"),
		),
	).toBe("writeFailed");
	expect(existsSync(storage.sharedFile(project))).toBe(false);
	for (const invalid of [
		{ ...library, version: 1 },
		{ ...library, temporary: null },
		{ ...library, groups: [] },
		{ ...library, roles: { x: { model: "bad" } } },
		{ ...library, roles: { x: { thinking: "never" } } },
		...Object.keys(library).map((key) =>
			Object.fromEntries(
				Object.entries(library).filter(([name]) => name !== key),
			),
		),
		...[
			null,
			[],
			{ " ": preset },
			{ "p\u0080": preset },
			{ p1: preset, p2: preset },
			{ p1: { ...preset, name: "  " } },
			{ p1: { ...preset, name: 1 } },
			{ p1: { ...preset, more: 0 } },
			{ p1: { name: "p", roles: {} } },
			{ p1: { name: "p", groups: {} } },
			{ p1: { ...preset, roles: { " ": {} } } },
			{ p1: { ...preset, groups: { x: { thinking: "none" } } } },
			{ p1: { ...preset, roles: { x: { model: "incomplete" } } } },
		].map((presets) => ({ ...library, presets, permanent: null })),
		...[
			false,
			"p1",
			{},
			{ kind: "named" },
			{ kind: "named", id: "toString" },
			{ kind: "named", id: "other" },
			{ kind: "named", id: "p1", name: "Replaced" },
			{ kind: "forceAllModel" },
			{ kind: "forceAllModel", model: "pi" },
			{ kind: "forceAllModel", model: "demo/a", thinking: "pi" },
			{ kind: "forceAllModel", model: "demo/a", id: "p1" },
		].map((permanent) => ({ ...library, permanent })),
	])
		expect(typeof parse(invalid), JSON.stringify(invalid)).toBe("string");
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(
		file,
		JSON.stringify(library).replace('"p1":', '"p\\u0031":{},"p1":'),
	);
	expect(readSettings(await storage.read(file), "personal")).toBe(
		"invalidJson",
	);
});
test("v1 preview and launch refuse a permanent preset; no fallback to ordinary assignments or a good copy", async () => {
	const { wire } = await import("../src/startup/wire.js");
	const { mockFacts } = await import("./facts.js");
	const facts = vi.fn(mockFacts({ model: "demo/alpha", thinking: "high" }));
	const app = wire(facts);
	const request = {
		protocolVersion: 1,
		discovery: true,
		cwd: project.taskRoot,
		user: "demo",
		session: "probe",
		catalog: { architect: null },
		role: "architect",
		assignments: {},
	} as const;
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(`${file}.bak`, raw);
	for (const permanent of [
		library.permanent,
		{ kind: "forceAllModel", model: "demo/alpha" },
		{ kind: "named", id: "missing" },
	]) {
		const original = JSON.stringify({ ...library, permanent });
		writeFileSync(file, original);
		const reason =
			permanent.id === "missing"
				? "Invalid personal assignment or file structure"
				: "Protocol v1 cannot describe an active preset";
		if (permanent.id !== "missing")
			expect(await app.api.preview(request)).toMatchObject({
				kind: "denied",
				reason,
			});
		expect(await app.api.resolveLaunch(request)).toMatchObject({
			kind: "denied",
			reason,
		});
		expect(facts).not.toHaveBeenCalled();
		expect(readFileSync(file, "utf8")).toBe(original);
		expect(readFileSync(`${file}.bak`, "utf8")).toBe(raw);
	}
	writeFileSync(file, JSON.stringify({ ...library, permanent: null }));
	expect(await app.api.resolveLaunch(request)).toMatchObject({
		kind: "allowed",
		actions: {
			model: { action: "omit" },
			thinking: { action: "send", value: "high" },
		},
	});
});
test("linked roots and subdirectories see one private library; another profile and local clone do not", async () => {
	const { readdirSync } = await import("node:fs");
	const { main, linked, git } = testWorktrees();
	const clone = join(home, "clone");
	git(home, "clone", "-q", "--local", main, clone);
	const locate = async (cwd: string) => {
		const found = await findProject({ cwd });
		if ("error" in found) throw Error(found.error);
		return found;
	};
	const tree = () =>
		[main, linked, clone].map((root) => ({
			status: git(
				root,
				"status",
				"--porcelain",
				"--ignored",
				"--untracked-files=all",
			),
			files: readdirSync(root, { recursive: true, encoding: "utf8" }).sort(),
		}));
	for (const root of [main, linked, clone]) mkdirSync(join(root, "sub"));
	const before = tree();
	const location = await locate(join(linked, "sub"));
	const draft = await presetRevision(
		{ kind: "create", id: "p1", preset },
		location,
	);
	try {
		expect(await draft.save()).toBe("saved");
	} finally {
		draft.close();
	}
	const rename = await presetRevision(
		{ kind: "rename", id: "p1", name: "Renamed" },
		await locate(main),
	);
	try {
		expect(await rename.save()).toBe("saved");
	} finally {
		rename.close();
	}
	for (const root of [main, linked, clone])
		for (const cwd of [root, join(root, "sub")]) {
			const { personalFile } = await locate(cwd);
			const document = readSettings(
				await storage.read(personalFile),
				"personal",
			);
			if (root === clone) expect(document).toBeNull();
			else
				expect(document).toEqual({
					version: 2,
					roles: {},
					groups: {},
					permanent: null,
					presets: { p1: { ...preset, name: "Renamed" } },
				});
		}
	vi.stubEnv("PI_CODING_AGENT_DIR", join(home, "other"));
	expect(await storage.read((await locate(linked)).personalFile)).toBeNull();
	expect(tree()).toEqual(before);
}, 12000);
test("SIGKILL at the final preset publication boundary preserves both complete v2 files and releases the writer", async () => {
	const { spawnSync } = await import("node:child_process");
	mkdirSync(dirname(file), { recursive: true });
	const original = JSON.stringify(library);
	writeFileSync(file, original);
	const child = spawnSync(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`
        import {storage} from './dist/infrastructure/index.js';
        import {changePreset, readSettings, fileRevision, ownership} from './dist/application/index.js';
        const project=JSON.parse(process.argv[1]);
        const owner=ownership(project,await storage.acquireEditor(project));
        const read=await storage.read(project.personalFile);
        const next=changePreset(readSettings(read,'personal'),{kind:'rename',id:'p1',name:'Interrupted'});
        const replace=storage.replace;
        storage.replace=(project,raw,next,scope,pub)=>replace(project,raw,next,scope,{...pub,begin(){
            if (pub.begin()) process.kill(process.pid,'SIGKILL');
            return false;
        }});
        await fileRevision(storage,owner,'personal',read.raw)(install=>install(next));
    `,
			JSON.stringify(project),
		],
		{ env: { PATH: process.env.PATH, HOME: home }, timeout: 5000 },
	);
	expect(child.signal, child.stderr.toString()).toBe("SIGKILL");
	expect(await storage.lock(project, () => storage.read(file))).toEqual({
		raw: original,
		document: library,
	});
	expect(readFileSync(`${file}.bak`, "utf8")).toBe(original);
	const release = await storage.acquireEditor(project);
	if (typeof release !== "function") throw Error(release);
	release();
});
test("an unverifiable installed backup stops the preset replacement; retry rotates it from the intact target", async () => {
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, raw);
	const draft = await presetRevision({ kind: "create", id: "p1", preset });
	const fs = await import("node:fs/promises");
	const rename = fs.rename;
	const spy = vi
		.spyOn(fs, "rename")
		.mockImplementationOnce(async (from, to) => {
			await rename(from, to);
			if (to === `${file}.bak`) writeFileSync(to, "truncated");
		});
	try {
		expect(await draft.save()).toBe("backupFailed");
		expect(readFileSync(file, "utf8")).toBe(raw);
		expect(await draft.save()).toBe("saved");
		expect(readFileSync(`${file}.bak`, "utf8")).toBe(raw);
	} finally {
		spy.mockRestore();
		draft.close();
	}
});

// Synthetic recovery only. The reader models an active reference that a damaged target cannot enumerate.
test("recovery requires exclusive access without waiting, unchanged damage and the exact confirmed valid copy", async () => {
	const { DatabaseSync } = await import("node:sqlite");
	const { renameSync } = await import("node:fs");
	const copy = `${file}.bak`;
	const damaged = '{"version":2,';
	const good = JSON.stringify(library);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, good);
	const draft = await presetRevision({
		kind: "create",
		id: "in-use",
		preset: { ...preset, name: "Active elsewhere" },
	});
	try {
		expect(await draft.save()).toBe("saved");
	} finally {
		draft.close();
	}
	expect(readFileSync(copy, "utf8")).toBe(good);
	const gate = join(home, "library.sqlite");
	const reader = new DatabaseSync(gate);
	reader.exec("BEGIN; SELECT * FROM sqlite_schema");
	writeFileSync(file, damaged);
	const restore = (confirmed: string) =>
		storage.lock(project, async () => {
			const exclusive = new DatabaseSync(gate, { timeout: 0 });
			const staged = `${file}.restore`;
			try {
				try {
					exclusive.exec("BEGIN EXCLUSIVE");
				} catch (error) {
					if ((error as { errcode: number }).errcode === 5) return "busy";
					throw error;
				}
				const backup = await storage.read(copy);
				const valid = readSettings(backup, "personal");
				if (
					!valid ||
					typeof valid === "string" ||
					!backup ||
					!("raw" in backup) ||
					backup.raw !== confirmed
				)
					return "unsafeCopy";
				writeFileSync(staged, confirmed, { mode: 0o600, flag: "wx" });
				await checkMutation(file);
				if (
					readSettings(await storage.read(file), "personal") !==
						"invalidJson" ||
					readFileSync(file, "utf8") !== damaged
				)
					return "changed";
				if (
					readFileSync(copy, "utf8") !== confirmed ||
					readFileSync(staged, "utf8") !== confirmed
				)
					return "unsafeCopy";
				renameSync(staged, file);
				return "restored";
			} finally {
				exclusive.close();
				rmSync(staged, { force: true });
			}
		});
	try {
		expect(await restore(good)).toBe("busy");
		expect(readFileSync(file, "utf8")).toBe(damaged);
		expect(readFileSync(copy, "utf8")).toBe(good);
	} finally {
		reader.close();
	}
	expect(await restore(raw)).toBe("unsafeCopy");
	const broken = JSON.stringify({
		...library,
		permanent: { kind: "named", id: "missing" },
	});
	writeFileSync(copy, broken);
	expect(await restore(broken)).toBe("unsafeCopy");
	expect(readFileSync(file, "utf8")).toBe(damaged);
	writeFileSync(copy, good);
	writeFileSync(file, `${damaged} `);
	expect(await restore(good)).toBe("changed");
	expect(readFileSync(file, "utf8")).toBe(`${damaged} `);
	writeFileSync(file, damaged);
	expect(await restore(good)).toBe("restored");
	expect(readSettings(await storage.read(file), "personal")).toEqual(library);
	expect(readFileSync(copy, "utf8")).toBe(good);
});
test.each([
	null,
	library.permanent,
	{ kind: "forceAllModel", model: "demo/alpha" },
	{ kind: "forceAllModel", model: "demo/alpha", thinking: "off" },
])("ordinary edit preserves the entire library and %j", async (permanent) => {
	const original = { ...library, permanent };
	const before = JSON.stringify(original);
	mkdirSync(dirname(file), { recursive: true });
	writeFileSync(file, before);
	const { owner, draft } = await draftFor("personal");
	try {
		expect(readFileSync(file, "utf8")).toBe(before);
		expect(await draft.save()).toBe("saved");
		expect(readFileSync(`${file}.bak`, "utf8")).toBe(before);
		expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({
			...original,
			roles: { architect: { model: "demo/beta", thinking: "high" } },
		});
	} finally {
		owner.close();
	}
});

test.each(["personal", "project"] as const)(
	"%s rename retains the writer and editor until publication finishes, even during close",
	async (scope) => {
		const { DatabaseSync } = await import("node:sqlite");
		const fs = await import("node:fs/promises");
		const rename = fs.rename;
		const target = scope === "personal" ? file : storage.sharedFile(project);
		const { owner, draft } = await draftFor(scope);
		const reached = Promise.withResolvers<void>(),
			resume = Promise.withResolvers<void>();
		const paused = vi.spyOn(fs, "rename").mockImplementation(async (a, b) => {
			if (b === target) {
				reached.resolve();
				await resume.promise;
			}
			return rename(a, b);
		});
		const saving = draft.save();
		try {
			await reached.promise;
			owner.close();
			expect(await storage.acquireEditor(project)).toBe("editorBusy");
			const writer = new DatabaseSync(
				join(home, ".pi/agent-models-locks", `${project.project}.sqlite`),
			);
			try {
				expect(() => writer.exec("BEGIN EXCLUSIVE")).toThrow(/locked/);
			} finally {
				writer.close();
			}
			expect(existsSync(target)).toBe(false);
		} finally {
			resume.resolve();
			await saving;
			paused.mockRestore();
			owner.close();
		}
		expect(await saving).toBe("saved");
		expect(JSON.parse(readFileSync(target, "utf8")).roles.architect.model).toBe(
			"demo/beta",
		);
		const released = await storage.acquireEditor(project);
		if (typeof released !== "function") throw Error();
		released();
		expect(await storage.lock(project, async () => true)).toBe(true);
	},
);

test.each(["backup", "mkdir", "copy"] as const)(
	"closing during preparation cancels %s before it mutates persistent files",
	async (point) => {
		const fs = await import("node:fs/promises");
		const read = fs.readFile;
		const shared = storage.sharedFile(project);
		if (point === "backup") {
			mkdirSync(dirname(file), { recursive: true });
			writeFileSync(file, raw);
			writeFileSync(`${file}.bak`, "previous");
		}
		if (point === "copy") writeFileSync(shared, raw);
		if (point === "mkdir") {
			execFileSync("git", ["init", "-q", project.taskRoot]);
			rmSync(dirname(shared), { recursive: true });
		}
		const pending = await draftFor(point === "mkdir" ? "project" : "personal");
		const copy = join(
			project.profile,
			"agent-models/shared",
			`${project.project}.json`,
		);
		if (point === "copy") writeFileSync(copy, "previous");
		const hook = vi
			.spyOn(fs, "readFile")
			.mockImplementation(async (...args) => {
				const bytes = await read(...args);
				if (String(args[0]).endsWith(".tmp")) pending.owner.close();
				return bytes;
			});
		try {
			expect(await pending.draft.save()).not.toBe("saved");
			expect(
				hook.mock.calls.some(([name]) => String(name).endsWith(".tmp")),
			).toBe(true);
			if (point === "mkdir") expect(existsSync(dirname(shared))).toBe(false);
			else {
				expect(
					readFileSync(point === "backup" ? `${file}.bak` : copy, "utf8"),
				).toBe("previous");
				expect(readFileSync(point === "backup" ? file : shared, "utf8")).toBe(
					raw,
				);
			}
		} finally {
			hook.mockRestore();
			pending.owner.close();
		}
	},
);

for (const scope of ["personal", "project"] as const) {
	test(`${scope} first save refuses external creation during staging without rotating the backup`, async () => {
		const fs = await import("node:fs/promises");
		const read = fs.readFile;
		const target = scope === "personal" ? file : storage.sharedFile(project);
		const { owner, draft } = await draftFor(scope);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(`${target}.bak`, "previous");
		const staged = vi
			.spyOn(fs, "readFile")
			.mockImplementation(async (...args) => {
				const bytes = await read(...args);
				if (String(args[0]).endsWith(".tmp"))
					writeFileSync(target, raw, { flag: "wx" });
				return bytes;
			});
		try {
			expect(await draft.save()).toBe("changed");
			expect(readFileSync(target, "utf8")).toBe(raw);
			expect(readFileSync(`${target}.bak`, "utf8")).toBe("previous");
		} finally {
			staged.mockRestore();
			owner.close();
		}
	});

	test(`${scope} failed destination rename preserves the original and allows a same-draft retry`, async () => {
		const fs = await import("node:fs/promises");
		const rename = fs.rename;
		const target = scope === "personal" ? file : storage.sharedFile(project);
		mkdirSync(dirname(target), { recursive: true });
		writeFileSync(target, raw);
		const { owner, draft } = await draftFor(scope);
		let attempts = 0;
		const install = vi
			.spyOn(fs, "rename")
			.mockImplementation(async (from, to) => {
				if (to === target && ++attempts === 1) throw Error("rename failed");
				return rename(from, to);
			});
		try {
			expect(await draft.save()).toBe("renameFailed");
			expect(readFileSync(target, "utf8")).toBe(raw);
			expect(await draft.save()).toBe("saved");
			expect(attempts).toBe(2);
			expect(JSON.parse(readFileSync(target, "utf8")).roles.architect).toEqual({
				model: "demo/beta",
				thinking: "high",
			});
		} finally {
			install.mockRestore();
			owner.close();
		}
	});

	test.each(["intact", "replaced", "retry", "invalid"])(
		`${scope} cleanup failure after rename: verify %s without another write`,
		async (outcome) => {
			const fs = await import("node:fs/promises");
			const rm = fs.rm;
			const target = scope === "personal" ? file : storage.sharedFile(project);
			let published = false;
			const read = storage.read;
			const reads = vi
				.spyOn(storage, "read")
				.mockImplementation(async (name) =>
					published && outcome === "retry"
						? { error: "unreadable" }
						: read(name),
				);
			const { owner, draft } = await draftFor(scope);
			const writes = vi.spyOn(storage, "replace");
			const cleanup = vi
				.spyOn(fs, "rm")
				.mockImplementation(async (path, options) => {
					await rm(path, options);
					if (!existsSync(target)) return;
					published = true;
					if (outcome === "replaced")
						writeFileSync(target, `${readFileSync(target, "utf8")} `);
					if (outcome === "invalid") writeFileSync(target, "{");
					throw Error("lost during cleanup");
				});
			try {
				const result = await draft.save();
				expect(reads).toHaveBeenLastCalledWith(target);
				expect(published).toBe(true);
				if (outcome === "retry") {
					expect(result).toBe("writeFailed");
					published = false;
					expect(await draft.save()).toBe("saved");
				} else expect(result).toBe(outcome === "intact" ? "saved" : "changed");
				expect(writes).toHaveBeenCalledOnce();
				expect(await storage.lock(project, async () => true)).toBe(true);
				expect(await storage.acquireEditor(project)).toBe("editorBusy");
			} finally {
				reads.mockRestore();
				writes.mockRestore();
				cleanup.mockRestore();
				owner.close();
			}
		},
	);
}

test.each([false, true])(
	"live session never replaces a file or leaks into the saved project copy (shared=%s)",
	async (shared) => {
		const path = storage.sharedFile(project);
		if (shared) writeFileSync(path, raw);
		const writes = vi.spyOn(storage, "replace"),
			copies = vi.spyOn(storage, "remember");
		try {
			const { owner, draft } = await draftFor("session");
			try {
				expect(await draft.save()).toBe("saved");
			} finally {
				owner.close();
			}
			expect(writes).not.toHaveBeenCalled();
			expect(copies.mock.calls.map(([, source]) => source)).toEqual(
				shared ? [raw, raw] : [],
			);
			expect(existsSync(dirname(file))).toBe(false);
			expect(existsSync(`${file}.bak`)).toBe(false);
			if (shared) expect(readFileSync(path, "utf8")).toBe(raw);
			else expect(existsSync(path)).toBe(false);
		} finally {
			writes.mockRestore();
			copies.mockRestore();
		}
	},
);

test("shared copy discards an in-place source edit during the final path check", async () => {
	const path = storage.sharedFile(project);
	const copy = join(
		project.profile,
		"agent-models/shared",
		`${project.project}.json`,
	);
	writeFileSync(path, raw);
	expect(await storage.remember(project, raw)).toBe(true);
	const candidate = raw.replace("high", "low");
	const newer = raw.replace("high", "medium");
	writeFileSync(path, candidate);
	const fs = await import("node:fs/promises");
	const lstat = fs.lstat;
	let checks = 0;
	const edit = vi.spyOn(fs, "lstat").mockImplementation(async (name) => {
		if (name === path && ++checks === 2) writeFileSync(path, newer);
		return lstat(name);
	});
	try {
		expect(await storage.remember(project, candidate)).toBe("changed");
		expect(readFileSync(path, "utf8")).toBe(newer);
		expect(readFileSync(copy, "utf8")).toBe(raw);
	} finally {
		edit.mockRestore();
	}
});

test("shared read cannot confirm absence if the assignment file appears during the check", async () => {
	const path = storage.sharedFile(project);
	const fs = await import("node:fs/promises");
	const lstat = fs.lstat;
	const edit = vi.spyOn(fs, "lstat").mockImplementation(async (name) => {
		try {
			return await lstat(name);
		} catch (error) {
			if (name === path) writeFileSync(path, "{");
			throw error;
		}
	});
	try {
		expect(await storage.read(path)).toEqual({ error: "changed" });
		expect(await storage.read(path)).toMatchObject({ error: "invalidJson" });
	} finally {
		edit.mockRestore();
	}
});

test("a staged shared copy from a linked process cannot supersede the newer main revision", async () => {
	const { main, linked, path, git } = testWorktrees();
	const sub = join(linked, "src");
	mkdirSync(sub);
	const location = await findProject({ cwd: main });
	if ("error" in location) throw Error(location.error);
	const copy = join(
		location.profile,
		"agent-models/shared",
		`${location.project}.json`,
	);
	const child = spawn(
		process.execPath,
		[
			"--input-type=module",
			"-e",
			`
		import fs from 'node:fs/promises';
		import { syncBuiltinESMExports } from 'node:module';
		import { once } from 'node:events';
		const read = fs.readFile;
		fs.readFile = async (...args) => {
			const bytes = await read(...args);
			if (String(args[0]).endsWith('.tmp')) {
				process.send('staged');
				await once(process, 'message');
			}
			return bytes;
		};
		syncBuiltinESMExports();
		const { preview } = await import('./dist/startup/index.js');
		const view = await preview({protocolVersion:2, discovery:true, cwd:process.argv[1], user:'demo', session:'sample', role:'architect', catalog:{architect:null},assignments:{}});
		process.send(view.current.reason);
	`,
			sub,
		],
		{
			stdio: ["ignore", "ignore", "inherit", "ipc"],
			env: {
				PATH: process.env.PATH,
				HOME: home,
				PI_CODING_AGENT_DIR: location.profile,
			},
		},
	);
	const exited = once(child, "exit");
	try {
		const signal = AbortSignal.timeout(5000);
		expect((await once(child, "message", { signal }))[0]).toBe("staged");
		const next = raw.replace("high", "off");
		writeFileSync(path, next);
		expect(await storage.remember(location, next)).toBe(true);
		const response = once(child, "message", { signal });
		child.send("resume");
		expect((await response)[0]).toBe("Project settings changed during read");
		expect(readFileSync(copy, "utf8")).toBe(next);
		expect(readFileSync(path, "utf8")).toBe(next);
		expect(git(main, "status", "--porcelain")).toBe(
			" M .pi/agent-models.json\n",
		);
		expect(git(linked, "status", "--porcelain")).toBe("");
	} finally {
		child.kill();
		await exited;
	}
});

test("shared copy permission failure is only a warning for the unchanged verified source", async () => {
	const { wire } = await import("../src/startup/wire.js");
	const { mockFacts } = await import("./facts.js");
	const path = storage.sharedFile(project);
	const copy = join(
		project.profile,
		"agent-models/shared",
		`${project.project}.json`,
	);
	writeFileSync(path, raw);
	expect(await storage.remember(project, raw)).toBe(true);
	chmodSync(copy, 0o400);
	const next = raw.replace("high", "off");
	writeFileSync(path, next);
	const request = {
		cwd: project.taskRoot,
		protocolVersion: 2 as const,
		discovery: true as const,
		catalog: { architect: null },
		user: "demo",
		session: "sample",
		assignments: {},
	};
	const app = wire(mockFacts({ model: "demo/alpha", thinking: "off" }));
	const menu = await app.menu(request, "en");
	try {
		expect(menu.response).toMatchObject({
			kind: "list",
			fileNotice: { code: "copyFailed", address: path },
		});
		expect(menu.response).not.toHaveProperty("suspendedRoles");
		expect(
			await app.api.resolveLaunch({ ...request, role: "architect" }),
		).toMatchObject({
			kind: "allowed",
			thinking: { scope: "project", value: "off" },
		});
		writeFileSync(path, "{");
		expect(await storage.remember(project, next)).toBe("changed");
		expect(readFileSync(copy, "utf8")).toBe(raw);
	} finally {
		menu.dispose();
		chmodSync(copy, 0o600);
	}
});
