import type { LanguageStorage, Storage } from "../application/index.js";
export declare function checkMutation(path: string, operation?: "save" | "delete"): Promise<void>;
export declare function createStorage(git: (cwd: string, args: string[]) => Promise<unknown>): Storage & {
    language: Pick<LanguageStorage, "lock" | "replace">;
};
