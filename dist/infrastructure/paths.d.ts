import type { Project } from "../application/index.js";
export declare function sharedFile({ sharedRoot }: Pick<Project, "sharedRoot">): string;
export declare function within(root: string, path: string): boolean;
export declare function metadata(path: string): Promise<import("fs").Stats | undefined>;
