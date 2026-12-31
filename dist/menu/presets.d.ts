import { type EditorSession, type ListInput, type PresetEditor, type PresetLibrary } from "../application/index.js";
import type en from "./en.js";
import { type ListLine } from "./terminal.js";
type Text = typeof en;
type Issue = {
    reason?: string;
    fix?: string;
};
export declare const targetName: (name: string) => string;
export declare function presetLabel(t: Text, preset: NonNullable<PresetEditor["activePreset"]>): string;
export declare function presetMenu(session: EditorSession, request: ListInput, translate: () => Text, warning: (issue: Issue, full: boolean) => string[], back: (message?: (text: Text) => string[]) => Promise<void>, mode?: "single" | NonNullable<PresetLibrary["activePreset"]>): {
    load: () => Promise<void>;
    input: (key: string, visible: boolean) => Promise<void> | undefined;
    render: (w: number, h: number, wide: boolean, agents: string, total: number, languageNotice: string) => {
        view: ListLine[];
        confirmed: boolean;
    };
    readonly singleScope: "session" | "personal" | undefined;
    openScope(): void;
    readonly listing: boolean;
    reset(): void;
    failed(): void;
};
export {};
