import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { access, mkdir, open, readFile, realpath, rename, rm, } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { metadata, sharedFile } from "./paths.js";
import { syntaxLine } from "./syntax-line.js";
// JSON.parse keeps only the last occurrence, even for escaped duplicate keys.
function parse(raw) {
    const value = JSON.parse(raw);
    const count = (o) => o && typeof o === "object"
        ? Object.values(o).reduce((n, v) => n + 1 + count(v), 0)
        : 0;
    const keys = raw
        .match(/"(?:[^"\\]|\\.)*"|:/gu)
        ?.filter((token) => token === ":");
    if ((keys?.length ?? 0) !== count(value))
        throw Error();
    return value;
}
async function directory(path) {
    const entry = await metadata(path);
    if (entry && !entry.isDirectory())
        throw Error("directory");
    return entry;
}
async function regular(path) {
    const entry = await metadata(path);
    if (entry && (!entry.isFile() || entry.nlink !== 1))
        throw Error("file");
    return entry;
}
const libraryKey = (project) => createHash("sha256").update(project.personalFile).digest("hex") + ".library";
const safeOpen = constants.O_NOFOLLOW | constants.O_NONBLOCK;
async function entry(file) {
    const dir = dirname(file);
    if ((await directory(dirname(dir))) && (await directory(dir)))
        return regular(file);
}
async function content(file) {
    const initial = await entry(file);
    if (!initial)
        return (await entry(file)) ? "changed" : null;
    const handle = await open(file, constants.O_RDONLY | safeOpen);
    try {
        const before = await handle.stat({ bigint: true });
        const bytes = await handle.readFile();
        const current = await entry(file);
        const after = await handle.stat({ bigint: true });
        if (!before.isFile() ||
            before.size !== after.size ||
            before.mtimeNs !== after.mtimeNs ||
            before.ctimeNs !== after.ctimeNs ||
            Number(after.dev) !== initial.dev ||
            Number(after.ino) !== initial.ino ||
            current?.dev !== initial.dev ||
            current.ino !== initial.ino)
            return "changed";
        return bytes;
    }
    finally {
        await handle.close();
    }
}
const read = async (file) => {
    let bytes;
    try {
        bytes = await content(file);
    }
    catch {
        return { error: "unreadable" };
    }
    if (bytes === "changed")
        return { error: "changed" };
    if (!bytes)
        return null;
    return decode(bytes);
};
function decode(bytes) {
    let raw = "";
    try {
        raw = new TextDecoder("utf-8", {
            fatal: true,
            ignoreBOM: true,
        }).decode(bytes);
        return { raw, document: parse(raw) };
    }
    catch (error) {
        if (error instanceof SyntaxError) {
            const line = syntaxLine(error.message, raw);
            if (line)
                return { error: "invalidJson", line };
        }
        return { error: "invalidJson" };
    }
}
async function writableDirectory(dir) {
    const info = await directory(dir);
    if (!info || !(info.mode & 0o222))
        throw Error("permission");
    await access(dir, constants.W_OK | constants.X_OK);
}
export async function checkMutation(path, operation = "save") {
    await writableDirectory(dirname(path));
    const entry = await regular(path);
    if (!entry && operation === "delete")
        throw Error("missing");
    if (!entry)
        return;
    if (!(entry.mode & 0o222))
        throw Error("permission");
    await (await open(path, constants.O_WRONLY | safeOpen)).close();
}
async function stage(dir, text, temps) {
    const temp = join(dir, `.${randomUUID()}.tmp`);
    const handle = await open(temp, "wx", 0o600);
    temps.push(temp);
    try {
        await handle.writeFile(text);
        await handle.sync();
    }
    finally {
        await handle.close();
    }
    if (!(await readFile(temp)).equals(Buffer.from(text)))
        throw Error("verification");
    return temp;
}
async function matches(file, previous) {
    const bytes = await content(file);
    if (bytes === "changed")
        return "unstable";
    return previous === null
        ? bytes === null
        : bytes?.equals(Buffer.from(previous));
}
async function cleanup(temps) {
    await Promise.all(temps.map((temp) => rm(temp, { force: true })));
}
export function createStorage(git) {
    async function outsideGit(dir) {
        let root = dir;
        while (!(await metadata(root)))
            root = dirname(root);
        const canonical = await realpath(root);
        if (typeof (await git(canonical, ["rev-parse", "--git-dir"])) === "string")
            throw Error("location");
        // A broken checkout can look like a non-repository to rev-parse.
        for (let path = canonical; path !== dirname(path); path = dirname(path)) {
            if (basename(path) === ".git" || (await metadata(join(path, ".git"))))
                throw Error("location");
        }
    }
    async function prepare(dir) {
        await directory(dirname(dir));
        await directory(dir);
        await outsideGit(dir);
    }
    async function privateDirectory(project, active, area = "shared") {
        const dir = join(dirname(dirname(project.personalFile)), area);
        await prepare(dir);
        if (active && !active())
            throw Error("closed");
        await mkdir(dir, { recursive: true, mode: 0o700 });
        const info = await directory(dir);
        if (!info || info.mode & 0o077 || info.uid !== process.getuid?.())
            throw Error("location");
        return { dir, dev: info.dev };
    }
    const lockDirectory = () => join(homedir(), ".pi", "agent-models-locks");
    async function acquire(locks, key, wait = true, active, reader = false) {
        if (active && !active())
            throw Error("closed");
        await mkdir(locks, { recursive: true, mode: 0o700 });
        const file = join(locks, `${key}.sqlite`);
        await writableDirectory(locks);
        const entry = await regular(file);
        if (entry) {
            if (!(entry.mode & 0o222))
                throw Error("permission");
            await access(file, constants.R_OK | constants.W_OK);
        }
        // The OS releases SQLite's exclusive local file lock even on SIGKILL.
        // No application data lives here. Never unlink the shared lock inode.
        const { DatabaseSync } = await import("node:sqlite");
        if (active && !active())
            throw Error("closed");
        const db = new DatabaseSync(file);
        for (let attempts = 0;; attempts++) {
            try {
                db.exec(reader ? "BEGIN; SELECT * FROM sqlite_schema" : "BEGIN EXCLUSIVE");
                return db;
            }
            catch (error) {
                // Yield on SQLITE_BUSY: the current holder can share our event loop.
                if (error.errcode !== 5 ||
                    !wait ||
                    attempts >= 100 ||
                    (active && !active())) {
                    db.close();
                    throw error;
                }
                await delay(10);
            }
        }
    }
    async function publishCopy(project, raw, active) {
        const temps = [];
        try {
            const { dir } = await privateDirectory(project, active);
            const copy = join(dir, `${project.project}.json`);
            const staged = await stage(dir, raw, temps);
            // A save already holds the writer lock. Serialize only copy publishers,
            // from the source recheck through installation, including ordinary views.
            const locks = lockDirectory();
            await prepare(locks);
            const db = await acquire(locks, `${project.project}.copy`, true, active);
            try {
                await checkMutation(copy);
                if ((await matches(sharedFile(project), raw)) !== true ||
                    (active && !active()))
                    return "changed";
                await rename(staged, copy);
                return true;
            }
            finally {
                db.close();
            }
        }
        finally {
            await cleanup(temps);
        }
    }
    function accessDenied(error) {
        if (error instanceof Error && error.message === "permission")
            return true;
        const { code, errcode } = error;
        // SQLITE_PERM, SQLITE_READONLY and SQLITE_CANTOPEN, not SQLITE_BUSY.
        return (["EACCES", "EPERM", "EROFS"].includes(code ?? "") ||
            [3, 8, 14].includes((errcode ?? 0) & 0xff));
    }
    async function locked(dir, locks, key, run, active) {
        try {
            await prepare(dir);
            if (locks !== dir)
                await prepare(locks);
        }
        catch (error) {
            if (accessDenied(error))
                return "permission";
            return "unsafeLocation";
        }
        let db;
        try {
            db = await acquire(locks, key, true, active);
        }
        catch (error) {
            if (accessDenied(error))
                return "permission";
            return "locked";
        }
        try {
            try {
                if (active && !active())
                    return "locked";
                await mkdir(dir, { recursive: true, mode: 0o700 });
            }
            catch {
                return "permission";
            }
            return await run();
        }
        finally {
            db.close();
        }
    }
    async function write(file, previous, next, staging, shared = false, createDirectory = false, publication) {
        const dir = dirname(file);
        try {
            if (!shared)
                await prepare(dir);
            if (createDirectory)
                await writableDirectory(dirname(dir));
            else
                await checkMutation(file);
        }
        catch {
            return "permission";
        }
        const backup = `${file}.bak`;
        const temps = [];
        try {
            const text = `${JSON.stringify(next, null, 2)}\n`;
            const staged = await stage(staging, text, temps).catch(() => null);
            if (!staged)
                return "stageFailed";
            if (!shared && previous !== null) {
                try {
                    await checkMutation(backup);
                    const copy = await stage(dir, previous, temps);
                    const match = await matches(file, previous);
                    if (match !== true)
                        return match === "unstable" ? "unstable" : "changed";
                    if (publication && !publication.active())
                        return "writeFailed";
                    await rename(copy, backup);
                    if ((await matches(backup, previous)) !== true)
                        return "backupFailed";
                }
                catch {
                    return "backupFailed";
                }
            }
            try {
                if (publication && !publication.active())
                    return "writeFailed";
                if (createDirectory)
                    await mkdir(dir, { mode: 0o700 });
                await checkMutation(file);
                const match = await matches(file, previous);
                if (match !== true)
                    return match === "unstable" ? "unstable" : "changed";
            }
            catch {
                return "permission";
            }
            try {
                if (publication && !publication.begin())
                    return "writeFailed";
                await rename(staged, file);
            }
            catch {
                return "renameFailed";
            }
            publication?.published(text);
            return "saved";
        }
        finally {
            await cleanup(temps);
        }
    }
    return {
        read,
        async holdLibrary(project) {
            const { dir: locks } = await privateDirectory(project, undefined, "library-locks");
            const db = await acquire(locks, libraryKey(project), false, undefined, true);
            return () => db.close();
        },
        async inspectRecovery(project) {
            const file = project.personalFile;
            const backup = file + ".bak";
            const dir = dirname(file);
            await prepare(dir);
            const damaged = await content(file);
            const info = await regular(backup);
            const copy = await content(backup);
            if (!info || !Buffer.isBuffer(copy) || !Buffer.isBuffer(damaged))
                return null;
            return {
                target: decode(damaged),
                backup: decode(copy),
                time: info.mtimeMs,
                async restore(publication) {
                    // Caller holds the project writer lock. A live named selection
                    // keeps a reader even after its editor closes.
                    const gate = await acquire((await privateDirectory(project, publication.active, "library-locks")).dir, libraryKey(project), false).catch(() => null);
                    if (!gate)
                        return "locked";
                    const temps = [];
                    try {
                        const staged = await stage(dir, copy.toString("utf8"), temps).catch(() => null);
                        if (!staged)
                            return "stageFailed";
                        await checkMutation(file);
                        const currentCopy = await content(backup);
                        const current = await content(file);
                        if (!Buffer.isBuffer(currentCopy) ||
                            !copy.equals(currentCopy) ||
                            !Buffer.isBuffer(current) ||
                            !damaged.equals(current))
                            return "changed";
                        if (!publication.begin())
                            return "writeFailed";
                        try {
                            await rename(staged, file);
                        }
                        catch {
                            return "renameFailed";
                        }
                        publication.published(copy.toString("utf8"));
                        return "saved";
                    }
                    catch {
                        return "permission";
                    }
                    finally {
                        gate.close();
                        await cleanup(temps);
                    }
                },
            };
        },
        sharedFile,
        newPresetId: randomUUID,
        async acquireEditor(project) {
            const locks = lockDirectory();
            try {
                await prepare(locks);
            }
            catch (error) {
                return accessDenied(error) ? "permission" : "unsafeLocation";
            }
            try {
                const db = await acquire(locks, `${project.project}.editor`, false);
                return () => db.close();
            }
            catch (error) {
                if (accessDenied(error))
                    return "permission";
                return error.errcode === 5
                    ? "editorBusy"
                    : "locked";
            }
        },
        async remember(project, raw, active) {
            try {
                return await publishCopy(project, raw, active);
            }
            catch {
                // Only a still-verifiable original can be used after copy failure.
                try {
                    return (await matches(sharedFile(project), raw)) === true
                        ? false
                        : "changed";
                }
                catch {
                    return "unreadable";
                }
            }
        },
        language: {
            lock(file, run, active) {
                const dir = dirname(file);
                return locked(dir, dir, "settings", run, active);
            },
            replace(file, previous, language, publication) {
                return write(file, previous, { version: 1, language }, dirname(file), false, false, publication);
            },
        },
        lock(project, run, active) {
            return locked(dirname(project.personalFile), lockDirectory(), project.project, run, active);
        },
        async replace(project, previous, next, scope = "personal", publication) {
            const shared = scope === "project";
            if (shared && next.version !== 1)
                return "writeFailed";
            const file = shared ? sharedFile(project) : project.personalFile;
            const dir = dirname(file);
            let staging = dir;
            let createDirectory = false;
            if (shared) {
                try {
                    const location = await privateDirectory(project, publication?.active);
                    const parent = await directory(dir);
                    createDirectory = !parent;
                    const target = parent ?? (await directory(project.sharedRoot));
                    if (target?.dev !== location.dev)
                        return "unsafeLocation";
                    staging = location.dir;
                }
                catch {
                    return "unsafeLocation";
                }
            }
            return write(file, previous, next, staging, shared, createDirectory, publication);
        },
    };
}
