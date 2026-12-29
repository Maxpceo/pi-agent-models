import { DefaultPackageManager, type ExtensionAPI, type ExtensionContext, SettingsManager } from "@earendil-works/pi-coding-agent";
export declare function pin(version: string): string;
type Context = Pick<ExtensionContext, "cwd" | "isProjectTrusted">;
type ProjectHint = {
    projectRoot: string;
    catalogDir?: string;
};
export declare function trusted(ctx: Context, ...roots: string[]): string;
export declare function settings(cwd: string, agentDir: string): Promise<{
    source: string | undefined;
    raw: string | undefined;
    settingsManager: SettingsManager;
    manager: DefaultPackageManager;
}>;
export declare function locate(ctx: Context, catalog?: ProjectHint): Promise<Readonly<{
    version: string;
    head: string;
    path: string;
    api: string;
    types: string;
    cli: string;
    menu: string;
}>>;
export declare function verifyRelease(manager: DefaultPackageManager, sharedRoot: string, source: string): Promise<Readonly<{
    version: string;
    head: string;
    path: string;
    api: string;
    types: string;
    cli: string;
    menu: string;
}>>;
export default function loader(pi: ExtensionAPI): void;
export {};
