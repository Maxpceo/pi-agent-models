import { lstat } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";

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
