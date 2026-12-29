export type Scope = "session" | "personal" | "project";
export type Field = "model" | "thinking";
type Pair<T> = Partial<Record<Field, T>>;
export type Assignments<T = string> = Partial<Record<Scope, {
    roles?: Record<string, Pair<T>>;
    groups?: Record<string, Pair<T>>;
}>>;
export type Selection = {
    value: string | null;
    source: "role" | "group" | "role-pi" | "group-pi" | "unset";
    scope: Scope | null;
    preset: null;
};
export declare function select(assignments: Assignments<unknown>, role: string | null, group: string | null): {
    model: Selection;
    thinking: Selection;
};
export type CatalogEntry = {
    name: string;
    group: string | null;
};
export declare function buildCatalog(entries: readonly CatalogEntry[]): {
    members: Map<string, string | null>;
    conflicts: Set<string>;
};
export type Rules = {
    deniedProviders: string[];
    deniedModels: string[];
} | {
    error: "invalidRules" | "unreadableRules";
};
export type Access = {
    availability: "available" | "unavailable" | "offline";
    supported: string[];
};
export type RestrictionNotice = {
    kind: "providerDenied";
    provider: string;
} | {
    kind: "modelDenied";
    model: string;
} | {
    kind: "unverifiedModel";
};
export declare function hasRestrictions(rules: Rules): boolean;
export declare function restrictionNotice(model: string | null, rules: Rules): RestrictionNotice | undefined;
export declare function modelRestriction(model: string | null, rules: Rules): "invalidRules" | "unreadableRules" | "providerDenied" | "modelDenied" | null;
export declare function assess(model: string | null, thinking: string | null, access: Access | null, rules: Rules): "invalidRules" | "unreadableRules" | "unavailable" | "offline" | "providerDenied" | "modelDenied" | "unverified" | "incompatible" | null;
export type Layer = NonNullable<Assignments[Scope]>;
export type PresetChoice = null | {
    kind: "named";
    id: string;
} | {
    kind: "forceAllModel";
    model: string;
    thinking?: string;
};
export declare function effectivePreset(presets: Readonly<Record<string, Layer>>, permanent: PresetChoice, temporary: PresetChoice, pause: boolean): {
    scope: "session";
    choice: {
        kind: "named";
        id: string;
    } | {
        kind: "forceAllModel";
        model: string;
        thinking?: string;
    };
} | {
    scope: "personal";
    choice: PresetChoice;
};
export type PresetSource = {
    scope?: "session" | "personal";
} & ({
    kind: "named";
    layer: Layer;
} | {
    kind: "forceAllModel";
    model: string;
    thinking?: string;
});
export type PresetSelection = Pick<Selection, "value" | "scope"> & {
    source: Selection["source"] | "forceAllModel";
    preset: PresetSource["kind"] | null;
};
export declare function dependsOnAssignments({ model, thinking }: Record<Field, PresetSelection>, scope: "personal" | "project"): boolean;
export declare function presetSelection(assignments: Assignments, active: PresetSource | null, role: string | null, group: string | null): Record<Field, PresetSelection>;
export declare function capturePreset(assignments: Assignments, active: PresetSource | null, members: ReadonlyMap<string, string | null>): Required<Layer>;
type Values = Record<Field, Pick<Selection, "value">>;
export declare function differences(fields: Values, header: Values | null): ("model" | "thinking")[];
export declare function changedAssignments(base: Layer, draft: Layer): boolean;
export {};
