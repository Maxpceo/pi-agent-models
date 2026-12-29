import { registerMenu } from "./wire.js";
export declare const version: string;
export declare function activate(pi: Parameters<typeof registerMenu>[0], catalog?: {
    projectRoot: string;
    catalogDir: string;
}): void;
