import { lstat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
export function sharedFile({ sharedRoot }) {
    return join(sharedRoot, ".pi/agent-models.json");
}
export function within(root, path) {
    const diff = relative(root, path);
    return !isAbsolute(diff) && diff !== ".." && !diff.startsWith(`..${sep}`);
}
export async function metadata(path) {
    try {
        return await lstat(path);
    }
    catch (error) {
        if (error.code === "ENOENT")
            return undefined;
        throw error;
    }
}
