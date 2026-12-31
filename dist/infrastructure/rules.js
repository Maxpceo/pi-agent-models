import { constants } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import { metadata, within } from "./paths.js";
import { syntaxLine } from "./syntax-line.js";
// The only valid document is a flat object with exactly three keys. Count
// members before JSON.parse can collapse duplicates (including escaped keys).
function memberCount(text) {
    let count = 0, quoted = false;
    for (let i = 0; i < text.length; i++) {
        const char = text[i];
        if (quoted && char === "\\")
            i++;
        else if (char === '"')
            quoted = !quoted;
        else if (!quoted && char === ":")
            count++;
    }
    return count;
}
function identifiers(values, pattern) {
    return (Array.isArray(values) &&
        values.every((value) => typeof value === "string" && pattern.test(value)));
}
function parseRules(bytes) {
    let text = "";
    try {
        text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
        const document = JSON.parse(text);
        if (memberCount(text) === 3) {
            const { version, deniedProviders, deniedModels } = document;
            if (version === 1 &&
                identifiers(deniedProviders, /^[a-zA-Z0-9._-]+$/) &&
                identifiers(deniedModels, /^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+$/))
                return { deniedProviders, deniedModels };
        }
    }
    catch (error) {
        if (error instanceof SyntaxError) {
            const line = syntaxLine(error.message, text);
            if (line)
                return { error: "invalidRules", line };
        }
    }
    return { error: "invalidRules" };
}
function sameFile(first, second) {
    return first.dev === second.dev && first.ino === second.ino;
}
// Check both the directory entry and its destination: an in-root symlink is
// allowed, but a different directory at the same path isn't the one checked.
async function inspect(root, path, entry) {
    const resolved = await realpath(path);
    if (!within(root, resolved))
        throw Error();
    const target = entry.isSymbolicLink() ? await stat(resolved) : entry;
    return {
        resolved,
        target,
        async unchanged() {
            return ((await realpath(path)) === resolved &&
                sameFile(entry, await lstat(path)) &&
                sameFile(target, await stat(path)));
        },
    };
}
export async function readRules(sharedRoot) {
    const absent = {
        deniedProviders: [],
        deniedModels: [],
        absent: true,
    };
    const uncertain = { error: "unreadableRules", cause: "uncertain" };
    const unreadable = { error: "unreadableRules" };
    try {
        const root = await inspect(sharedRoot, sharedRoot, await lstat(sharedRoot));
        if (root.resolved !== sharedRoot || !root.target.isDirectory())
            return unreadable;
        const dir = join(sharedRoot, ".pi");
        const folder = await metadata(dir);
        if (!folder)
            return !(await metadata(dir)) && (await root.unchanged())
                ? absent
                : uncertain;
        const parent = await inspect(sharedRoot, dir, folder);
        if (!parent.target.isDirectory())
            return unreadable;
        const stable = async () => (await parent.unchanged()) && (await root.unchanged());
        const path = join(dir, "agent-models.rules.json");
        const entry = await metadata(path);
        if (!entry)
            return !(await metadata(path)) && (await stable()) ? absent : uncertain;
        const rules = await inspect(sharedRoot, path, entry);
        if (!rules.target.isFile() || !(await stable()))
            return unreadable;
        const file = await open(rules.resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
        try {
            const unchanged = async () => (await rules.unchanged()) && (await stable());
            const actual = await file.stat();
            if (!actual.isFile() ||
                !sameFile(rules.target, actual) ||
                !(await unchanged()))
                return unreadable;
            const before = await file.stat({ bigint: true });
            const bytes = await file.readFile();
            const after = await file.stat({ bigint: true });
            if (before.size !== after.size ||
                before.mtimeNs !== after.mtimeNs ||
                before.ctimeNs !== after.ctimeNs)
                return unreadable;
            return (await unchanged()) ? parseRules(bytes) : unreadable;
        }
        finally {
            await file.close();
        }
    }
    catch (error) {
        const code = error?.code;
        if (code === "EACCES" || code === "EPERM")
            return { ...unreadable, cause: "access" };
        return unreadable;
    }
}
