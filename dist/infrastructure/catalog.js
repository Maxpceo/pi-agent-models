import { readdir, readFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { parse } from "yaml";
const identifier = (v) => typeof v === "string" && v.trim() !== "" && !/\p{Cc}/u.test(v);
function description(bytes) {
    try {
        const text = new TextDecoder("utf-8", { fatal: true })
            .decode(bytes)
            .replace(/\r\n?/g, "\n");
        const end = text.indexOf("\n---", 3);
        if (!text.startsWith("---") || end < 0)
            return null;
        const data = parse(text.slice(4, end), { logLevel: "error" });
        if (!data ||
            typeof data !== "object" ||
            !("name" in data) ||
            !identifier(data.name) ||
            !("description" in data) ||
            typeof data.description !== "string" ||
            !data.description.trim())
            return null;
        if (!("group" in data))
            return { name: data.name, group: null };
        return identifier(data.group)
            ? { name: data.name, group: data.group }
            : null;
    }
    catch {
        return null;
    }
}
export async function readCatalog(dir) {
    if ((await realpath(dir)) !== dir)
        throw Error("Redirected catalog");
    const entries = [];
    const malformed = [];
    const files = await readdir(dir, { withFileTypes: true });
    for (const file of files.sort((a, b) => (a.name < b.name ? -1 : 1))) {
        if (!file.name.endsWith(".md") || file.isDirectory())
            continue;
        const entry = file.isFile()
            ? description(await readFile(join(dir, file.name)))
            : null;
        if (entry)
            entries.push(entry);
        else
            malformed.push(file.name);
    }
    return { entries, malformed };
}
