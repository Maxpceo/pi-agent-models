import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
	access,
	mkdir,
	open,
	readFile,
	realpath,
	rename,
	rm,
} from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type {
	LanguageStorage,
	Project,
	Storage,
} from "../application/index.js";
import { metadata, sharedFile } from "./paths.js";

// JSON.parse keeps only the last occurrence, even for escaped duplicate keys.
function parse(raw: string) {
	const value: unknown = JSON.parse(raw);
	const count = (o: unknown): number =>
		o && typeof o === "object"
			? Object.values(o).reduce<number>((n, v) => n + 1 + count(v), 0)
			: 0;
	const keys = raw
		.match(/"(?:[^"\\]|\\.)*"|:/gu)
		?.filter((token) => token === ":");
	if ((keys?.length ?? 0) !== count(value)) throw Error();
	return value;
}
async function directory(path: string) {
	const entry = await metadata(path);
	if (entry && !entry.isDirectory()) throw Error("directory");
	return entry;
}
async function regular(path: string) {
	const entry = await metadata(path);
	if (entry && (!entry.isFile() || entry.nlink !== 1)) throw Error("file");
	return entry;
}
const safeOpen = constants.O_NOFOLLOW | constants.O_NONBLOCK;
async function content(file: string) {
	const dir = dirname(file);
	if (
		!(await directory(dirname(dir))) ||
		!(await directory(dir)) ||
		!(await regular(file))
	)
		return null;
	const handle = await open(file, constants.O_RDONLY | safeOpen);
	try {
		const before = await handle.stat({ bigint: true });
		const bytes = await handle.readFile();
		const after = await handle.stat({ bigint: true });
		if (
			!before.isFile() ||
			before.mtimeNs !== after.mtimeNs ||
			before.ctimeNs !== after.ctimeNs ||
			Number(after.ino) !== (await regular(file))?.ino
		)
			return "changed" as const;
		return bytes;
	} finally {
		await handle.close();
	}
}
// V8 sometimes reports only the unexpected token. Never expose the source excerpt.
function syntaxLine(message: string, raw: string) {
	const line = message.match(/\(line (\d+) column \d+\)$/u)?.[1];
	if (line) return Number(line);
	const token = message.match(/^Unexpected token '(.)', /su)?.[1];
	if (message === "Unexpected end of JSON input")
		return raw.split(/\r\n?|\n/u).length;
	if (
		token &&
		raw.indexOf(token) >= 0 &&
		raw.indexOf(token) === raw.lastIndexOf(token)
	)
		return raw.slice(0, raw.indexOf(token)).split(/\r\n?|\n/u).length;
	return undefined;
}
const read: Storage["read"] = async (file) => {
	let bytes: Awaited<ReturnType<typeof content>>;
	try {
		bytes = await content(file);
	} catch {
		return { error: "unreadable" };
	}
	if (bytes === "changed") return { error: "changed" };
	if (!bytes) return null;
	let raw = "";
	try {
		raw = new TextDecoder("utf-8", {
			fatal: true,
			ignoreBOM: true,
		}).decode(bytes);
		return { raw, document: parse(raw) };
	} catch (error) {
		if (error instanceof SyntaxError) {
			const line = syntaxLine(error.message, raw);
			if (line) return { error: "invalidJson", line };
		}
		return { error: "invalidJson" };
	}
};
async function writableDirectory(dir: string) {
	const info = await directory(dir);
	if (!info || !(info.mode & 0o222)) throw Error("permission");
	await access(dir, constants.W_OK | constants.X_OK);
}
export async function checkMutation(
	path: string,
	operation: "save" | "delete" = "save",
) {
	await writableDirectory(dirname(path));
	const entry = await regular(path);
	if (!entry && operation === "delete") throw Error("missing");
	if (!entry) return;
	if (!(entry.mode & 0o222)) throw Error("permission");
	await (await open(path, constants.O_WRONLY | safeOpen)).close();
}
async function stage(dir: string, text: string, temps: string[]) {
	const temp = join(dir, `.${randomUUID()}.tmp`);
	const handle = await open(temp, "wx", 0o600);
	temps.push(temp);
	try {
		await handle.writeFile(text);
		await handle.sync();
	} finally {
		await handle.close();
	}
	if (!(await readFile(temp)).equals(Buffer.from(text)))
		throw Error("verification");
	return temp;
}
async function matches(file: string, previous: string | null) {
	const bytes = await content(file);
	if (bytes === "changed") return false;
	return previous === null
		? bytes === null
		: bytes?.equals(Buffer.from(previous));
}
async function cleanup(temps: string[]) {
	await Promise.all(temps.map((temp) => rm(temp, { force: true })));
}
export function createStorage(
	git: (cwd: string, args: string[]) => Promise<unknown>,
): Storage & { language: Pick<LanguageStorage, "lock" | "replace"> } {
	async function outsideGit(dir: string) {
		let root = dir;
		while (!(await metadata(root))) root = dirname(root);
		const canonical = await realpath(root);
		if (typeof (await git(canonical, ["rev-parse", "--git-dir"])) === "string")
			throw Error("location");
		// A broken checkout can look like a non-repository to rev-parse.
		for (let path = canonical; path !== dirname(path); path = dirname(path)) {
			if (basename(path) === ".git" || (await metadata(join(path, ".git"))))
				throw Error("location");
		}
	}
	async function prepare(dir: string) {
		await directory(dirname(dir));
		await directory(dir);
		await outsideGit(dir);
	}
	async function privateDirectory(project: Project) {
		const dir = join(dirname(dirname(project.personalFile)), "shared");
		await prepare(dir);
		await mkdir(dir, { recursive: true, mode: 0o700 });
		const info = await directory(dir);
		if (!info || info.mode & 0o077 || info.uid !== process.getuid?.())
			throw Error("location");
		return { dir, dev: info.dev };
	}
	const lockDirectory = () => join(homedir(), ".pi", "agent-models-locks");
	async function acquire(locks: string, key: string) {
		await mkdir(locks, { recursive: true, mode: 0o700 });
		const file = join(locks, `${key}.sqlite`);
		await regular(file);
		// The OS releases SQLite's exclusive local file lock even on SIGKILL.
		// No application data lives here. Never unlink the shared lock inode.
		const { DatabaseSync } = await import("node:sqlite");
		const db = new DatabaseSync(file);
		for (let attempts = 0; ; attempts++) {
			try {
				db.exec("BEGIN EXCLUSIVE");
				return db;
			} catch (error) {
				// Yield on SQLITE_BUSY: the current holder can share our event loop.
				if ((error as { errcode?: number }).errcode !== 5 || attempts >= 100) {
					db.close();
					throw error;
				}
				await delay(10);
			}
		}
	}
	async function publishCopy(project: Project, raw: string) {
		const temps: string[] = [];
		try {
			const { dir } = await privateDirectory(project);
			const copy = join(dir, `${project.project}.json`);
			const staged = await stage(dir, raw, temps);
			// A save already holds the writer lock. Serialize only copy publishers,
			// from the source recheck through installation, including ordinary views.
			const locks = lockDirectory();
			await prepare(locks);
			const db = await acquire(locks, `${project.project}.copy`);
			try {
				await checkMutation(copy);
				if (!(await matches(sharedFile(project), raw)))
					return "changed" as const;
				await rename(staged, copy);
				return true;
			} finally {
				db.close();
			}
		} finally {
			await cleanup(temps);
		}
	}
	function accessDenied(error: unknown) {
		const { code, errcode } = error as { code?: string; errcode?: number };
		// SQLITE_PERM, SQLITE_READONLY and SQLITE_CANTOPEN, not SQLITE_BUSY.
		return (
			["EACCES", "EPERM", "EROFS"].includes(code ?? "") ||
			[3, 8, 14].includes((errcode ?? 0) & 0xff)
		);
	}
	async function locked<T>(
		dir: string,
		locks: string,
		key: string,
		run: () => Promise<T>,
	): Promise<T | "unsafeLocation" | "permission" | "locked"> {
		try {
			await prepare(dir);
			if (locks !== dir) await prepare(locks);
		} catch (error) {
			if (locks === dir && accessDenied(error)) return "permission";
			return "unsafeLocation";
		}
		let db: import("node:sqlite").DatabaseSync;
		try {
			if (locks === dir) {
				// SQLite can open a read-only database even for BEGIN EXCLUSIVE.
				const parent = await directory(locks);
				if (parent && !(parent.mode & 0o222)) return "permission";
				const file = join(locks, `${key}.sqlite`);
				const entry = await regular(file);
				if (entry) {
					if (!(entry.mode & 0o222)) return "permission";
					await access(file, constants.R_OK | constants.W_OK);
				}
			}
			db = await acquire(locks, key);
		} catch (error) {
			if (locks === dir && accessDenied(error)) return "permission";
			return "locked";
		}
		try {
			try {
				await mkdir(dir, { recursive: true, mode: 0o700 });
			} catch {
				return "permission";
			}
			return await run();
		} finally {
			db.close();
		}
	}

	async function write(
		file: string,
		previous: string | null,
		next: object,
		staging: string,
		shared = false,
		createDirectory = false,
	): ReturnType<Storage["replace"]> {
		const dir = dirname(file);
		try {
			if (!shared) await prepare(dir);
			if (createDirectory) await writableDirectory(dirname(dir));
			else await checkMutation(file);
		} catch {
			return "permission";
		}
		const backup = `${file}.bak`;
		const temps: string[] = [];
		try {
			const text = `${JSON.stringify({ version: 1, ...next }, null, 2)}\n`;
			const staged = await stage(staging, text, temps).catch(() => null);
			if (!staged) return "stageFailed";
			if (!shared && previous !== null) {
				try {
					await checkMutation(backup);
					const copy = await stage(dir, previous, temps);
					if (!(await matches(file, previous))) return "changed";
					await rename(copy, backup);
				} catch {
					return "backupFailed";
				}
			}
			try {
				if (createDirectory) await mkdir(dir, { mode: 0o700 });
				await checkMutation(file);
				if (!(await matches(file, previous))) return "changed";
			} catch {
				return "permission";
			}
			try {
				await rename(staged, file);
			} catch {
				return "renameFailed";
			}
			return "saved";
		} finally {
			await cleanup(temps);
		}
	}
	return {
		read,
		sharedFile,
		async remember(project, raw) {
			try {
				return await publishCopy(project, raw);
			} catch {
				// Only a still-verifiable original can be used after copy failure.
				try {
					return (await matches(sharedFile(project), raw)) ? false : "changed";
				} catch {
					return "unreadable";
				}
			}
		},
		language: {
			lock(file, run) {
				const dir = dirname(file);
				return locked(dir, dir, "settings", run);
			},
			replace(file, previous, language) {
				return write(file, previous, { language }, dirname(file));
			},
		},
		lock(project, run) {
			return locked(
				dirname(project.personalFile),
				lockDirectory(),
				project.project,
				run,
			);
		},
		async replace(project, previous, next, scope = "personal") {
			const shared = scope === "project";
			const file = shared ? sharedFile(project) : project.personalFile;
			const dir = dirname(file);
			let staging = dir;
			let createDirectory = false;
			if (shared) {
				try {
					const location = await privateDirectory(project);
					const parent = await directory(dir);
					createDirectory = !parent;
					const target = parent ?? (await directory(project.sharedRoot));
					if (target?.dev !== location.dev) return "unsafeLocation";
					staging = location.dir;
				} catch {
					return "unsafeLocation";
				}
			}
			return write(file, previous, next, staging, shared, createDirectory);
		},
	};
}
