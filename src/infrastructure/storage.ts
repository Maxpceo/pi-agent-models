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
import type { Storage } from "../application/index.js";
import { metadata } from "./paths.js";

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
const read: Storage["read"] = async (file) => {
	let bytes: Awaited<ReturnType<typeof content>>;
	try {
		bytes = await content(file);
	} catch {
		return { error: "unreadablePersonal" };
	}
	if (bytes === "changed") return { error: "changed" };
	if (!bytes) return null;
	try {
		const raw = new TextDecoder("utf-8", {
			fatal: true,
			ignoreBOM: true,
		}).decode(bytes);
		return { raw, document: parse(raw) };
	} catch {
		return { error: "invalidPersonal" };
	}
};
async function writable(path: string) {
	const entry = await regular(path);
	if (!entry) return;
	if (!(entry.mode & 0o222)) throw Error("permission");
	await (await open(path, constants.O_WRONLY | safeOpen)).close();
}
async function stage(path: string, text: string, temps: string[]) {
	const temp = join(dirname(path), `.${randomUUID()}.tmp`);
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
export function createStorage(
	git: (cwd: string, args: string[]) => Promise<unknown>,
): Storage {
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
	return {
		read,
		async lock(project, run) {
			const dir = dirname(project.personalFile);
			const locks = join(homedir(), ".pi", "agent-models-locks");
			try {
				await prepare(dir);
				await prepare(locks);
			} catch {
				return "unsafeLocation";
			}
			let db: import("node:sqlite").DatabaseSync | undefined;
			try {
				await mkdir(locks, { recursive: true, mode: 0o700 });
				const file = join(locks, `${project.project}.sqlite`);
				await regular(file);
				// The OS releases SQLite's exclusive local file lock even on SIGKILL.
				// No application data lives here. Never unlink the shared lock inode.
				const { DatabaseSync } = await import("node:sqlite");
				db = new DatabaseSync(file);
				db.exec("BEGIN EXCLUSIVE");
			} catch {
				db?.close();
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
		},
		async replace({ personalFile: file }, previous, next) {
			const dir = dirname(file);
			try {
				await prepare(dir);
				const mode = (await directory(dir))?.mode;
				if (!mode || !(mode & 0o222)) throw Error("permission");
				await access(dir, constants.W_OK | constants.X_OK);
				await writable(file);
			} catch {
				return "permission";
			}
			const backup = `${file}.bak`;
			const temps: string[] = [];
			try {
				const text = `${JSON.stringify({ version: 1, ...next }, null, 2)}\n`;
				const staged = await stage(file, text, temps);
				const unchanged = async () => {
					const bytes = await content(file);
					if (bytes === "changed") return false;
					return previous === null
						? bytes === null
						: bytes?.equals(Buffer.from(previous));
				};
				if (previous !== null) {
					try {
						await writable(backup);
						const copy = await stage(backup, previous, temps);
						if (!(await unchanged())) return "changed";
						await rename(copy, backup);
					} catch {
						return "backupFailed";
					}
				}
				if (!(await unchanged())) return "changed";
				await rename(staged, file);
				return "saved";
			} finally {
				await Promise.all(temps.map((temp) => rm(temp, { force: true })));
			}
		},
	};
}
