import { lstat, readdir, readFile, realpath } from "node:fs/promises";
import { isAbsolute, join, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { DefaultPackageManager, getAgentDir, ProjectTrustStore, SettingsManager, } from "@earendil-works/pi-coding-agent";
import { findProject, gitRead } from "../infrastructure/index.js";
const repository = "github.com/Maxpceo/pi-agent-models";
const prefix = `git:${repository}@v`;
const release = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)$/u;
export function pin(version) {
    if (typeof version !== "string" || !release.test(version))
        throw Error("Invalid release");
    return prefix + version;
}
class Mismatch extends Error {
}
async function regular(path) {
    const info = await lstat(path);
    if (!info.isFile() || info.nlink !== 1 || (await realpath(path)) !== path)
        throw Error("Invalid package path");
    return path;
}
export function trusted(ctx, ...roots) {
    const agentDir = getAgentDir();
    const trust = new ProjectTrustStore(agentDir);
    if (!ctx.isProjectTrusted() ||
        !isAbsolute(agentDir) ||
        [ctx.cwd, ...roots].some((root) => trust.get(root) !== true))
        throw Error("Unconfirmed project trust");
    return agentDir;
}
export async function settings(cwd, agentDir) {
    const file = join(cwd, ".pi/settings.json");
    let raw;
    try {
        await regular(file);
        raw = await readFile(file, "utf8");
        // Pi's JSON reader takes the last duplicate; ambiguous pins are not declarations.
        let members = 0;
        JSON.parse(raw, (_, value) => {
            if (value && typeof value === "object" && !Array.isArray(value))
                members += Object.keys(value).length;
            return value;
        });
        if (members !==
            (raw.match(/"(?:[^"\\]|\\.)*"|:/gu)?.filter((t) => t === ":").length ?? 0))
            throw Error("Ambiguous project settings");
    }
    catch (error) {
        if (error.code !== "ENOENT")
            throw error;
    }
    const settingsManager = SettingsManager.create(cwd, agentDir);
    if (settingsManager.drainErrors().length)
        throw Error("Cannot read Pi settings");
    const sources = (settingsManager.getProjectSettings().packages ?? [])
        .map((item) => (typeof item === "string" ? item : item.source))
        .filter((source) => {
        // Use Pi's own repository comparison (including SSH aliases), never a
        // substring or the cache path. Removal only touches a disposable copy.
        if (source.split("@")[0] === `npm:${repository}`)
            throw Error("Invalid project pin");
        const probe = new DefaultPackageManager({
            cwd,
            agentDir,
            settingsManager: SettingsManager.inMemory({ packages: [source] }),
        });
        return probe.removeSourceFromSettings(`git:${repository}`);
    });
    if (sources.length > 1)
        throw Error("Ambiguous release");
    const source = sources[0];
    if (source && pin(source.slice(prefix.length)) !== source)
        throw Error("Invalid project pin");
    return {
        source,
        raw,
        settingsManager,
        manager: new DefaultPackageManager({
            cwd,
            agentDir,
            settingsManager,
            commandOutput: "capture",
        }),
    };
}
// All consumers start from Pi's project API, never its on-disk cache convention.
export async function locate(ctx, catalog) {
    const agentDir = trusted(ctx);
    const project = await findProject({ ...catalog, cwd: ctx.cwd });
    if ("error" in project)
        throw Error("Unverified project");
    const { taskRoot, sharedRoot } = project;
    trusted(ctx, taskRoot, sharedRoot, ...(catalog?.catalogDir ? [project.catalogDir] : []));
    const { source, manager } = await settings(sharedRoot, agentDir);
    if (!source)
        throw Error("Not connected");
    if (taskRoot !== sharedRoot &&
        (await settings(taskRoot, agentDir)).source !== source)
        throw new Mismatch();
    return verifyRelease(manager, sharedRoot, source);
}
export async function verifyRelease(manager, sharedRoot, source) {
    const version = source.slice(prefix.length);
    const path = manager.getInstalledPath(source, "project");
    if (!path?.startsWith(sharedRoot + sep) ||
        (await realpath(path)) !== path ||
        (await realpath(join(path, "node_modules/yaml"))) !==
            join(path, "node_modules/yaml"))
        throw Error("No verified project package");
    const entry = (file) => regular(join(path, file));
    const yaml = join(path, "node_modules/yaml");
    const dependency = JSON.parse(await readFile(await regular(join(yaml, "package.json")), "utf8"));
    const exports = dependency.exports?.["."];
    if (dependency.name !== "yaml" ||
        exports?.node !== "./dist/index.js" ||
        Object.keys(exports).find((key) => key !== "types") !== "node")
        throw Error("Invalid YAML entry");
    await regular(join(yaml, "dist/index.js"));
    // The Node entry requires other files throughout dist, not just index.js.
    for (const item of await readdir(join(yaml, "dist"), {
        recursive: true,
        withFileTypes: true,
    })) {
        if (!item.isDirectory())
            await regular(join(item.parentPath, item.name));
    }
    const manifest = JSON.parse(await readFile(await entry("package.json"), "utf8"));
    if (manifest.name !== "pi-agent-models" ||
        manifest.version !== version ||
        manifest.exports !== "./dist/startup/index.js" ||
        manifest.types !== "./dist/startup/index.d.ts" ||
        manifest.bin?.["pi-agent-models"] !== "./dist/startup/bin.js")
        throw new Mismatch();
    const git = (...args) => gitRead(path, args);
    const head = await git("rev-parse", "HEAD");
    if (typeof head !== "string" ||
        (await git("rev-parse", "--show-toplevel")) !== `${path}\n` ||
        (await git("config", "--get", "remote.origin.url")) !==
            `https://${repository}\n` ||
        (await git("rev-parse", `refs/tags/v${version}^{commit}`)) !== head ||
        (await git("status", "--porcelain", "--ignored", "--untracked-files=all", "--", "dist", "package.json")) !== "")
        throw new Mismatch();
    return Object.freeze({
        version,
        head,
        path,
        api: await entry(manifest.exports),
        types: await entry(manifest.types),
        cli: await entry(manifest.bin["pi-agent-models"]),
        menu: pathToFileURL(await entry("dist/startup/menu.js")).href,
    });
}
function explicitCatalog(pi) {
    let answer;
    let count = 0;
    pi.events.emit("agent-models:project", (value) => {
        count++;
        answer = value;
    });
    if (!count)
        return;
    if (count !== 1 ||
        !answer ||
        typeof answer !== "object" ||
        !("projectRoot" in answer) ||
        !("catalogDir" in answer) ||
        typeof answer.projectRoot !== "string" ||
        typeof answer.catalogDir !== "string" ||
        !isAbsolute(answer.projectRoot) ||
        !isAbsolute(answer.catalogDir))
        throw Error("Invalid project context");
    return { projectRoot: answer.projectRoot, catalogDir: answer.catalogDir };
}
const mismatch = "Version mismatch. Check the project pin and installation.\nВерсии не совпадают. Проверьте закреплённый выпуск и установку.";
export default function loader(pi) {
    pi.on("session_start", async (_, ctx) => {
        if (!ctx.isProjectTrusted() ||
            pi.getCommands().some((c) => c.name === "agent-models"))
            return;
        try {
            const catalog = explicitCatalog(pi);
            const target = await locate(ctx, catalog);
            const entry = await import(target.menu);
            if (entry.version !== target.version)
                throw new Mismatch();
            const registerCommand = (name, options) => {
                if (name !== "agent-models")
                    throw Error("Invalid command");
                pi.registerCommand(name, {
                    ...options,
                    description: `pi-agent-models v${target.version}`,
                    async handler(args, command) {
                        try {
                            const current = await locate(command, catalog);
                            if (current.head !== target.head ||
                                current.menu !== target.menu ||
                                current.version !== target.version)
                                throw new Mismatch();
                        }
                        catch {
                            command.ui.notify(mismatch, "error");
                            return;
                        }
                        await options.handler(args, command);
                    },
                });
            };
            entry.activate({ registerCommand, on: pi.on.bind(pi) }, catalog);
        }
        catch (error) {
            if (error instanceof Mismatch)
                pi.registerCommand("agent-models", {
                    async handler(_, command) {
                        command.ui.notify(mismatch, "error");
                    },
                });
        }
    });
}
