import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { metadata, sharedFile, within } from "./paths.js";
const run = promisify(execFile);
export async function gitRead(cwd, args) {
    try {
        const { stdout } = await run("git", args, {
            cwd,
            encoding: "utf8",
            timeout: 5000,
            env: {
                PATH: process.env.PATH,
                HOME: homedir(),
                LC_ALL: "C",
                GIT_OPTIONAL_LOCKS: "0",
            },
        });
        return stdout;
    }
    catch (error) {
        const { code, stderr } = error;
        if (code === 128 &&
            stderr ===
                "fatal: not a git repository (or any of the parent directories): .git\n")
            return null;
        if (code === 128 && typeof stderr === "string") {
            // Git reports the first parent on the other device, not the last directory searched.
            const match = /^fatal: not a git repository \(or any parent up to mount point ([^\r\n]+)\)\nStopping at filesystem boundary \(GIT_DISCOVERY_ACROSS_FILESYSTEM not set\)\.\n$/u.exec(stderr);
            const stopBefore = match?.[1];
            if (stopBefore &&
                isAbsolute(stopBefore) &&
                stopBefore !== cwd &&
                within(stopBefore, cwd) &&
                resolve(stopBefore) === stopBefore)
                return { stopBefore };
        }
        throw error;
    }
}
export function profilePath() {
    const raw = process.env.PI_CODING_AGENT_DIR || "~/.pi/agent";
    if (/\p{Cc}/u.test(raw))
        throw Error();
    const value = raw.startsWith("file://") ? fileURLToPath(raw) : raw;
    if (/\p{Cc}/u.test(value))
        throw Error();
    if (value === "~")
        return homedir();
    if (value.startsWith("~/"))
        return join(homedir(), value.slice(2));
    if (!isAbsolute(value))
        throw Error();
    return value;
}
async function canonicalIfPresent(path) {
    return (await metadata(path)) ? realpath(path) : path;
}
// Keep the same identity when a lock creates a missing profile below a link.
export async function canonicalProfile(root) {
    const suffix = [];
    while (!(await metadata(root))) {
        suffix.unshift(basename(root));
        root = dirname(root);
    }
    return join(await realpath(root), ...suffix);
}
async function nearest(cwd, personal, stopBefore) {
    let marker = null;
    for (let root = cwd;; root = dirname(root)) {
        if (root === stopBefore)
            return marker;
        const pi = join(root, ".pi");
        const agents = join(pi, "agents");
        const settings = sharedFile({ sharedRoot: root });
        // A broken repository can also produce Git's "not a repository" diagnostic.
        if (await metadata(join(root, ".git")))
            return { error: "git" };
        if (!marker &&
            (await metadata(pi))?.isDirectory() &&
            ((!personal.some((path) => within(path, agents)) &&
                (await metadata(agents))?.isDirectory()) ||
                (!personal.some((path) => within(path, settings)) &&
                    (await metadata(settings))?.isFile())))
            marker = root;
        if (root === dirname(root))
            return marker;
    }
}
async function gitPath(output) {
    if (typeof output !== "string" ||
        !isAbsolute(output) ||
        !output.endsWith("\n") ||
        output.slice(0, -1).includes("\n"))
        throw Error();
    return realpath(output.slice(0, -1));
}
const common = ["rev-parse", "--path-format=absolute", "--git-common-dir"];
const top = ["rev-parse", "--show-toplevel"];
async function gitRoots(cwd, output, read) {
    const identity = await gitPath(output);
    const taskRoot = await gitPath(await read(cwd, top));
    const list = await read(cwd, ["worktree", "list", "--porcelain", "-z"]);
    if (typeof list !== "string" || !list.endsWith("\0\0"))
        throw Error();
    // Git lists the main worktree first. A linked checkout shares common-dir but not git-dir.
    const paths = list
        .slice(0, -2)
        .split("\0\0")
        .map((row) => {
        const match = /^worktree ([^\0]+)\0HEAD [a-f0-9]+\0/u.exec(row);
        if (!match?.[1] || !isAbsolute(match[1]) || row.includes("\0worktree "))
            throw Error();
        return match[1];
    });
    if (!paths[0] || new Set(paths).size !== paths.length)
        throw Error();
    const sharedRoot = await realpath(paths[0]);
    // A copied .git pointer can resolve to the right common directory without a registered checkout.
    let taskMatches = Number(sharedRoot === taskRoot);
    for (const path of paths.slice(1)) {
        const resolved = await realpath(path).catch(() => null);
        if (resolved === sharedRoot)
            throw Error();
        if (resolved === taskRoot)
            taskMatches++;
    }
    if (taskMatches !== 1 ||
        !within(taskRoot, cwd) ||
        (await gitPath(await read(sharedRoot, top))) !== sharedRoot ||
        (await gitPath(await read(sharedRoot, common))) !== identity ||
        (await gitPath(await read(sharedRoot, ["rev-parse", "--absolute-git-dir"]))) !== identity)
        throw Error();
    if (taskRoot !== sharedRoot) {
        // The checkout list alone does not tie this task's .git pointer to its own record.
        const admin = await gitPath(await read(cwd, ["rev-parse", "--path-format=absolute", "--git-dir"]));
        if (dirname(admin) !== (await realpath(join(identity, "worktrees"))))
            throw Error();
        const backLink = (await readFile(join(admin, "gitdir"), "utf8")).replace(/\r?\n$/u, "");
        if ((await realpath(resolve(admin, backLink))) !== join(taskRoot, ".git"))
            throw Error();
    }
    return { identity, taskRoot, sharedRoot };
}
export function personalFile(profile, project) {
    return join(profile, "agent-models/projects", `${project}.json`);
}
export async function findProject(request, read = gitRead) {
    let error = "project";
    try {
        if (!isAbsolute(request.cwd))
            return { error };
        const cwd = await realpath(request.cwd);
        const profile = profilePath();
        const profileDir = await canonicalProfile(profile);
        if ((await metadata(profileDir))?.isDirectory() === false)
            return { error };
        const personal = [profileDir];
        error = "git";
        const output = await read(cwd, common);
        error = "project";
        if (typeof output !== "string" || !request.suppliedCatalog) {
            const homePi = join(homedir(), ".pi");
            try {
                personal.push(await canonicalIfPresent(homePi));
            }
            catch (cause) {
                // A dangling default link has no target to exclude. Keep its lexical path
                // excluded and never ignore failures resolving the selected profile.
                if (!request.suppliedCatalog ||
                    cause.code !== "ENOENT")
                    throw cause;
                personal.push(homePi);
            }
        }
        let identity, taskRoot, sharedRoot;
        if (typeof output === "string") {
            if (request.projectRoot)
                return { error: "project" };
            error = "main";
            ({ identity, taskRoot, sharedRoot } = await gitRoots(cwd, output, read));
        }
        else {
            const stopBefore = output?.stopBefore;
            const marker = await nearest(cwd, personal, stopBefore);
            if (marker && typeof marker !== "string")
                return marker;
            if (request.projectRoot && !isAbsolute(request.projectRoot))
                return { error };
            const root = request.projectRoot
                ? await realpath(request.projectRoot)
                : marker;
            if (!root ||
                !within(root, cwd) ||
                (stopBefore && within(root, stopBefore)) ||
                (marker && root !== marker) ||
                personal.some((path) => within(path, root)))
                return { error };
            identity = taskRoot = sharedRoot = root;
        }
        error = "project";
        let catalogDir = join(taskRoot, ".pi/agents");
        if (request.catalogDir) {
            if (!isAbsolute(request.catalogDir))
                return { error };
            catalogDir = await realpath(request.catalogDir);
            if (!within(taskRoot, catalogDir))
                return { error };
        }
        if (!request.suppliedCatalog &&
            personal.some((path) => within(path, catalogDir)))
            return { error };
        const project = createHash("sha256").update(identity, "utf8").digest("hex");
        return {
            project,
            git: typeof output === "string",
            sharedRoot,
            taskRoot,
            catalogDir,
            profile,
            personalFile: personalFile(profileDir, project),
        };
    }
    catch {
        return { error };
    }
}
