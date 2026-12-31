import type { LanguageStorage } from "../application/index.js";
export { findProject, gitRead } from "./project.js";
export declare function readCatalog(dir: string): Promise<{
    entries: import("../domain/index.js").CatalogEntry[];
    malformed: string[];
}>;
export { readRules } from "./rules.js";
export { checkMutation } from "./storage.js";
export declare const storage: import("../application/index.js").Storage & {
    language: Pick<LanguageStorage, "lock" | "replace">;
};
export declare const languageStorage: LanguageStorage;
