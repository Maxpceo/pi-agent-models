import { constants, type Stats } from "node:fs";
import { lstat, open, realpath, stat } from "node:fs/promises";
import { join } from "node:path";
import type { Rules } from "../domain/index.js";
import { metadata, within } from "./paths.js";

// The only valid document is a flat object with exactly three keys. Count
// members before JSON.parse can collapse duplicates (including escaped keys).
function memberCount(text: string) {
	let count = 0,
		quoted = false;
	for (let i = 0; i < text.length; i++) {
		const char = text[i];
		if (quoted && char === "\\") i++;
		else if (char === '"') quoted = !quoted;
		else if (!quoted && char === ":") count++;
	}
	return count;
}
function identifiers(values: unknown, pattern: RegExp): values is string[] {
	return (
		Array.isArray(values) &&
		values.every((value) => typeof value === "string" && pattern.test(value))
	);
}
function parseRules(bytes: Uint8Array): Rules {
	try {
		const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
		if (memberCount(text) === 3) {
			const { version, deniedProviders, deniedModels } = JSON.parse(text);
			if (
				version === 1 &&
				identifiers(deniedProviders, /^[a-zA-Z0-9._-]+$/) &&
				identifiers(deniedModels, /^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+$/)
			)
				return { deniedProviders, deniedModels };
		}
	} catch {
		return { error: "invalidRules" };
	}
	return { error: "invalidRules" };
}

function sameFile(first: Stats, second: Stats) {
	return first.dev === second.dev && first.ino === second.ino;
}

// Check both the directory entry and its destination: an in-root symlink is
// allowed, but a different directory at the same path isn't the one checked.
async function inspect(root: string, path: string, entry: Stats) {
	const resolved = await realpath(path);
	if (!within(root, resolved)) throw Error();
	const target = entry.isSymbolicLink() ? await stat(resolved) : entry;
	return {
		resolved,
		target,
		async unchanged() {
			return (
				(await realpath(path)) === resolved &&
				sameFile(entry, await lstat(path)) &&
				sameFile(target, await stat(path))
			);
		},
	};
}

export async function readRules(sharedRoot: string): Promise<Rules> {
	const absent = { deniedProviders: [], deniedModels: [] };
	const unreadable = { error: "unreadableRules" } as const;
	try {
		const root = await inspect(sharedRoot, sharedRoot, await lstat(sharedRoot));
		if (root.resolved !== sharedRoot || !root.target.isDirectory())
			return unreadable;
		const dir = join(sharedRoot, ".pi");
		const folder = await metadata(dir);
		if (!folder)
			return !(await metadata(dir)) && (await root.unchanged())
				? absent
				: unreadable;
		const parent = await inspect(sharedRoot, dir, folder);
		if (!parent.target.isDirectory()) return unreadable;
		const stable = async () =>
			(await parent.unchanged()) && (await root.unchanged());
		const path = join(dir, "agent-models.rules.json");
		const entry = await metadata(path);
		if (!entry)
			return !(await metadata(path)) && (await stable()) ? absent : unreadable;
		const rules = await inspect(sharedRoot, path, entry);
		if (!rules.target.isFile() || !(await stable())) return unreadable;
		const file = await open(
			rules.resolved,
			constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
		);
		try {
			const unchanged = async () =>
				(await rules.unchanged()) && (await stable());
			const actual = await file.stat();
			if (
				!actual.isFile() ||
				!sameFile(rules.target, actual) ||
				!(await unchanged())
			)
				return unreadable;
			const before = await file.stat({ bigint: true });
			const bytes = await file.readFile();
			const after = await file.stat({ bigint: true });
			if (
				before.size !== after.size ||
				before.mtimeNs !== after.mtimeNs ||
				before.ctimeNs !== after.ctimeNs
			)
				return unreadable;
			return (await unchanged()) ? parseRules(bytes) : unreadable;
		} finally {
			await file.close();
		}
	} catch {
		return unreadable;
	}
}
