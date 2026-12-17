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
import type { Project } from "../src/application/index.js";
import {
	checkMutation,
	findProject,
	storage,
} from "../src/infrastructure/index.js";

let home: string, project: Project, file: string;
const data = { roles: { architect: { thinking: "high" } }, groups: {} };
const raw = `${JSON.stringify({ ...data, version: 1 }, null, 2)}\n`;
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
		document: { version: 1, ...data },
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
				"\r",
				"t",
				"\x1b[H",
				"\x1b[B",
				"\x1b[B",
				"\r",
				"s",
			)
		: await press("g", "u", "\r", "m", "\x1b[B", "\r", "s");
	expect(draft).toContain("› Save changes");
	return async (installed: boolean) => {
		const writes = vi.spyOn(storage, "replace");
		try {
			expect(await press("\r")).toContain("Saved ·");
			expect(writes).toHaveBeenCalledTimes(installed ? 0 : 1);
		} finally {
			writes.mockRestore();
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
 await storage.lock(project,()=>storage.replace(project,old,{roles:{},groups:{strong:{model:'pi'}}}));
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
	expect(existsSync(join(pi, "agent-models-locks"))).toBe(false);
	expect(existsSync(project.profile)).toBe(false);
	writeFileSync(storage.sharedFile(project), raw);
	expect(await storage.remember(project, raw)).toBe(false);
	expect(existsSync(join(pi, "agent-models-locks"))).toBe(false);
});

test.each([1, 2, 3])(
	"unstable save read %i repeats reconciliation under the same lock before installing",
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
		if (!api.open) throw Error();
		const card = await api.open(request, { role: "architect" });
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
			expect(await draft.save()).toBe("saved");
			expect(lock).toHaveBeenCalledTimes(1);
			expect(reads).toBe(point + 3);
		} finally {
			swapped.mockRestore();
			lock.mockRestore();
		}
		expect(readFileSync(`${file}.bak`, "utf8")).toBe(next);
		expect(JSON.parse(readFileSync(file, "utf8")).roles.architect).toEqual({
			model: "demo/beta",
			thinking: "off",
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
	expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({
		version: 1,
		...data,
	});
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

test.each(["prepare", "install", "acknowledge"])(
	"shared writer SIGKILL during %s leaves no temp in either tree, Git metadata or index",
	async (point) => {
		const { readdirSync, statSync } = await import("node:fs");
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
		const next = { roles: { architect: { thinking: "off" } }, groups: {} };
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
		const bytes = `${JSON.stringify({ version: 1, ...next }, null, 2)}\n`;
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
	const { languageStorage } = await import("../src/infrastructure/index.js");
	const { createOperations } = await import("../src/application/index.js");
	const language = createOperations(
		"1",
		undefined,
		undefined,
		undefined,
		undefined,
		languageStorage,
	).language;
	const open = async () => {
		const editor = await language?.();
		if (!editor?.save) throw Error();
		return editor;
	};
	const first = await open();
	const repo = join(home, "git");
	execFileSync("git", ["init", "-q", repo]);
	vi.stubEnv("PI_CODING_AGENT_DIR", repo);
	expect(await first.save("en")).toBe("unsafeLocation");
	expect(existsSync(project.profile)).toBe(false);
	expect(await (await open()).save("ru")).toBe("unsafeLocation");
	expect(existsSync(join(repo, "agent-models"))).toBe(false);
	const other = join(home, "other");
	mkdirSync(other);
	vi.stubEnv("PI_CODING_AGENT_DIR", other);
	symlinkSync(repo, join(other, "agent-models"));
	expect((await language?.())?.save).toBeUndefined();
	vi.stubEnv("PI_CODING_AGENT_DIR", "relative");
	expect((await language?.())?.save).toBeUndefined();
});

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
