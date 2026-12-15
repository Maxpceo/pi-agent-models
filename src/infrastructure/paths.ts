import { lstat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import type { Project } from "../application/index.js";

export function sharedFile({ sharedRoot }: Pick<Project, "sharedRoot">) {
	return join(sharedRoot, ".pi/agent-models.json");
}

export function within(root: string, path: string) {
	const diff = relative(root, path);
	return !isAbsolute(diff) && diff !== ".." && !diff.startsWith(`..${sep}`);
}
export async function metadata(path: string) {
	try {
		return await lstat(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}
