import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
export declare function install(ctx: Pick<ExtensionContext, "cwd" | "isProjectTrusted">): Promise<void>;
export default function setup(pi: ExtensionAPI): void;
