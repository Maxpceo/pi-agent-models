import { type Assignments, type Field, type Layer, type PresetSelection, type PresetSource, type RestrictionNotice } from "../domain/index.js";
type Fields = Record<Field, PresetSelection>;
type Description = Fields & {
    restriction?: RestrictionNotice;
    reason?: string;
    fix?: string;
};
type Describe = (role: string | null, fields: Fields) => Promise<{
    description: Description;
    levels: string[];
}>;
export type PresetRow = {
    assignment: Partial<Record<Field, string>>;
    contents: Description;
    levels: string[];
    current: Description;
    proposed: Description;
    supported: string[];
    changes: Field[];
    masked: Field[];
    blocked: boolean;
};
export type PresetGroup = {
    name: string | null;
    header: PresetRow | null;
    roles: (PresetRow & {
        role: string;
        differences: Field[];
    })[];
};
export declare function presetForecast(members: ReadonlyMap<string, string | null>, assignments: Assignments, active: PresetSource | null, draft: Required<Layer>, editingActive: boolean, describe: Describe): Promise<{
    groups: PresetGroup[];
    impact: {
        total: number;
        changed: number;
        model: number;
        thinking: number;
    };
}>;
export {};
