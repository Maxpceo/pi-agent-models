import { type Access, type Assignments, type CatalogEntry, type Field, type Layer, type PresetChoice as Permanent, type PresetSelection, type RestrictionNotice, type Rules, type Selection } from "../domain/index.js";
import { type PresetGroup, type PresetRow } from "./preset-forecast.js";
export type { RestrictionNotice } from "../domain/index.js";
export type { PresetGroup, PresetRow } from "./preset-forecast.js";
export type Context = {
    project: string;
    cwd: string;
    user: string;
    session: string;
    role: string;
};
export type Input = Context & {
    protocolVersion: 1 | 2;
    catalog: Record<string, string | null>;
    assignments: Assignments;
};
export type PreviewInput = Input & {
    draft?: Assignments;
};
type Discovery = Omit<Input, "role" | "catalog" | "project"> & {
    discovery: true;
    project?: never;
} & ({
    catalog?: Input["catalog"];
    projectRoot?: never;
    catalogDir?: never;
} | {
    projectRoot: string;
    catalogDir: string;
    catalog?: never;
});
export type DiscoveryInput = Discovery & {
    role: string;
};
export type ListInput = Omit<Input, "role"> | Discovery;
type Action = {
    action: "omit";
} | {
    action: "send";
    value: string;
};
type Actions = Record<Field, Action>;
type Target = Omit<Context, "role"> & {
    role: string | null;
    profile: string;
    attempt: symbol;
};
type Proof = Access & {
    target: Target;
    actions: Actions;
    piVersion: string;
    trusted: boolean;
    model: string | null;
    thinking: string | null;
};
export type Facts = (actions: Actions, target: Target) => Promise<Proof | null>;
export type Fields = Record<Field, PresetSelection>;
type Version = {
    protocolVersion: 1 | 2;
    packageVersion: string;
};
type Denied = Version & Fields & {
    activePreset?: PublicPreset;
    kind: "denied";
    role: string | null;
    reason: string;
    fix: string;
};
type Allowed = Version & {
    kind: "allowed";
    role: string;
    actions: Actions;
} & Record<Field, PresetSelection & {
    value: string;
}> & {
    activePreset?: PublicPreset;
};
export type Launch = Allowed | Denied;
export type Description = Fields & {
    activePreset?: PublicPreset;
    reason?: string;
    fix?: string;
};
export type Preview = Version & {
    kind: "preview";
    role: string;
    current: Description;
    proposed: Description | null;
};
type WireFields<V extends 1 | 2> = V extends 1 ? Record<Field, Selection> : {
    activePreset: PublicPreset;
};
export type LaunchResponse<V extends 1 | 2 = 1 | 2> = V extends 1 | 2 ? Launch & {
    protocolVersion: V;
} & WireFields<V> : never;
export type PreviewResponse<V extends 1 | 2 = 1 | 2> = V extends 1 | 2 ? Preview & {
    protocolVersion: V;
    current: Description & WireFields<V>;
    proposed: (Description & WireFields<V>) | null;
} : never;
export type ProjectRequest = {
    cwd: string;
    projectRoot?: string;
    catalogDir?: string;
    suppliedCatalog?: true;
};
export type Project = {
    git: boolean;
    project: string;
    taskRoot: string;
    sharedRoot: string;
    catalogDir: string;
    personalFile: string;
    profile: string;
};
export type ProjectError = {
    error: "project" | "git" | "main";
};
type RuleFailure = {
    error: "invalidRules";
    line?: number;
} | {
    error: "unreadableRules";
    cause?: "access" | "uncertain";
};
export type RuleRead = (Extract<Rules, {
    deniedProviders: string[];
}> & {
    absent?: true;
}) | RuleFailure;
export type DiscoveryPorts = {
    readRules: (sharedRoot: string) => Promise<RuleRead>;
    findProject: (request: ProjectRequest) => Promise<Project | ProjectError>;
    readCatalog: (dir: string) => Promise<{
        entries: CatalogEntry[];
        malformed: string[];
    }>;
};
type EditorDescription = Description & {
    restriction?: RestrictionNotice;
};
export type Group = {
    name: string | null;
    header: EditorDescription | null;
    roles: {
        role: string;
        current: EditorDescription;
        differences: Field[];
    }[];
};
type FileNotice = {
    code: (typeof sharedErrors)[LayerError] | "copyFailed";
    address: string;
};
type FileScope = "personal" | "project";
export type EditScope = FileScope | "session";
type Switches = {
    temporary: Permanent;
    pause: boolean;
};
export declare function createLiveSession(): {
    signal: AbortSignal;
    read: (project: Project) => Readonly<Switches & {
        layer: Layer;
        revision: number;
    }> | undefined;
    replace(project: Project, revision: number, draft: Layer, switches?: Switches, lease?: () => void): boolean;
    shutdown(): void;
};
export type LiveSession = ReturnType<typeof createLiveSession>;
type ListNotices = {
    suspendedRoles?: string[];
    linkedWorktree?: true;
    rulesStatus?: "loaded" | "absent" | RuleFailure;
    personalNotice?: {
        code: PersonalError;
        address: string;
    };
    fileNotice?: FileNotice;
};
export type List = Version & ListNotices & {
    activePreset?: ActivePreset;
    kind: "list";
    groups: Group[];
    malformed: string[];
    conflicts: string[];
};
type OpenResult = Editor | (Denied & {
    affected?: string[];
});
type SaveResult = SaveStatus | Editor | Denied;
type LayerError = "changed" | "invalidJson" | "unreadable" | "version" | "type";
type PersonalError = (typeof personalErrors)[LayerError];
export type Preset = Required<Layer> & {
    name: string;
};
export type LibraryDocument = Required<Layer> & {
    version: 2;
    presets: Record<string, Preset>;
    permanent: Permanent;
};
export type PersonalDocument = (Required<Layer> & {
    version: 1;
}) | LibraryDocument;
type Read = {
    raw: string;
    document: unknown;
} | {
    error: "changed" | "invalidJson" | "unreadable";
    line?: number;
} | null;
type LockError = "unsafeLocation" | "locked" | "permission";
export type Publication = {
    active: () => boolean;
    begin: () => boolean;
    published: (raw: string) => void;
};
export type Storage = {
    holdLibrary?: (project: Project) => Promise<() => void>;
    inspectRecovery?: (project: Project) => Promise<{
        target: Read;
        backup: Read;
        time: number;
        restore: (publication: Publication) => ReturnType<Storage["replace"]>;
    } | null>;
    newPresetId: () => string;
    acquireEditor: (project: Project) => Promise<(() => void) | LockError | "editorBusy">;
    sharedFile: (project: Project) => string;
    read: (file: string) => Promise<Read>;
    remember: (project: Project, raw: string, active?: () => boolean) => Promise<boolean | "changed" | "unreadable">;
    lock: <T>(project: Project, run: () => Promise<T>, active?: () => boolean) => Promise<T | LockError>;
    replace: (project: Project, previous: string | null, next: PersonalDocument, scope?: FileScope, publication?: Publication) => Promise<"saved" | "unstable" | "writeFailed" | "changed" | "permission" | "backupFailed" | "locked" | "unsafeLocation" | "stageFailed" | "renameFailed">;
};
export type Models = () => Promise<string[]>;
type Subject = {
    role: string;
} | {
    group: string;
};
type Edit = {
    undo?: boolean;
    member?: string;
    field?: Field;
    value?: string;
};
type SaveStatus = Awaited<ReturnType<Storage["replace"]>> | "conflict" | "locked" | "unstablePersonal" | PersonalError;
type Review = {
    previewOnly?: boolean;
};
type Assignment = Partial<Record<Field, string>>;
type Projection = {
    before: Assignment;
    assignment: Assignment;
    current: PresetRow["current"];
    proposed: PresetRow["proposed"];
};
export type Editor = Projection & {
    activePreset?: ActivePreset;
    scope: EditScope;
    destination: string | null;
    changed: boolean;
    importsProject: boolean;
    fileNotice?: FileNotice;
    name: string;
    group: string | null;
    assignmentIssue?: Issue;
    modelIssues: ReadonlyMap<string | undefined, Issue>;
    members: (Projection & {
        resetRestriction?: RestrictionNotice;
        role: string;
        differences: Field[];
        projectOverride?: {
            before: Partial<Record<Field, string>>;
            after: Partial<Record<Field, string>>;
        };
    })[];
    models: string[];
    levels: string[];
    canSave: boolean;
    edit: (edit: Edit) => Promise<Editor>;
    save: (options?: Review) => Promise<SaveResult>;
};
export type PresetStart = {
    kind: "current" | "empty";
} | {
    kind: "copy" | "edit" | "rename";
    id: string;
};
type ActivePreset = null | (NonNullable<Permanent> & {
    scope: "personal" | "session";
} & ({
    kind: "named";
    name: string;
} | {
    kind: "forceAllModel";
}));
type PublicPreset = Exclude<ActivePreset, {
    kind: "forceAllModel";
}> | {
    kind: "forceAllModel";
    scope: "personal" | "session";
};
type Issue = {
    reason: string;
    fix: string;
    restriction?: RestrictionNotice;
};
export type ActivationChange = {
    scope: "personal" | "session";
    id: string | null;
} | {
    scope: "personal" | "session";
    force: Extract<Permanent, {
        kind: "forceAllModel";
    }>;
    id?: never;
} | {
    scope: "pause" | "resume" | "reset";
};
export type Activation = {
    modelIssue: (id: string) => Issue | null;
    issue: Issue | null;
    exceptions: Record<Field, number>;
    kind: "activation";
    change: ActivationChange;
    activePreset: ActivePreset;
    proposedPreset: ActivePreset;
    rows: {
        role: string;
        group: string | null;
        current: Description;
        proposed: Description;
        changes: Field[];
    }[];
    impact: PresetEditor["impact"];
    canSave: boolean;
    save: () => Promise<SaveStatus | Denied>;
};
export type Deletion = Pick<Activation, "activePreset" | "proposedPreset" | "rows" | "impact" | "exceptions"> & {
    kind: "deletion";
    name: string;
    permanent: boolean;
    temporary: boolean;
    final: boolean;
    protocolBlocked: boolean;
    confirm: () => Promise<Deletion | SaveStatus | Denied>;
};
export type PresetLibrary = {
    remove: (id: string) => Promise<Deletion | Denied>;
    permanent: Permanent;
    temporary: Permanent;
    pause: boolean;
    singleOptions: () => Promise<{
        models: PresetEditor["models"];
        afterSession: ActivePreset;
        thinkingFor: (model: string) => Promise<{
            inherited: string | null;
            rejected: string | null;
            levels: string[];
        }>;
    }>;
    plan: (change: ActivationChange) => Promise<Activation | Denied>;
    kind: "library";
    destination: string;
    presets: {
        id: string;
        name: string;
    }[];
    activePreset: ActivePreset;
    open: (start: PresetStart) => Promise<PresetEditor | Denied>;
};
export type PresetEditor = {
    kind: "preset";
    operation: PresetStart["kind"];
    scope: "personal";
    destination: string;
    id: string;
    before: Preset;
    preset: Preset;
    nameIssue: "blank" | "taken" | null;
    assignmentIssue?: Issue;
    activePreset: ActivePreset;
    proposedPreset: ActivePreset;
    groups: PresetGroup[];
    impact: {
        total: number;
        changed: number;
        model: number;
        thinking: number;
    };
    models: {
        id: string;
        issue: Issue | null;
    }[];
    modelPicker?: {
        pi: PresetRow["contents"];
        currentIssue: Issue | null;
    };
    changed: boolean;
    canSave: boolean;
    canRecheck: boolean;
    fileNotice?: FileNotice;
    edit: (edit: {
        name: string;
    } | (Subject & Omit<Edit, "member">)) => Promise<PresetEditor>;
    cancel: () => void;
    save: (options?: Review) => Promise<SaveStatus | PresetEditor | Denied>;
};
type Selected = {
    activePreset?: ActivePreset;
    response: Preview | Denied;
    group: string | null;
    fileNotice?: FileNotice;
};
export type Language = "en" | "ru";
export type LanguageMode = "auto" | Language;
export type LanguageStorage = {
    file: (project?: Project) => Promise<string>;
    auto: () => Language;
    read: Storage["read"];
    lock: <T>(file: string, run: () => Promise<T>, active?: () => boolean) => Promise<T | LockError>;
    replace: (file: string, previous: string | null, language: LanguageMode, publication?: Publication) => ReturnType<Storage["replace"]>;
};
export type LanguageEditor = {
    mode: LanguageMode;
    auto: Language;
    save: (mode: LanguageMode) => Promise<LanguageResult>;
};
type LanguageResult = LanguageEditor | Exclude<Awaited<ReturnType<LanguageStorage["replace"]>>, "saved"> | "languageRead" | "locked";
export type LanguageState = LanguageEditor | {
    mode: "auto";
    auto: Language;
    save?: never;
};
type MenuReader = {
    list: (input: unknown) => Promise<List | (Denied & ListNotices)>;
    selected: (input: unknown) => Promise<Selected>;
};
export type RecoveryPlan = {
    document: PersonalDocument;
    time: number;
    save: () => Promise<SaveStatus | "unverifiedRecovery">;
};
export type EditorSession = MenuReader & {
    recovery?: () => Promise<RecoveryPlan | null>;
    library: (input: ListInput) => Promise<PresetLibrary | Denied>;
    git: boolean;
    close: () => void;
    language?: () => Promise<LanguageState>;
    open: (input: ListInput, subject: Subject, scope?: EditScope, menu?: boolean) => Promise<OpenResult>;
};
export type Operations = MenuReader & {
    begin?: (input: ListInput, signal?: AbortSignal) => Promise<EditorSession | Denied>;
    locale?: () => Promise<Language>;
    preview: (input: unknown) => Promise<Preview | Denied>;
    resolveLaunch: (input: unknown) => Promise<Launch>;
};
export declare const rulePath = ".pi/agent-models.rules.json";
export declare const errors: {
    readonly editorBusy: readonly ["Project editor busy", "Close it in the other session."];
    readonly unsafeLocation: readonly ["Unsafe lock location", "Keep locks outside Git."];
    readonly locked: readonly ["Cannot lock project", "Retry."];
    readonly permission: readonly ["Cannot access lock", "Check permissions."];
    readonly sharedChanged: readonly ["Project settings changed during read", "Retry: "];
    readonly unreadableShared: readonly ["Cannot read project settings", "Check file access: "];
    readonly invalidShared: readonly ["Invalid project settings JSON", "Repair JSON: "];
    readonly sharedVersion: readonly ["Unsupported project settings version", "Check version: "];
    readonly sharedType: readonly ["Invalid project assignment or file structure", "Check role and group assignments: "];
    readonly copyFailed: readonly ["Cannot update the local project copy", "Check profile access. Source: "];
    readonly selectionConflict: readonly ["Conflicting edit", "Reopen to review."];
    readonly changed: readonly ["Personal settings changed during read", "Retry with a stable personal file."];
    readonly unreadablePersonal: readonly ["Cannot read personal settings", "Check file permissions and retry."];
    readonly invalidPersonal: readonly ["Invalid personal settings JSON", "Repair the personal settings file."];
    readonly presetProtocol: readonly ["Protocol v1 cannot describe an active preset", "Use a preset-compatible protocol and adapter."];
    readonly personalVersion: readonly ["Unsupported personal settings version", "Check the personal settings version."];
    readonly personalType: readonly ["Invalid personal assignment or file structure", "Check all personal role and group assignments."];
    readonly invalidRules: readonly ["Invalid project rules: .pi/agent-models.rules.json", "Repair the main worktree rules and retry."];
    readonly unreadableRules: readonly ["Cannot read project rules: .pi/agent-models.rules.json", "Restore access in the main worktree and retry."];
    readonly providerDenied: readonly ["Provider denied by .pi/agent-models.rules.json", "Choose an allowed provider."];
    readonly modelDenied: readonly ["Model denied by .pi/agent-models.rules.json", "Choose an allowed model."];
    readonly unavailable: readonly ["Model unavailable", "Restore access and retry or explicitly choose another model."];
    readonly offline: readonly ["Model unavailable: provider offline", "Restore access and retry or explicitly choose another model."];
    readonly incompatible: readonly ["Incompatible Thinking", "Choose a supported level: "];
    readonly unverified: readonly ["Unverified child pair", "Verify the child model and Thinking."];
    readonly untrusted: readonly ["Child project trust not verified", "Confirm trust for the child project."];
    readonly failed: readonly ["Child verification failed", "Check the child profile and settings."];
    readonly invalidModel: readonly ["Invalid model", "Use a full provider/model ID."];
    readonly invalidThinking: readonly ["Invalid Thinking", "Choose a valid Thinking level."];
    readonly git: readonly ["Git discovery failed", "Check Git and repository access."];
    readonly main: readonly ["Main worktree not verified", "Check the main worktree and shared Git directory."];
    readonly project: readonly ["Project root not verified", "Check the project markers, root, catalog and Pi profile."];
    readonly catalog: readonly ["Catalog read failed", "Check the catalog directory and file permissions."];
    readonly conflict: readonly ["Ambiguous launch name", "Give each agent a unique launch name."];
    readonly unknown: readonly ["Unknown launch name", "Check the declared names and descriptions in the catalog."];
    readonly invalid: readonly ["Invalid request", "Provide one catalog role and protocol v1 input. Use drafts only for preview."];
};
type Overlay = {
    kind: "overlay";
    value: string | undefined;
};
export declare function parseMessage(raw: string): unknown;
export declare function presetNameIssue(name: unknown, taken: ReadonlySet<string>): "blank" | "taken" | null;
export declare function readSettings(read: Read, scope: FileScope): PersonalDocument | LayerError | null;
export type PresetChange = {
    kind: "create" | "edit";
    id: string;
    preset: Preset;
} | {
    kind: "rename";
    id: string;
    name: string;
};
export declare function changePreset(base: PersonalDocument | null, change: PresetChange): LibraryDocument | "type" | "changed" | "blank" | "taken";
declare const personalErrors: {
    readonly changed: "changed";
    readonly invalidJson: "invalidPersonal";
    readonly unreadable: "unreadablePersonal";
    readonly type: "personalType";
    readonly version: "personalVersion";
};
declare const sharedErrors: {
    readonly changed: "sharedChanged";
    readonly invalidJson: "invalidShared";
    readonly unreadable: "unreadableShared";
    readonly type: "sharedType";
    readonly version: "sharedVersion";
};
export declare function ownership(project: Project, release: () => void, signal?: AbortSignal): {
    project: Project;
    active: () => boolean;
    close: () => void;
    publish: (run: (publication: Publication) => ReturnType<Storage["replace"]>, published: Publication["published"]) => Promise<"changed" | "saved" | "unstable" | "writeFailed" | "permission" | "backupFailed" | "locked" | "unsafeLocation" | "stageFailed" | "renameFailed">;
};
type Ownership = ReturnType<typeof ownership>;
type Install = (next: PersonalDocument, valid?: () => boolean) => ReturnType<Storage["replace"]>;
export declare function fileRevision(store: Storage, owner: Ownership, scope: FileScope, previous: string | null): <T>(recheck: (install: Install) => Promise<T>) => Promise<"changed" | "saved" | "writeFailed" | LockError | T>;
export declare function createOperations(packageVersion: string, facts?: Facts, ports?: DiscoveryPorts, storage?: Storage, models?: Models, languages?: LanguageStorage, live?: LiveSession): Operations & {
    sessionOverlay: (input: unknown) => Promise<Overlay | Denied>;
    connectedPreview: (input: unknown, overlay: string | undefined) => Promise<Preview | Denied>;
    connectedLaunch: (input: unknown, overlay: string | undefined) => Promise<Launch>;
};
