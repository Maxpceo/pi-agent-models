import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile, } from "node:fs/promises";
import { join } from "node:path";
import manifest from "../../package.json" with { type: "json" };
import { findProject, gitRead } from "../infrastructure/index.js";
import { locate, pin, settings, trusted, verifyRelease } from "./loader.js";
async function directory(path) {
    try {
        if (!(await lstat(path)).isDirectory() || (await realpath(path)) !== path)
            throw Error("Unsafe installation directory");
        return true;
    }
    catch (error) {
        if (error.code === "ENOENT")
            return false;
        throw error;
    }
}
async function profileLoader(agent, publish) {
    const extensions = join(agent, "extensions"), target = join(extensions, "agent-models");
    await directory(extensions);
    const build = new URL("../../dist/", import.meta.url);
    const files = new Map([
        [
            "package.json",
            Buffer.from(JSON.stringify({
                type: "module",
                pi: { extensions: ["./startup/loader.js"] },
            })),
        ],
        ["startup/loader.js", await readFile(new URL("startup/loader.js", build))],
        // Only the discovery subset of the infrastructure interface belongs in the profile.
        [
            "infrastructure/index.js",
            await readFile(new URL("infrastructure/project.js", build)),
        ],
        [
            "infrastructure/paths.js",
            await readFile(new URL("infrastructure/paths.js", build)),
        ],
    ]);
    if (await directory(target)) {
        const entries = await readdir(target, { recursive: true });
        if (entries.length !== files.size + 2)
            throw Error("Unexpected loader contents");
        for (const [name, bytes] of files) {
            const path = join(target, name);
            if ((await realpath(path)) !== path ||
                !(await lstat(path)).isFile() ||
                !bytes.equals(await readFile(path)))
                throw Error("Different loader");
        }
        return;
    }
    if (!publish)
        return;
    await mkdir(extensions, { recursive: true, mode: 0o700 });
    const temp = await mkdtemp(join(agent, ".agent-models-"));
    try {
        for (const sub of ["startup", "infrastructure"])
            await mkdir(join(temp, sub), { mode: 0o700 });
        for (const [name, bytes] of files)
            await writeFile(join(temp, name), bytes, { flag: "wx", mode: 0o600 });
        await rename(temp, target);
    }
    finally {
        await rm(temp, { recursive: true, force: true });
    }
}
// Pi only reports paths for installed packages. Give it a fresh project root,
// then publish its generated tree without following existing destination links.
async function publishTree(from, to, checkout) {
    for (const item of await readdir(from, { withFileTypes: true })) {
        const src = join(from, item.name);
        const dest = join(to, item.name);
        if (item.isDirectory()) {
            if (!(await directory(dest)))
                await rename(src, dest);
            else if (src === checkout)
                throw Error("Installation already exists");
            else
                await publishTree(src, dest, checkout);
        }
        else if (item.isFile()) {
            // Preserve an existing ignore file, but never accept a redirect.
            const info = await lstat(dest).catch((error) => {
                if (error.code !== "ENOENT")
                    throw error;
            });
            if (!info)
                await rename(src, dest);
            else if (!info.isFile() || info.nlink !== 1)
                throw Error("Unsafe installation file");
        }
        else
            throw Error("Unexpected installation contents");
    }
}
export async function install(ctx) {
    const agent = await realpath(trusted(ctx));
    const cwd = await realpath(ctx.cwd);
    if (typeof (await gitRead(agent, ["rev-parse", "--git-dir"])) === "string")
        throw Error("Profile in Git");
    const git = typeof (await gitRead(cwd, ["rev-parse", "--git-dir"])) === "string";
    // Installation is explicitly invoked at the root; no role catalog is needed yet.
    const root = git ? undefined : { projectRoot: cwd };
    const project = await findProject({ cwd, ...root });
    if ("error" in project || project.sharedRoot !== cwd)
        throw Error("Install at the shared root");
    await profileLoader(agent, false);
    const pi = join(cwd, ".pi");
    await directory(pi);
    const { source, manager, raw } = await settings(cwd, agent);
    const desired = pin(manifest.version);
    if (source && source !== desired)
        throw Error("Already pinned");
    const unchangedSettings = async () => {
        const current = await settings(cwd, agent);
        if (current.raw !== raw || current.source !== source)
            throw Error("Project settings changed");
        return current;
    };
    if (!manager.getInstalledPath(desired, "project")) {
        await mkdir(pi, { recursive: true });
        const stage = await mkdtemp(join(pi, ".agent-models-"));
        try {
            const staged = await settings(stage, agent);
            await staged.manager.install(desired, { local: true });
            const target = await verifyRelease(staged.manager, stage, desired);
            await directory(pi);
            await unchangedSettings();
            await publishTree(stage, cwd, target.path);
        }
        finally {
            await rm(stage, { recursive: true, force: true });
        }
    }
    await verifyRelease(manager, cwd, desired);
    await profileLoader(agent, true);
    if (!source) {
        // Pi persists the entire packages array. Never publish a pre-download snapshot.
        const { manager, settingsManager } = await unchangedSettings();
        manager.addSourceToSettings(desired, { local: true });
        await settingsManager.flush();
        if (settingsManager.drainErrors().length)
            throw Error("Could not write pin");
    }
    const target = await locate(ctx, root);
    if (target.version !== manifest.version)
        throw Error("Wrong release");
}
export default function setup(pi) {
    pi.registerFlag("install-agent-models", { type: "boolean" });
    pi.on("session_start", async (_, ctx) => {
        if (pi.getFlag("install-agent-models") !== true)
            return;
        await install(ctx);
        console.log(`installed pi-agent-models v${manifest.version}`);
    });
}
