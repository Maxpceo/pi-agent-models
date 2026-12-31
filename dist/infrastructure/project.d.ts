import type { Project, ProjectError, ProjectRequest } from "../application/index.js";
export declare function gitRead(cwd: string, args: string[]): Promise<string | {
    stopBefore: string;
} | null>;
export declare function profilePath(): string;
export declare function canonicalProfile(root: string): Promise<string>;
export declare function personalFile(profile: string, project: string): string;
export declare function findProject(request: ProjectRequest, read?: typeof gitRead): Promise<Project | ProjectError>;
