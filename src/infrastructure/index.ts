import { join } from "node:path";
import type { LanguageStorage } from "../application/index.js";
import {
	canonicalProfile,
	gitRead,
	personalFile,
	profilePath,
} from "./project.js";

export { findProject, gitRead } from "./project.js";
// Setup runs from a ready Git checkout before Pi installs the catalog parser.
export async function readCatalog(dir: string) {
	return (await import("./catalog.js")).readCatalog(dir);
}
export { readRules } from "./rules.js";
export { checkMutation } from "./storage.js";

import { createStorage } from "./storage.js";
export const storage = createStorage(gitRead);

export const languageStorage: LanguageStorage = {
	...storage.language,
	read: storage.read,
	async file(project) {
		const profile = await canonicalProfile(profilePath());
		if (
			project &&
			personalFile(profile, project.project) !== project.personalFile
		)
			throw Error("profile");
		return join(profile, "agent-models/settings.json");
	},
	auto() {
		const { LC_ALL, LC_MESSAGES, LANG } = process.env;
		return /^ru(?:[-_][a-z]{2})?(?:\.[a-z0-9-]+)?(?:@[a-z0-9-]+)?$/iu.test(
			LC_ALL || LC_MESSAGES || LANG || "",
		)
			? "ru"
			: "en";
	},
};
