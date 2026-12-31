import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import type { DiscoveryInput, Fields, Input, Language, ListInput, Operations } from "../application/index.js";
import { type LiveSession } from "../application/index.js";
export declare function bindMenu(operations: Operations): (input: Input | DiscoveryInput | ListInput, language?: Language, signal?: AbortSignal) => Promise<{
    response: ({
        protocolVersion: 1 | 2;
        packageVersion: string;
    } & Fields & {
        activePreset?: ({
            kind: "named";
            id: string;
        } & {
            scope: "personal" | "session";
        } & {
            kind: "named";
            name: string;
        }) | {
            kind: "forceAllModel";
            scope: "personal" | "session";
        } | null;
        kind: "denied";
        role: string | null;
        reason: string;
        fix: string;
    }) | import("../application/index.js").Preview | import("../application/index.js").List | ({
        protocolVersion: 1 | 2;
        packageVersion: string;
    } & Fields & {
        activePreset?: ({
            kind: "named";
            id: string;
        } & {
            scope: "personal" | "session";
        } & {
            kind: "named";
            name: string;
        }) | {
            kind: "forceAllModel";
            scope: "personal" | "session";
        } | null;
        kind: "denied";
        role: string | null;
        reason: string;
        fix: string;
    } & {
        suspendedRoles?: string[];
        linkedWorktree?: true;
        rulesStatus?: "loaded" | "absent" | ({
            error: "invalidRules";
            line?: number;
        } | {
            error: "unreadableRules";
            cause?: "access" | "uncertain";
        });
        personalNotice?: {
            code: "changed" | "invalidPersonal" | "unreadablePersonal" | "personalType" | "personalVersion";
            address: string;
        };
        fileNotice?: {
            code: ("sharedChanged" | "invalidShared" | "unreadableShared" | "sharedType" | "sharedVersion") | "copyFailed";
            address: string;
        };
    });
    component: (redraw: () => void, close: () => void, height?: (() => number) | undefined, theme?: Theme | undefined) => {
        render: (width: number) => string[];
        dispose: () => void;
        handleInput: (data: string) => void | Promise<void>;
        invalidate(): void;
    };
    dispose: () => void;
}>;
export declare function registerMenu(pi: Pick<ExtensionAPI, "registerCommand"> & Partial<Pick<ExtensionAPI, "on">>, open: (cwd: string, signal: AbortSignal, live: LiveSession) => ReturnType<ReturnType<typeof bindMenu>>): () => {
    signal: AbortSignal;
    read: (project: import("../application/index.js").Project) => Readonly<{
        temporary: import("../domain/index.js").PresetChoice;
        pause: boolean;
    } & {
        layer: import("../domain/index.js").Layer;
        revision: number;
    }> | undefined;
    replace(project: import("../application/index.js").Project, revision: number, draft: import("../domain/index.js").Layer, switches?: {
        temporary: import("../domain/index.js").PresetChoice;
        pause: boolean;
    }, lease?: () => void): boolean;
    shutdown(): void;
};
