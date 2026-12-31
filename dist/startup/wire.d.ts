import { type Facts, type LiveSession, type Models } from "../application/index.js";
import { registerMenu } from "../menu/index.js";
export { registerMenu };
export declare function wire(facts?: Facts, models?: Models, live?: LiveSession): {
    api: {
        preview: <V extends 1 | 2>(input: (import("../application/index.js").PreviewInput | (import("../application/index.js").DiscoveryInput & Pick<import("../application/index.js").PreviewInput, "draft">)) & {
            protocolVersion: V;
        }) => Promise<import("../application/index.js").PreviewResponse<V> | Extract<import("../application/index.js").LaunchResponse<V>, {
            kind: "denied";
        }>>;
        resolveLaunch: <V extends 1 | 2>(input: (import("../application/index.js").Input | import("../application/index.js").DiscoveryInput) & {
            protocolVersion: V;
        }) => Promise<import("../application/index.js").LaunchResponse<V>>;
    };
    cli: (args: string[], stdin: AsyncIterable<string>, stdout: (line: string) => void, stderr: (line: string) => void) => Promise<0 | 1>;
    sessionOverlay: (input: unknown) => Promise<{
        kind: "overlay";
        value: string | undefined;
    } | ({
        protocolVersion: 1 | 2;
        packageVersion: string;
    } & import("../application/index.js").Fields & {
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
    })>;
    connectedCli: (overlay: string | undefined) => (args: string[], stdin: AsyncIterable<string>, stdout: (line: string) => void, stderr: (line: string) => void) => Promise<0 | 1>;
    menu: (input: import("../application/index.js").Input | import("../application/index.js").DiscoveryInput | import("../application/index.js").ListInput, language?: import("../application/index.js").Language, signal?: AbortSignal) => Promise<{
        response: ({
            protocolVersion: 1 | 2;
            packageVersion: string;
        } & import("../application/index.js").Fields & {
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
        } & import("../application/index.js").Fields & {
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
        component: (redraw: () => void, close: () => void, height?: (() => number) | undefined, theme?: import("@earendil-works/pi-coding-agent").Theme | undefined) => {
            render: (width: number) => string[];
            dispose: () => void;
            handleInput: (data: string) => void | Promise<void>;
            invalidate(): void;
        };
        dispose: () => void;
    }>;
};
