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
import { findProject, storage } from "../src/infrastructure/index.js";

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
		expect(await storage.read(file)).toEqual({ error: "invalidPersonal" });
	}
	rmSync(file);
	symlinkSync(join(home, "unknown"), file);
	expect(await storage.read(file)).toEqual({ error: "unreadablePersonal" });
	rmSync(dirname(file), { recursive: true });
	symlinkSync(home, dirname(file));
	expect(await storage.read(file)).toEqual({ error: "unreadablePersonal" });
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

test.each(["backup", "install", "acknowledge"])(
	"process death at %s: lock is exclusive, then reusable; both versions remain whole",
	async (point) => {
		mkdirSync(dirname(file), { recursive: true });
		writeFileSync(file, raw);
		const previous = JSON.stringify({ version: 1, roles: {}, groups: {} });
		writeFileSync(`${file}.bak`, previous);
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
