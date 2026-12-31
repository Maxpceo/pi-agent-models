import {
	type Access,
	type Assignments,
	assess,
	buildCatalog,
	type CatalogEntry,
	capturePreset,
	changedAssignments,
	dependsOnAssignments,
	differences,
	effectivePreset,
	type Field,
	hasRestrictions,
	type Layer,
	type PresetChoice as Permanent,
	type PresetSelection,
	type PresetSource,
	presetSelection,
	type RestrictionNotice,
	type Rules,
	restrictionNotice,
	type Selection,
	select,
} from "../domain/index.js";
import {
	type PresetGroup,
	type PresetRow,
	presetForecast,
} from "./preset-forecast.js";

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
export type PreviewInput = Input & { draft?: Assignments };
type Discovery = Omit<Input, "role" | "catalog" | "project"> & {
	discovery: true;
	project?: never;
} & (
		| { catalog?: Input["catalog"]; projectRoot?: never; catalogDir?: never }
		| { projectRoot: string; catalogDir: string; catalog?: never }
	);
export type DiscoveryInput = Discovery & { role: string };
export type ListInput = Omit<Input, "role"> | Discovery;
type Mode = "launch" | "preview" | "list";
type Request<M extends Mode> = ListInput &
	(M extends "list" ? { role?: never } : { role: string; draft?: Assignments });

type Action = { action: "omit" } | { action: "send"; value: string };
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
type Version = { protocolVersion: 1 | 2; packageVersion: string };
type Denied = Version &
	Fields & {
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
} & Record<Field, PresetSelection & { value: string }> & {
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
// Public discriminants describe the two wire formats, not internal editor projections.
type WireFields<V extends 1 | 2> = V extends 1
	? Record<Field, Selection>
	: { activePreset: PublicPreset };
export type LaunchResponse<V extends 1 | 2 = 1 | 2> = V extends 1 | 2
	? Launch & { protocolVersion: V } & WireFields<V>
	: never;
export type PreviewResponse<V extends 1 | 2 = 1 | 2> = V extends 1 | 2
	? Preview & {
			protocolVersion: V;
			current: Description & WireFields<V>;
			proposed: (Description & WireFields<V>) | null;
		}
	: never;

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
export type ProjectError = { error: "project" | "git" | "main" };
type RuleFailure =
	| { error: "invalidRules"; line?: number }
	| { error: "unreadableRules"; cause?: "access" | "uncertain" };
export type RuleRead =
	| (Extract<Rules, { deniedProviders: string[] }> & { absent?: true })
	| RuleFailure;
export type DiscoveryPorts = {
	readRules: (sharedRoot: string) => Promise<RuleRead>;
	findProject: (request: ProjectRequest) => Promise<Project | ProjectError>;
	readCatalog: (
		dir: string,
	) => Promise<{ entries: CatalogEntry[]; malformed: string[] }>;
};
type EditorDescription = Description & { restriction?: RestrictionNotice };
export type Group = {
	name: string | null;
	header: EditorDescription | null;
	roles: { role: string; current: EditorDescription; differences: Field[] }[];
};
type FileNotice = {
	code: (typeof sharedErrors)[LayerError] | "copyFailed";
	address: string;
};
type FileScope = "personal" | "project";
export type EditScope = FileScope | "session";

type Switches = { temporary: Permanent; pause: boolean };
const defaults: Switches = { temporary: null, pause: false };
type SessionRevision = Readonly<Switches & { layer: Layer; revision: number }>;
// One instance per live Pi generation. Neither a request label nor a chat ID grants access.
export function createLiveSession() {
	const lifetime = new AbortController();
	const confirmed = new Map<string, SessionRevision>();
	const leases = new Map<string, () => void>();
	const key = ({ project, profile, personalFile }: Project) =>
		JSON.stringify([project, profile, personalFile]);
	return {
		signal: lifetime.signal,
		read: (project: Project) => confirmed.get(key(project)),
		replace(
			project: Project,
			revision: number,
			draft: Layer,
			switches: Switches = confirmed.get(key(project)) ?? defaults,
			lease?: () => void,
		) {
			if (
				lifetime.signal.aborted ||
				(confirmed.get(key(project))?.revision ?? 0) !== revision
			)
				return false;
			const layer = structuredClone(draft);
			for (const map of Object.values(layer)) {
				for (const pair of Object.values(map)) Object.freeze(pair);
				Object.freeze(map);
			}
			const id = key(project);
			if (lease || switches.temporary?.kind !== "named") {
				leases.get(id)?.();
				leases.delete(id);
				if (lease) leases.set(id, lease);
			}
			confirmed.set(
				key(project),
				Object.freeze({
					layer: Object.freeze(layer),
					revision: revision + 1,
					temporary: Object.freeze(structuredClone(switches.temporary)),
					pause: switches.pause,
				}),
			);
			return true;
		},
		shutdown() {
			for (const release of leases.values()) release();
			leases.clear();
			confirmed.clear();
			lifetime.abort();
		},
	};
}
export type LiveSession = ReturnType<typeof createLiveSession>;
type ListNotices = {
	suspendedRoles?: string[];
	linkedWorktree?: true;
	rulesStatus?: "loaded" | "absent" | RuleFailure;
	personalNotice?: { code: PersonalError; address: string };
	fileNotice?: FileNotice;
};
export type List = Version &
	ListNotices & {
		activePreset?: ActivePreset;
		kind: "list";
		groups: Group[];
		malformed: string[];
		conflicts: string[];
	};
type OpenResult = Editor | (Denied & { affected?: string[] });
type SaveResult = SaveStatus | Editor | Denied;
type LayerError = "changed" | "invalidJson" | "unreadable" | "version" | "type";
type PersonalError = (typeof personalErrors)[LayerError];
export type Preset = Required<Layer> & { name: string };
export type LibraryDocument = Required<Layer> & {
	version: 2;
	presets: Record<string, Preset>;
	permanent: Permanent;
};
export type PersonalDocument =
	(Required<Layer> & { version: 1 }) | LibraryDocument;
type Read =
	| { raw: string; document: unknown }
	| { error: "changed" | "invalidJson" | "unreadable"; line?: number }
	| null;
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
	acquireEditor: (
		project: Project,
	) => Promise<(() => void) | LockError | "editorBusy">;
	sharedFile: (project: Project) => string;
	read: (file: string) => Promise<Read>;
	remember: (
		project: Project,
		raw: string,
		active?: () => boolean,
	) => Promise<boolean | "changed" | "unreadable">;
	lock: <T>(
		project: Project,
		run: () => Promise<T>,
		active?: () => boolean,
	) => Promise<T | LockError>;
	replace: (
		project: Project,
		previous: string | null,
		next: PersonalDocument,
		scope?: FileScope,
		publication?: Publication,
	) => Promise<
		| "saved"
		| "unstable"
		| "writeFailed"
		| "changed"
		| "permission"
		| "backupFailed"
		| "locked"
		| "unsafeLocation"
		| "stageFailed"
		| "renameFailed"
	>;
};
export type Models = () => Promise<string[]>;
type Subject = { role: string } | { group: string };
type Edit = { undo?: boolean; member?: string; field?: Field; value?: string };
type SaveStatus =
	| Awaited<ReturnType<Storage["replace"]>>
	| "conflict"
	| "locked"
	| "unstablePersonal"
	| PersonalError;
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
function impact(card: Editor) {
	function row(p: Projection) {
		return (["model", "thinking"] as const).map((field) => [
			p.before[field],
			p.assignment[field],
			p.current[field],
			p.proposed[field],
			p.current.reason,
			p.proposed.reason,
		]);
	}
	return JSON.stringify([
		card.importsProject,
		card.activePreset,
		card.destination,
		row(card),
		card.members.map((m) => [m.role, row(m)]),
	]);
}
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
export type PresetStart =
	| { kind: "current" | "empty" }
	| { kind: "copy" | "edit" | "rename"; id: string };
type ActivePreset =
	| null
	| (NonNullable<Permanent> & { scope: "personal" | "session" } & (
				| { kind: "named"; name: string }
				| { kind: "forceAllModel" }
			));
type PublicPreset =
	| Exclude<ActivePreset, { kind: "forceAllModel" }>
	| { kind: "forceAllModel"; scope: "personal" | "session" };
function contextFor(snapshot: Snapshot) {
	if (snapshot.protocolVersion === 1) return {};
	const { activePreset } = libraryState(snapshot);
	return {
		activePreset:
			activePreset?.kind === "forceAllModel"
				? { kind: activePreset.kind, scope: activePreset.scope }
				: activePreset,
	};
}
type Issue = { reason: string; fix: string; restriction?: RestrictionNotice };
export type ActivationChange =
	| { scope: "personal" | "session"; id: string | null }
	| {
			scope: "personal" | "session";
			force: Extract<Permanent, { kind: "forceAllModel" }>;
			id?: never;
	  }
	| { scope: "pause" | "resume" | "reset" };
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
export type Deletion = Pick<
	Activation,
	"activePreset" | "proposedPreset" | "rows" | "impact" | "exceptions"
> & {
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
	presets: { id: string; name: string }[];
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
	impact: { total: number; changed: number; model: number; thinking: number };
	models: { id: string; issue: Issue | null }[];
	modelPicker?: { pi: PresetRow["contents"]; currentIssue: Issue | null };
	changed: boolean;
	canSave: boolean;
	canRecheck: boolean;
	fileNotice?: FileNotice;
	edit: (
		edit: { name: string } | (Subject & Omit<Edit, "member">),
	) => Promise<PresetEditor>;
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
	lock: <T>(
		file: string,
		run: () => Promise<T>,
		active?: () => boolean,
	) => Promise<T | LockError>;
	replace: (
		file: string,
		previous: string | null,
		language: LanguageMode,
		publication?: Publication,
	) => ReturnType<Storage["replace"]>;
};

export type LanguageEditor = {
	mode: LanguageMode;
	auto: Language;
	save: (mode: LanguageMode) => Promise<LanguageResult>;
};
type LanguageResult =
	| LanguageEditor
	| Exclude<Awaited<ReturnType<LanguageStorage["replace"]>>, "saved">
	| "languageRead"
	| "locked";
export type LanguageState =
	LanguageEditor | { mode: "auto"; auto: Language; save?: never };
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
	open: (
		input: ListInput,
		subject: Subject,
		scope?: EditScope,
		menu?: boolean,
	) => Promise<OpenResult>;
};
export type Operations = MenuReader & {
	begin?: (
		input: ListInput,
		signal?: AbortSignal,
	) => Promise<EditorSession | Denied>;
	locale?: () => Promise<Language>;
	preview: (input: unknown) => Promise<Preview | Denied>;
	resolveLaunch: (input: unknown) => Promise<Launch>;
};

const record = (o: unknown): o is Record<string, unknown> =>
	typeof o === "object" &&
	o !== null &&
	Object.getPrototypeOf(o) === Object.prototype;
const only = (o: Record<string, unknown>, names: string[]) =>
	Object.keys(o).every((k) => names.includes(k));
const text = (v: unknown): v is string =>
	typeof v === "string" && v.trim() !== "" && !/\p{Cc}/u.test(v);
function assignments(o: unknown): o is Assignments;
function assignments(o: unknown, mode: "diagnostic"): o is Assignments<unknown>;
function assignments(o: unknown, mode?: "diagnostic"): boolean {
	if (!record(o) || !only(o, ["project", "personal", "session"])) return false;
	for (const scope of Object.values(o)) {
		if (!record(scope) || !only(scope, ["roles", "groups"])) return false;
		for (const map of Object.values(scope)) {
			if (!record(map)) return false;
			for (const [name, pair] of Object.entries(map)) {
				if (!text(name) || !record(pair) || !only(pair, ["model", "thinking"]))
					return false;
				// A malformed field can identify its owner for a refusal, never authorize a launch.
				if (!mode && Object.values(pair).some((v) => typeof v !== "string"))
					return false;
			}
		}
	}
	return true;
}
function knownFields(data: unknown): Fields {
	if (
		record(data) &&
		text(data.role) &&
		record(data.catalog) &&
		assignments(data.assignments, "diagnostic")
	) {
		const group = data.catalog[data.role];
		if (group === null || text(group))
			return select(data.assignments, data.role, group);
	}
	return select({}, "", null);
}
function valid<M extends Mode>(o: unknown, mode: M): o is Request<M> {
	if (
		!record(o) ||
		(o.protocolVersion !== 1 && o.protocolVersion !== 2) ||
		!only(o, [
			"project",
			"discovery",
			"cwd",
			"user",
			"session",
			"role",
			"protocolVersion",
			"catalog",
			"assignments",
			"draft",
			"projectRoot",
			"catalogDir",
		]) ||
		!text(o.cwd) ||
		!text(o.session) ||
		!text(o.user) ||
		!assignments(o.assignments) ||
		(mode === "list" ? "role" in o : !text(o.role)) ||
		("draft" in o && (mode !== "preview" || !assignments(o.draft)))
	)
		return false;
	if (
		"catalog" in o &&
		(!record(o.catalog) ||
			!Object.entries(o.catalog).every(
				([name, group]) => text(name) && (group === null || text(group)),
			))
	)
		return false;
	const custom = "projectRoot" in o || "catalogDir" in o;
	if ("discovery" in o)
		return (
			o.discovery === true &&
			!("project" in o) &&
			(!custom ||
				(text(o.projectRoot) && text(o.catalogDir) && !("catalog" in o)))
		);
	return text(o.project) && !custom && "catalog" in o;
}
type Snapshot = ReturnType<typeof buildCatalog> & {
	protocolVersion: 1 | 2;
	switches: Switches;
	personal: PersonalDocument | null;
	location: Project | null;
	previous: Record<FileScope, string | null>;
	sessionRevision: number;
	fileNotice?: FileNotice | undefined;
	personalError: PersonalError | null;
	context: Omit<Context, "role">;
	verification: ProjectError | { profile: string; rules: RuleRead };
	malformed: string[];
	assignments: Assignments;
};
export const rulePath = ".pi/agent-models.rules.json";
const restoreModel =
	"Restore access and retry or explicitly choose another model.";
export const errors = {
	editorBusy: ["Project editor busy", "Close it in the other session."],
	unsafeLocation: ["Unsafe lock location", "Keep locks outside Git."],
	locked: ["Cannot lock project", "Retry."],
	permission: ["Cannot access lock", "Check permissions."],
	sharedChanged: ["Project settings changed during read", "Retry: "],
	unreadableShared: ["Cannot read project settings", "Check file access: "],
	invalidShared: ["Invalid project settings JSON", "Repair JSON: "],
	sharedVersion: ["Unsupported project settings version", "Check version: "],
	sharedType: [
		"Invalid project assignment or file structure",
		"Check role and group assignments: ",
	],
	copyFailed: [
		"Cannot update the local project copy",
		"Check profile access. Source: ",
	],
	selectionConflict: ["Conflicting edit", "Reopen to review."],
	changed: [
		"Personal settings changed during read",
		"Retry with a stable personal file.",
	],
	unreadablePersonal: [
		"Cannot read personal settings",
		"Check file permissions and retry.",
	],
	invalidPersonal: [
		"Invalid personal settings JSON",
		"Repair the personal settings file.",
	],
	presetProtocol: [
		"Protocol v1 cannot describe an active preset",
		"Use a preset-compatible protocol and adapter.",
	],
	personalVersion: [
		"Unsupported personal settings version",
		"Check the personal settings version.",
	],
	personalType: [
		"Invalid personal assignment or file structure",
		"Check all personal role and group assignments.",
	],
	invalidRules: [
		`Invalid project rules: ${rulePath}`,
		"Repair the main worktree rules and retry.",
	],
	unreadableRules: [
		`Cannot read project rules: ${rulePath}`,
		"Restore access in the main worktree and retry.",
	],
	providerDenied: [
		`Provider denied by ${rulePath}`,
		"Choose an allowed provider.",
	],
	modelDenied: [`Model denied by ${rulePath}`, "Choose an allowed model."],
	unavailable: ["Model unavailable", restoreModel],
	offline: ["Model unavailable: provider offline", restoreModel],
	incompatible: ["Incompatible Thinking", "Choose a supported level: "],
	unverified: ["Unverified child pair", "Verify the child model and Thinking."],
	untrusted: [
		"Child project trust not verified",
		"Confirm trust for the child project.",
	],
	failed: [
		"Child verification failed",
		"Check the child profile and settings.",
	],
	invalidModel: ["Invalid model", "Use a full provider/model ID."],
	invalidThinking: ["Invalid Thinking", "Choose a valid Thinking level."],
	git: ["Git discovery failed", "Check Git and repository access."],
	main: [
		"Main worktree not verified",
		"Check the main worktree and shared Git directory.",
	],
	project: [
		"Project root not verified",
		"Check the project markers, root, catalog and Pi profile.",
	],
	catalog: [
		"Catalog read failed",
		"Check the catalog directory and file permissions.",
	],
	conflict: ["Ambiguous launch name", "Give each agent a unique launch name."],
	unknown: [
		"Unknown launch name",
		"Check the declared names and descriptions in the catalog.",
	],
	invalid: [
		"Invalid request",
		"Provide one catalog role and protocol v1 input. Use drafts only for preview.",
	],
} as const;
function ordinaryFields(
	fields: Record<Field, PresetSelection>,
): fields is Fields {
	return fields.model.preset === null && fields.thinking.preset === null;
}
const modelId = (id: string) =>
	/^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+$/.test(id);
const thinkingLevels = [
	"off",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
];
const level = (v: string) => thinkingLevels.includes(v);
function action(field: Pick<Selection, "value">): Action {
	return field.value === null
		? { action: "omit" }
		: { action: "send", value: field.value };
}
function matches(action: Action, expected: Action) {
	return (
		record(action) &&
		only(action, Object.keys(expected)) &&
		action.action === expected.action &&
		(expected.action === "omit" ||
			(action.action === "send" && action.value === expected.value))
	);
}
function bound(proof: Proof, target: Target, actions: Actions) {
	return (
		proof.piVersion === "1.10.0" &&
		record(proof.actions) &&
		only(proof.actions, ["model", "thinking"]) &&
		(Object.keys(target) as (keyof Target)[]).every(
			(key) => proof.target[key] === target[key],
		) &&
		matches(proof.actions.model, actions.model) &&
		matches(proof.actions.thinking, actions.thinking) &&
		(proof.model === null || (text(proof.model) && modelId(proof.model))) &&
		(proof.thinking === null || level(proof.thinking)) &&
		(actions.model.action === "omit" || actions.model.value === proof.model) &&
		(actions.thinking.action === "omit" ||
			actions.thinking.value === proof.thinking) &&
		Array.isArray(proof.supported) &&
		proof.supported.every(level)
	);
}
function validLayer(data: unknown): data is Layer {
	if (!assignments({ personal: data })) return false;
	for (const map of Object.values(data as Layer))
		for (const { model, thinking } of Object.values(map)) {
			if (model !== undefined && model !== "pi" && !modelId(model))
				return false;
			if (thinking !== undefined && thinking !== "pi" && !level(thinking))
				return false;
		}
	return true;
}
type Overlay = { kind: "overlay"; value: string | undefined };
// A duplicate (including an escaped spelling) must not disappear during parsing.
export function parseMessage(raw: string): unknown {
	let members = 0;
	const value: unknown = JSON.parse(raw, (_, v: unknown) => {
		if (record(v)) members += Object.keys(v).length;
		return v;
	});
	const tokens = raw.match(/"(?:[^"\\]|\\.)*"|:/gu);
	if ((tokens?.filter((token) => token === ":").length ?? 0) !== members)
		throw Error("Duplicate JSON member");
	return value;
}
function readOverlay(
	raw: string,
	project: string,
	role: string,
	group: string | null,
	protocol: 1 | 2,
): (Switches & { layer: Layer }) | null {
	let data: unknown;
	try {
		data = parseMessage(raw);
	} catch {
		return null;
	}
	if (
		!record(data) ||
		!only(data, [
			"protocolVersion",
			"project",
			"assignments",
			...(protocol === 2 ? ["temporary", "pause"] : []),
		]) ||
		data.protocolVersion !== protocol ||
		data.project !== project ||
		!/^[a-f0-9]{64}$/.test(project) ||
		!validLayer(data.assignments)
	)
		return null;
	const layer = data.assignments;
	const switches =
		protocol === 1
			? defaults
			: validPermanent(data.temporary) && typeof data.pause === "boolean"
				? { temporary: data.temporary, pause: data.pause }
				: null;
	if (
		!switches ||
		(!Object.keys(layer).length && !switches.temporary && !switches.pause)
	)
		return null;
	for (const kind of ["roles", "groups"] as const) {
		const map = layer[kind];
		if (!map) continue;
		const name = kind === "roles" ? role : group;
		if (
			name === null ||
			Object.keys(map).length !== 1 ||
			!Object.hasOwn(map, name) ||
			!Object.keys(map[name] ?? {}).length
		)
			return null;
	}
	return { layer, ...switches };
}
function deletedReference(
	personal: PersonalDocument | null,
	switches: Switches,
) {
	return (
		personal?.version === 2 &&
		switches.temporary?.kind === "named" &&
		!Object.hasOwn(personal.presets, switches.temporary.id)
	);
}
function packOverlay(
	project: string,
	layer: Layer,
	role: string,
	group: string | null,
	protocolVersion: 1 | 2,
	switches: Switches,
): Overlay {
	const assignments: Layer = {};
	const agent = layer.roles?.[role];
	if (agent && Object.keys(agent).length) assignments.roles = { [role]: agent };
	if (group !== null) {
		const team = layer.groups?.[group];
		if (team && Object.keys(team).length)
			assignments.groups = { [group]: team };
	}
	return {
		kind: "overlay",
		value:
			Object.keys(assignments).length || switches.temporary || switches.pause
				? JSON.stringify({
						protocolVersion,
						project,
						assignments,
						...(protocolVersion === 2
							? { temporary: switches.temporary, pause: switches.pause }
							: {}),
					})
				: undefined,
	};
}
function validMaps(
	doc: Record<string, unknown>,
): doc is Record<string, unknown> & Required<Layer> {
	return (
		record(doc.roles) &&
		record(doc.groups) &&
		validLayer({ roles: doc.roles, groups: doc.groups })
	);
}
export function presetNameIssue(name: unknown, taken: ReadonlySet<string>) {
	if (typeof name !== "string" || !name.trim()) return "blank";
	return taken.has(name) ? "taken" : null;
}
function presetShape(value: unknown): value is Preset {
	return (
		record(value) &&
		only(value, ["name", "roles", "groups"]) &&
		typeof value.name === "string" &&
		validMaps(value)
	);
}
function validPresets(value: unknown): value is Record<string, Preset> {
	if (!record(value)) return false;
	const names = new Set<string>();
	for (const [id, preset] of Object.entries(value)) {
		if (
			!text(id) ||
			!presetShape(preset) ||
			presetNameIssue(preset.name, names)
		)
			return false;
		names.add(preset.name);
	}
	return true;
}
function validPermanent(
	value: unknown,
	presets?: Record<string, Preset>,
): value is Permanent {
	if (value === null) return true;
	if (!record(value)) return false;
	if (value.kind === "named")
		return (
			only(value, ["kind", "id"]) &&
			text(value.id) &&
			(!presets || Object.hasOwn(presets, value.id))
		);
	return (
		value.kind === "forceAllModel" &&
		only(value, ["kind", "model", "thinking"]) &&
		typeof value.model === "string" &&
		modelId(value.model) &&
		(!("thinking" in value) ||
			(typeof value.thinking === "string" && level(value.thinking)))
	);
}
export function readSettings(
	read: Read,
	scope: FileScope,
): PersonalDocument | LayerError | null {
	if (read === null) return null;
	if ("error" in read) return read.error;
	const doc = read.document;
	if (!record(doc)) return "type";
	if (doc.version !== 1 && !(scope === "personal" && doc.version === 2))
		return "version";
	if (!validMaps(doc)) return "type";
	const maps = { roles: doc.roles, groups: doc.groups };
	if (doc.version === 1)
		return only(doc, ["version", "roles", "groups"])
			? { version: 1, ...maps }
			: "type";
	if (
		!only(doc, ["version", "roles", "groups", "presets", "permanent"]) ||
		!validPresets(doc.presets) ||
		!validPermanent(doc.permanent, doc.presets)
	)
		return "type";
	return {
		version: 2,
		...maps,
		presets: doc.presets,
		permanent: doc.permanent,
	};
}
export type PresetChange =
	| { kind: "create" | "edit"; id: string; preset: Preset }
	| { kind: "rename"; id: string; name: string };
// Only a confirmed preset change upgrades a v1 document. Never derive identity from the name.
export function changePreset(
	base: PersonalDocument | null,
	change: PresetChange,
): LibraryDocument | "type" | "changed" | "blank" | "taken" {
	const { id } = change;
	if (!text(id)) return "type";
	const presets = base?.version === 2 ? base.presets : {};
	if (Object.hasOwn(presets, id) !== (change.kind !== "create"))
		return "changed";
	const current = presets[id];
	const preset =
		change.kind === "rename"
			? { ...current, name: change.name }
			: change.preset;
	if (!presetShape(preset)) return "type";
	const names = new Set(
		Object.entries(presets)
			.filter(([key]) => key !== id)
			.map(([, item]) => item.name),
	);
	const issue = presetNameIssue(preset.name, names);
	if (issue) return issue;
	const previous = structuredClone(base);
	return {
		version: 2,
		roles: previous?.roles ?? {},
		groups: previous?.groups ?? {},
		presets: {
			...(previous?.version === 2 ? previous.presets : {}),
			[id]: structuredClone(preset),
		},
		permanent: previous?.version === 2 ? previous.permanent : null,
	};
}
const personalErrors = {
	changed: "changed",
	invalidJson: "invalidPersonal",
	unreadable: "unreadablePersonal",
	type: "personalType",
	version: "personalVersion",
} as const;
const sharedErrors = {
	changed: "sharedChanged",
	invalidJson: "invalidShared",
	unreadable: "unreadableShared",
	type: "sharedType",
	version: "sharedVersion",
} as const;
function presetRefusal() {
	return { ...select({}, null, null), ...diagnostic("presetProtocol") };
}
const transient = [
	"failed",
	"untrusted",
	"unverified",
	"offline",
	"unavailable",
	"invalidRules",
	"unreadableRules",
] as const;
function diagnostic(issue: keyof typeof errors | FileNotice) {
	const [reason, fix] = errors[typeof issue === "string" ? issue : issue.code];
	return { reason, fix: typeof issue === "string" ? fix : fix + issue.address };
}
function personalBaseline(snapshot: Snapshot): PersonalDocument | null {
	if (snapshot.personal) return snapshot.personal;
	const supplied = snapshot.assignments.personal ?? {};
	return validLayer(supplied)
		? { version: 1, roles: supplied.roles ?? {}, groups: supplied.groups ?? {} }
		: null;
}
function libraryState({
	personal,
	switches: { temporary, pause },
}: Pick<Snapshot, "personal" | "switches">) {
	const presets = personal?.version === 2 ? personal.presets : {};
	const { scope, choice: permanent } = effectivePreset(
		presets,
		personal?.version === 2 ? personal.permanent : null,
		temporary,
		pause,
	);
	let activePreset: ActivePreset = null;
	let source: PresetSource | null = null;
	if (permanent?.kind === "named") {
		const layer = presets[permanent.id];
		if (!layer) throw Error("Missing validated preset");
		activePreset = { ...permanent, scope, name: layer.name };
		source = { kind: "named", layer, scope };
	} else if (permanent) {
		activePreset = { ...permanent, scope };
		source = { ...permanent, scope };
	}
	return { presets, source, activePreset };
}
function editedMap(
	draft: Layer,
	before: Layer,
	kind: keyof Layer,
	key: string,
	{ field, value, undo }: Edit,
) {
	if (undo && Object.hasOwn(before[kind] ?? {}, key))
		return { ...draft[kind], [key]: { ...before[kind]?.[key] } };
	const pair = { ...draft[kind]?.[key] };
	if (field) {
		if (value === undefined) delete pair[field];
		else pair[field] = value;
	}
	const map = { ...draft[kind], [key]: pair };
	if (!field || !Object.keys(pair).length) delete map[key];
	return map;
}
function presetEdit(
	draft: Preset,
	before: Preset,
	edit: Parameters<PresetEditor["edit"]>[0],
	snapshot: Snapshot,
) {
	if ("name" in edit) return { ...draft, name: edit.name };
	const kind = "role" in edit ? "roles" : "groups";
	const key = "role" in edit ? edit.role : edit.group;
	if (
		"role" in edit
			? !snapshot.members.has(key)
			: ![...snapshot.members.values()].includes(key)
	)
		throw Error("Unknown preset subject");
	return { ...draft, [kind]: editedMap(draft, before, kind, key, edit) };
}
function listNotices({
	verification,
	location,
	personalError,
	fileNotice,
}: Pick<
	Snapshot,
	"verification" | "location" | "personalError" | "fileNotice"
>): ListNotices {
	const notices: ListNotices = {};
	if (location?.git && location.sharedRoot !== location.taskRoot)
		notices.linkedWorktree = true;
	if (fileNotice) notices.fileNotice = fileNotice;
	if (personalError && location)
		notices.personalNotice = {
			code: personalError,
			address: location.personalFile,
		};
	if ("rules" in verification) {
		const { rules } = verification;
		notices.rulesStatus =
			"error" in rules ? rules : rules.absent ? "absent" : "loaded";
	}
	return notices;
}
function sourceError(snapshot: Snapshot) {
	const notice = snapshot.fileNotice;
	return notice?.code === "copyFailed" ? undefined : notice;
}
function assignmentFailure(snapshot: Snapshot, fields: Fields) {
	if (snapshot.personalError && dependsOnAssignments(fields, "personal"))
		return snapshot.personalError;
	const shared = sourceError(snapshot);
	if (shared && dependsOnAssignments(fields, "project")) return shared;
}
function suspendedRoles(
	snapshot: Snapshot,
	members: Iterable<[string, string | null]> = snapshot.members,
) {
	const { source } = libraryState(snapshot);
	const roles: string[] = [];
	for (const [role, group] of members) {
		const fields = presetSelection(snapshot.assignments, source, role, group);
		if (assignmentFailure(snapshot, fields)) roles.push(role);
	}
	return roles;
}
function projectRequest(data: ListInput): ProjectRequest {
	const { cwd, catalog } = data;
	return "projectRoot" in data && data.projectRoot && data.catalogDir
		? { cwd, projectRoot: data.projectRoot, catalogDir: data.catalogDir }
		: catalog
			? { cwd, suppliedCatalog: true }
			: { cwd };
}
function sameProject(a: Project, b: Project) {
	return (
		a.project === b.project &&
		a.profile === b.profile &&
		a.git === b.git &&
		a.personalFile === b.personalFile &&
		a.sharedRoot === b.sharedRoot &&
		a.taskRoot === b.taskRoot
	);
}
export function ownership(
	project: Project,
	release: () => void,
	signal?: AbortSignal,
) {
	let closed = false,
		publishing = 0;
	function close() {
		if (closed) return;
		closed = true;
		signal?.removeEventListener("abort", close);
		if (!publishing) release();
	}
	if (signal?.aborted) close();
	else signal?.addEventListener("abort", close, { once: true });
	const active = () => !closed;
	// A rename already handed to the OS must finish before admitting a new owner.
	async function publish(
		run: (publication: Publication) => ReturnType<Storage["replace"]>,
		published: Publication["published"],
	) {
		if (closed) return "writeFailed" as const;
		let started = false;
		try {
			return await run({
				active,
				published,
				begin() {
					if (closed || started) return false;
					started = true;
					publishing++;
					return true;
				},
			});
		} finally {
			if (started && --publishing === 0 && closed) release();
		}
	}
	return { project, active, close, publish };
}
type Ownership = ReturnType<typeof ownership>;
// Only the post-rename signal establishes our own revision. Keep it through
// temporary read failures so retry never repeats a published write.
function receipt(owner: Ownership, read: () => Promise<Read>) {
	let installed: string | undefined;
	async function verify() {
		if (installed === undefined) return "writeFailed" as const;
		const data = await read().catch(() => ({
			error: "unreadable" as const,
		}));
		if (data && "error" in data)
			return data.error === "invalidJson"
				? ("changed" as const)
				: ("writeFailed" as const);
		return data?.raw === installed ? ("saved" as const) : ("changed" as const);
	}
	return {
		raw: () => installed,
		pending: () => installed !== undefined,
		verify,
		write: (run: Parameters<Ownership["publish"]>[0]) =>
			owner.publish(run, (raw) => {
				installed = raw;
			}),
	};
}
async function recoveryPlan(
	store: Storage,
	owner: Ownership,
	stillCurrent: () => Promise<boolean>,
): Promise<RecoveryPlan | null> {
	const { project, active } = owner;
	const candidate = await store.inspectRecovery?.(project).catch(() => null);
	if (!candidate || !active()) return null;
	const target = readSettings(candidate.target, "personal");
	const document = readSettings(candidate.backup, "personal");
	if (typeof target !== "string" || !document || typeof document === "string")
		return null;
	const proof = receipt(owner, () => store.read(project.personalFile));
	return {
		document,
		time: candidate.time,
		async save() {
			return store
				.lock(
					project,
					async (): Promise<SaveStatus | "unverifiedRecovery"> => {
						if (!(await stillCurrent())) return "changed";
						if (!proof.pending()) {
							const result = await proof.write(candidate.restore);
							if (result !== "saved") return result;
						}
						return (await proof.verify()) === "saved"
							? "saved"
							: "unverifiedRecovery";
					},
					active,
				)
				.catch(() =>
					proof.pending()
						? ("unverifiedRecovery" as const)
						: ("writeFailed" as const),
				);
		},
	};
}
type Install = (
	next: PersonalDocument,
	valid?: () => boolean,
) => ReturnType<Storage["replace"]>;
// One receipt per reviewed revision: a retry verifies an acknowledged rename instead of writing again.
export function fileRevision(
	store: Storage,
	owner: Ownership,
	scope: FileScope,
	previous: string | null,
) {
	const project = owner.project;
	const file =
		scope === "personal" ? project.personalFile : store.sharedFile(project);
	const proof = receipt(owner, () => store.read(file));
	return async function confirm<T>(recheck: (install: Install) => Promise<T>) {
		if (!owner.active()) return "writeFailed" as const;
		try {
			return await store.lock(
				project,
				async () => {
					if (!owner.active()) return "writeFailed" as const;
					if (proof.pending()) return proof.verify();
					return recheck((next, valid) =>
						proof.write((publication) =>
							store.replace(
								project,
								previous,
								next,
								scope,
								valid
									? {
											active: () => publication.active() && valid(),
											begin: () => valid() && publication.begin(),
											published: publication.published,
										}
									: publication,
							),
						),
					);
				},
				owner.active,
			);
		} catch {
			return proof.verify();
		}
	};
}

function languageMode(data: Read): LanguageMode | null {
	if (data === null) return "auto";
	if ("error" in data) return null;
	const doc = data.document;
	if (!record(doc) || !only(doc, ["version", "language"]) || doc.version !== 1)
		return null;
	const mode = doc.language;
	return mode === "auto" || mode === "ru" || mode === "en" ? mode : null;
}
async function languageEditor(
	store: LanguageStorage,
	owner: Ownership,
): Promise<LanguageState> {
	const auto = store.auto();
	try {
		const file = await store.file(owner.project);
		const initial = await store.read(file);
		const mode = languageMode(initial);
		function editor(mode: LanguageMode, raw: string | null): LanguageEditor {
			const proof = receipt(owner, () => store.read(file));
			let publishedMode: LanguageMode | undefined;
			async function confirmed(draft: LanguageMode): Promise<LanguageResult> {
				const result = await proof.verify();
				if (result !== "saved") return result;
				if (draft !== publishedMode) return "changed";
				return editor(draft, proof.raw() ?? null);
			}
			async function save(draft: LanguageMode): Promise<LanguageResult> {
				if (!owner.active()) return "writeFailed";
				const matches = async () =>
					(await store.file(owner.project).catch(() => null)) === file;
				try {
					if (!(await matches())) return "unsafeLocation";
					return await store.lock<LanguageResult>(
						file,
						async () => {
							if (!owner.active()) return "writeFailed";
							if (!(await matches())) return "unsafeLocation";
							if (proof.pending()) return confirmed(draft);
							const latest = await store.read(file);
							if (latest && "error" in latest)
								return latest.error === "changed" ? "unstable" : "languageRead";
							if ((latest?.raw ?? null) !== raw) return "changed";
							if (draft === mode) return editor(mode, raw);
							publishedMode = draft;
							const result = await proof.write((publication) =>
								store.replace(file, raw, draft, publication),
							);
							if (result !== "saved") return result;
							return editor(draft, proof.raw() ?? null);
						},
						owner.active,
					);
				} catch {
					return proof.pending() ? confirmed(draft) : "writeFailed";
				}
			}
			return { mode, auto, save };
		}
		if (mode && owner.active())
			return editor(mode, initial && "raw" in initial ? initial.raw : null);
	} catch {
		/* Never seed an edit from an unverified profile. */
	}
	return { mode: "auto", auto };
}
export function createOperations(
	packageVersion: string,
	facts?: Facts,
	ports?: DiscoveryPorts,
	storage?: Storage,
	models?: Models,
	languages?: LanguageStorage,
	live?: LiveSession,
): Operations & {
	sessionOverlay: (input: unknown) => Promise<Overlay | Denied>;
	connectedPreview: (
		input: unknown,
		overlay: string | undefined,
	) => Promise<Preview | Denied>;
	connectedLaunch: (
		input: unknown,
		overlay: string | undefined,
	) => Promise<Launch>;
} {
	const memory = live ?? (models ? createLiveSession() : undefined);
	const version = { protocolVersion: 1 as const, packageVersion };
	async function locate<M extends Mode>(
		raw: unknown,
		mode: M,
		owner?: Ownership,
		connected = false,
	) {
		let data: unknown;
		try {
			data = structuredClone(raw);
		} catch {
			data = null;
		}
		const v2 = record(data) && data.protocolVersion === 2;
		const deny = (code: keyof typeof errors): Denied => ({
			...version,
			...(v2 ? { protocolVersion: 2, activePreset: null } : {}),
			...(v2 || connected || live ? select({}, null, null) : knownFields(data)),
			kind: "denied",
			role: record(data) && text(data.role) ? data.role : null,
			...diagnostic(code),
			...(v2 && code === "invalid"
				? {
						fix: "Provide one catalog role and protocol v2 input. Use drafts only for preview.",
					}
				: {}),
		});
		if (!valid(data, mode)) return deny("invalid");
		if (connected && !("discovery" in data)) return deny("project");
		const { role, catalog } = data;
		let entries: CatalogEntry[] = [];
		let malformed: string[] = [];
		let catalogFailed = false;
		if (!ports) return deny("project");
		const found = await ports.findProject(projectRequest(data));
		if (
			owner &&
			(!owner.active() ||
				(!("error" in found) && !sameProject(found, owner.project)))
		)
			return deny("project");
		let project: string;
		if ("discovery" in data) {
			if ("error" in found) return deny(found.error);
			project = found.project;
			if (!catalog) {
				try {
					({ entries, malformed } = await ports.readCatalog(found.catalogDir));
				} catch {
					if (mode !== "list") return deny("catalog");
					// Keep the refusal, but finish the independent project checks for the menu.
					catalogFailed = true;
				}
			}
		} else project = data.project;
		if (catalog)
			entries = Object.entries(catalog).map(([name, group]) => ({
				name,
				group,
			}));
		const membership = buildCatalog(entries);
		if (role && membership.conflicts.has(role)) return deny("conflict");
		if (role && !membership.members.has(role))
			return deny("discovery" in data ? "unknown" : "invalid");
		const location = "error" in found ? null : found;
		if (memory?.signal.aborted) return deny("project");
		if (live && "error" in found) return deny(found.error);
		return {
			data,
			deny,
			found,
			location,
			project,
			membership,
			malformed,
			catalogFailed,
			ports,
		};
	}
	async function prepare<M extends Mode, T>(
		raw: unknown,
		mode: M,
		run: (snapshot: Snapshot, input: Request<M>) => Promise<T>,
		owner?: Ownership,
		transport?: { overlay: string | undefined },
	): Promise<T | Denied> {
		const target = await locate(raw, mode, owner, !!transport);
		if ("kind" in target) return target;
		const {
			data,
			deny,
			found,
			location,
			project,
			membership,
			malformed,
			ports,
		} = target;
		const { cwd, user, session, role } = data;
		const assignments = { ...data.assignments };
		const temporary = location && memory?.read(location);
		// Standalone protocol calls still accept the caller's explicit assignments.
		if (live || temporary) assignments.session = temporary?.layer ?? {};
		let switches: Switches = temporary ?? defaults;
		if (transport && role) {
			const layer =
				transport.overlay === undefined
					? { layer: {}, ...defaults }
					: readOverlay(
							transport.overlay,
							project,
							role,
							membership.members.get(role) ?? null,
							data.protocolVersion,
						);
			if (!layer)
				return {
					...deny("invalid"),
					reason: "Invalid session overlay",
					fix: `Refresh the session assignments for this project and role using protocol v${data.protocolVersion}.`,
				};
			assignments.session = layer.layer;
			switches = layer;
		}
		const previous: Snapshot["previous"] = { personal: null, project: null };
		let personal: PersonalDocument | null = null;
		let personalError: PersonalError | null = null;
		let fileNotice: FileNotice | undefined;
		if (location && storage) {
			const path = storage.sharedFile(location);
			const [mine, shared] = await Promise.all([
				storage.read(location.personalFile),
				storage.read(path),
			]);
			const document = readSettings(mine, "personal");
			if (typeof document === "string")
				personalError = personalErrors[document];
			else if (document) {
				personal = document;
				assignments.personal = {
					roles: document.roles,
					groups: document.groups,
				};
				if (mine && "raw" in mine) previous.personal = mine.raw;
			}
			const sharedDocument = readSettings(shared, "project");
			if (typeof sharedDocument === "string") {
				delete assignments.project;
				const line = shared && "error" in shared ? shared.line : undefined;
				fileNotice = {
					code: sharedErrors[sharedDocument],
					address: line ? `${path}:${line}` : path,
				};
			} else if (sharedDocument && shared && "raw" in shared) {
				assignments.project = {
					roles: sharedDocument.roles,
					groups: sharedDocument.groups,
				};
				previous.project = shared.raw;
				const copy = await storage
					.remember(location, shared.raw, owner?.active)
					.catch(() => "unreadable" as const);
				if (typeof copy === "string") {
					delete assignments.project;
					fileNotice = { code: sharedErrors[copy], address: path };
				} else if (!copy) fileNotice = { code: "copyFailed", address: path };
			}
			if (personalError) {
				delete assignments.personal;
				delete assignments.project;
			}
		}
		const verification: Snapshot["verification"] =
			"error" in found
				? found
				: {
						profile: found.profile,
						rules: await ports
							.readRules(found.sharedRoot)
							.catch(() => ({ error: "unreadableRules" as const })),
					};
		const presetError =
			switches.temporary?.kind === "named" && personal?.version !== 2
				? (personalError ?? "personalType")
				: null;
		const refusal = target.catalogFailed ? "catalog" : presetError;
		if (refusal) {
			const denied = deny(refusal);
			return mode === "list"
				? {
						...denied,
						...(presetError
							? { suspendedRoles: [...membership.members.keys()] }
							: {}),
						...listNotices({
							verification,
							location,
							personalError: presetError ?? personalError,
							fileNotice,
						}),
					}
				: denied;
		}
		let sessionRevision = temporary?.revision ?? 0;
		// Only a valid library proves absence. Never mutate the owner for a transported overlay.
		if (deletedReference(personal, switches)) {
			switches = { temporary: null, pause: switches.pause };
			if (
				!transport &&
				location &&
				temporary &&
				memory?.replace(location, sessionRevision, temporary.layer, switches)
			)
				sessionRevision++;
		}
		if (
			data.protocolVersion === 1 &&
			mode !== "list" &&
			(switches.temporary ||
				switches.pause ||
				(mode === "launch" && personal?.version === 2 && personal.permanent))
		)
			return {
				...version,
				kind: "denied",
				role: role ?? null,
				...presetRefusal(),
			};
		const result = await run(
			{
				...membership,
				location,
				personal,
				personalError,
				previous,
				switches,
				protocolVersion: data.protocolVersion,
				sessionRevision,
				...(fileNotice ? { fileNotice } : {}),
				verification,
				context: { cwd, user, session, project },
				malformed,
				assignments,
			},
			data,
		);
		// Save statuses can confirm a completed publication. Launch handles its verified fields separately.
		if (
			memory?.signal.aborted &&
			mode !== "launch" &&
			typeof result !== "string"
		)
			return deny("project");
		return result;
	}
	async function check<S extends PresetSelection>(
		snapshot: Snapshot,
		role: string | null,
		fields: Record<Field, S>,
		editor?: { levels: string[] | undefined },
	) {
		let restriction: RestrictionNotice | undefined;
		const deny = (code: keyof typeof errors, known = fields, suffix = "") => ({
			...known,
			...(restriction ? { restriction } : {}),
			reason: errors[code][0],
			fix: errors[code][1] + suffix,
		});
		const { model, thinking } = fields;
		const sourceIssue = assignmentFailure(snapshot, fields);
		if (!sourceIssue && model.value !== null && !modelId(model.value))
			return deny("invalidModel");
		if (sourceIssue || (thinking.value !== null && !level(thinking.value))) {
			// Missing or invalid Thinking must not unlock an independently known model.
			if (
				editor &&
				model.value &&
				modelId(model.value) &&
				"rules" in snapshot.verification
			)
				restriction = restrictionNotice(
					model.value,
					snapshot.verification.rules,
				);
			return {
				...fields,
				...diagnostic(sourceIssue ?? "invalidThinking"),
				...(restriction ? { restriction } : {}),
			};
		}
		if ("error" in snapshot.verification)
			return deny(snapshot.verification.error);
		const { profile, rules } = snapshot.verification;
		const actions = { model: action(model), thinking: action(thinking) };
		const target = { ...snapshot.context, role, profile, attempt: Symbol() };
		let proof: Proof | null = null;
		let problem: "untrusted" | "unverified" | "failed" = "unverified";
		try {
			const evidence = await facts?.(structuredClone(actions), { ...target });
			if (evidence && bound(evidence, target, actions)) {
				if (evidence.trusted === true) proof = evidence;
				else problem = "untrusted";
			}
		} catch {
			problem = "failed";
		}
		const known = {
			model: { ...model, value: proof?.model ?? model.value },
			thinking: { ...thinking, value: proof?.thinking ?? thinking.value },
		};
		if (proof) editor?.levels?.push(...proof.supported);
		if (editor) restriction = restrictionNotice(known.model.value, rules);
		const issue = assess(known.model.value, known.thinking.value, proof, rules);
		if (issue === "incompatible")
			return deny(issue, known, proof?.supported.join(", "));
		if (issue && issue !== "unverified") return deny(issue, known);
		if (issue || !known.model.value || !known.thinking.value)
			return deny(problem, known);
		return {
			model: { ...model, value: known.model.value },
			thinking: { ...thinking, value: known.thinking.value },
			actions,
		};
	}
	function restriction(snapshot: Snapshot, model: string): Issue | null {
		const { verification } = snapshot;
		if ("error" in verification) return diagnostic(verification.error);
		if ("error" in verification.rules)
			return diagnostic(verification.rules.error);
		const restriction = restrictionNotice(model, verification.rules);
		return restriction && restriction.kind !== "unverifiedModel"
			? { ...diagnostic(restriction.kind), restriction }
			: null;
	}
	async function describeEditor(
		snapshot: Snapshot,
		role: string | null,
		fields: Record<Field, PresetSelection>,
		levels?: string[],
	): Promise<Projection["proposed"]> {
		const result = await check(snapshot, role, fields, { levels });
		return "reason" in result
			? result
			: { model: result.model, thinking: result.thinking };
	}
	async function describe(
		snapshot: Snapshot,
		role: string | null,
		options: Assignments,
		group: string | null,
	): Promise<EditorDescription> {
		const { source } = libraryState(snapshot);
		const description = await describeEditor(
			snapshot,
			role,
			presetSelection(options, source, role, group),
		);
		return { ...description, ...contextFor(snapshot) };
	}
	function list(raw: unknown, owner?: Ownership) {
		return prepare(
			raw,
			"list",
			async (snapshot): Promise<List> => {
				const { assignments, malformed, conflicts, members } = snapshot;
				const { activePreset } = libraryState(snapshot);
				const notices = listNotices(snapshot);
				if (snapshot.personalError || sourceError(snapshot))
					notices.suspendedRoles = suspendedRoles(snapshot);
				async function listEntry(role: string | null, group: string | null) {
					if (
						snapshot.protocolVersion === 1 &&
						(activePreset ||
							snapshot.switches.pause ||
							snapshot.switches.temporary)
					)
						return presetRefusal();
					const entry = await describe(snapshot, role, assignments, group);
					// A field error may precede project verification in the launch
					// diagnostic. In the list an unscoped field needs the read failure.
					if (
						"error" in snapshot.verification &&
						(!entry.model.scope || !entry.thinking.scope)
					)
						return { ...entry, ...diagnostic(snapshot.verification.error) };
					return entry;
				}
				const grouped = Map.groupBy(members, ([, group]) => group);
				const groups: Group[] = [];
				for (const [name, entries] of grouped) {
					const header = name === null ? null : await listEntry(null, name);
					const roles = await Promise.all(
						entries.map(async ([role]) => {
							const current = await listEntry(role, name);
							return {
								role,
								current,
								differences: differences(current, header),
							};
						}),
					);
					groups.push({ name, header, roles });
				}
				groups.sort(
					(a, b) => Number(a.name === null) - Number(b.name === null),
				);
				return {
					packageVersion,
					protocolVersion: snapshot.protocolVersion,
					kind: "list",
					...(activePreset ? { activePreset } : {}),
					...notices,
					groups,
					malformed,
					conflicts: [...conflicts],
				};
			},
			owner,
		);
	}
	async function publicDescription(
		...args: Parameters<typeof describe>
	): Promise<Description> {
		const { restriction: _, ...description } = await describe(...args);
		return description;
	}
	async function selected(
		raw: unknown,
		owner?: Ownership,
		transport?: { overlay: string | undefined },
	): Promise<Selected> {
		const result = await prepare(
			raw,
			"preview",
			async (snapshot, input): Promise<Selected> => {
				const { role } = input;
				const group = snapshot.members.get(role) ?? null;
				const { activePreset } = libraryState(snapshot);
				if (activePreset && input.protocolVersion === 1)
					return {
						group,
						activePreset,
						response: { ...version, kind: "denied", role, ...presetRefusal() },
					};
				return {
					...(activePreset ? { activePreset } : {}),
					group,
					...(snapshot.fileNotice ? { fileNotice: snapshot.fileNotice } : {}),
					response: {
						packageVersion,
						protocolVersion: input.protocolVersion,
						kind: "preview",
						role,
						current: await publicDescription(
							snapshot,
							role,
							snapshot.assignments,
							group,
						),
						proposed: input.draft
							? await publicDescription(
									{ ...snapshot, personalError: null, fileNotice: undefined },
									role,
									input.draft,
									group,
								)
							: null,
					},
				};
			},
			owner,
			transport,
		);
		return "kind" in result ? { response: result, group: null } : result;
	}
	async function open(
		raw: ListInput,
		subject: Subject,
		store: Storage,
		choices: Models,
		owner: Ownership,
		scope: EditScope = "personal",
		menu = false,
	) {
		const input = structuredClone(raw);
		const role = "role" in subject ? subject.role : null;
		const name = "group" in subject ? subject.group : subject.role;
		const affected = (s: Snapshot) =>
			[...s.members].filter(([id, group]) =>
				role === null ? group === name : id === role,
			);
		return prepare(input, "list", initialize, owner);
		async function initialize(initial: Snapshot): Promise<OpenResult> {
			const membership = affected(initial);
			const refuse = (issue: keyof typeof errors | FileNotice): Denied => ({
				...version,
				kind: "denied",
				role,
				...select({}, role, null),
				...diagnostic(issue),
			});
			if ("error" in initial.verification)
				return refuse(initial.verification.error);
			if (!initial.location) return refuse("project");
			const project = initial.location;
			if (!membership.length) return refuse("unknown");
			const damaged =
				initial.personalError ??
				(scope === "project" ? sourceError(initial) : undefined);
			if (damaged)
				return {
					...refuse(damaged),
					affected: suspendedRoles(initial, membership),
				};
			const invalid =
				scope === "session"
					? "invalid"
					: scope === "personal"
						? "personalType"
						: "sharedType";
			if (!validLayer(initial.assignments[scope] ?? {})) return refuse(invalid);
			const group = role === null ? name : (initial.members.get(role) ?? null);
			let ids: string[];
			try {
				ids = (await choices()).filter((id) => text(id) && modelId(id));
			} catch {
				return refuse("failed");
			}
			type PendingSave = {
				impact: string;
				draft: Layer;
				revision: number;
				previous: string | null;
				changed: boolean;
				confirm: ReturnType<typeof fileRevision> | null;
			};
			async function save(
				pending: PendingSave,
				review: Review,
			): Promise<SaveResult> {
				async function recheck(install?: Install): Promise<SaveResult> {
					if (!owner.active()) return "writeFailed";
					for (let attempt = 1; ; attempt++) {
						const result = await prepare(
							input,
							"list",
							(fresh) => commit(fresh, pending, review, install),
							owner,
						);
						if (
							attempt === 3 ||
							typeof result === "string" ||
							!("reason" in result) ||
							result.reason !== errors.sharedChanged[0]
						)
							return result;
					}
				}
				if (pending.confirm) return pending.confirm(recheck);
				// In-memory session revisions never acquire the file lock.
				return recheck().catch(() => "writeFailed" as const);
			}
			async function commit(
				fresh: Snapshot,
				pending: PendingSave,
				review: Review,
				install?: Install,
			): Promise<SaveResult> {
				if ("error" in fresh.verification)
					return refuse(fresh.verification.error);
				if (
					!fresh.location ||
					affected(fresh).length !== membership.length ||
					membership.some(([id, group]) => fresh.members.get(id) !== group)
				)
					return "conflict";
				if (fresh.personalError)
					return fresh.personalError === "changed"
						? "unstablePersonal"
						: fresh.personalError;
				const issue = sourceError(fresh);
				if (scope === "project" && issue) return refuse(issue);
				const cleanRefresh = review.previewOnly && !pending.changed;
				if (
					!cleanRefresh &&
					(scope === "session"
						? fresh.sessionRevision !== pending.revision
						: fresh.previous[scope] !== pending.previous)
				)
					return "changed";
				const draft = cleanRefresh
					? (fresh.assignments[scope] ?? {})
					: pending.draft;
				if (!validLayer(draft)) return refuse(invalid);
				const checked = await forecast(fresh, draft);
				let retry: Denied | undefined;
				for (const row of [
					{ role, proposed: checked.proposed },
					...checked.members,
				]) {
					if (!row.proposed.reason) continue;
					if (issue && row.proposed.reason === errors[issue.code][0])
						return refuse(issue);
					const code = transient.find(
						(code) => errors[code][0] === row.proposed.reason,
					);
					// The snapshot is valid even if the user needs to change its model.
					if (cleanRefresh && (code === "offline" || code === "unavailable"))
						continue;
					if (!code) return checked;
					retry ??= {
						...refuse(code),
						...(ordinaryFields(row.proposed) ? row.proposed : {}),
						role: row.role,
					};
				}
				if (retry) return retry;
				if (
					checked.assignmentIssue ||
					review.previewOnly ||
					pending.impact !== impact(checked)
				)
					return checked;
				if (scope === "session") {
					if (!owner.active()) return "writeFailed";
					return memory?.replace(project, pending.revision, draft)
						? "saved"
						: "changed";
				}
				if (!install) return "writeFailed";
				return install({
					...(scope === "personal" && fresh.personal?.version === 2
						? fresh.personal
						: { version: 1 as const }),
					roles: draft.roles ?? {},
					groups: draft.groups ?? {},
				});
			}
			async function forecast(
				snapshot: Snapshot,
				draft: Layer,
				selecting = false,
				previous = snapshot.assignments,
			): Promise<Editor> {
				const base = snapshot.assignments[scope] ?? {};
				const options = { ...snapshot.assignments, [scope]: draft };
				const levels: string[] = [];
				const { activePreset, source } = libraryState(snapshot);
				const permanent =
					scope === "session" || snapshot.protocolVersion === 2 ? source : null;
				const restricted =
					menu &&
					!("error" in snapshot.verification) &&
					hasRestrictions(snapshot.verification.rules);
				const selection = (data: Assignments, id: string | null) =>
					presetSelection(data, permanent, id, group);
				async function projection(id: string | null, supported?: string[]) {
					const resolve = (assignments: Assignments, levels?: string[]) =>
						describeEditor(snapshot, id, selection(assignments, id), levels);
					const current = await resolve(snapshot.assignments);
					let proposed = await resolve(options, supported);
					let resetRestriction: RestrictionNotice | undefined;
					if (restricted && role === null && id !== null && draft.roles?.[id]) {
						// Only this member is projected, so other roles cannot affect its fallback.
						const reset = await resolve({
							...options,
							[scope]: { ...draft, roles: {} },
						});
						resetRestriction = reset.restriction;
					}
					// With a permanent preset only changed role pairs can introduce an incompatibility.
					if (
						permanent &&
						proposed.reason === errors.incompatible[0] &&
						(id === null ||
							(current.model.value === proposed.model.value &&
								current.thinking.value === proposed.thinking.value))
					) {
						proposed = { model: proposed.model, thinking: proposed.thinking };
					}
					return {
						current,
						proposed,
						...(resetRestriction ? { resetRestriction } : {}),
					};
				}
				const { current, proposed } = await projection(role, levels);
				const members =
					role === null
						? await Promise.all(
								membership.map(async ([id]) => {
									const member = await projection(id);
									return {
										role: id,
										before: { ...base.roles?.[id] },
										assignment: { ...draft.roles?.[id] },
										...member,
										differences: differences(member.proposed, proposed),
										...(scope === "project" &&
										(base.roles?.[id] || draft.roles?.[id])
											? {
													projectOverride: {
														before: { ...base.roles?.[id] },
														after: { ...draft.roles?.[id] },
													},
												}
											: {}),
									};
								}),
							)
						: [];
				const kind = role === null ? "groups" : "roles";
				const assignment = { ...draft[kind]?.[name] };
				// Explicit IDs are checked even under an override. Methods use their own effective forecast.
				const modelIssues = new Map<string | undefined, Issue>();
				for (const id of new Set([...ids, assignment.model])) {
					if (!id || id === "pi") continue;
					const issue = restriction(snapshot, id);
					if (issue) modelIssues.set(id, issue);
				}
				if (restricted) {
					for (const value of ["pi", undefined]) {
						let method = proposed;
						let variant = options;
						const selected = value === assignment.model;
						if (!selected) {
							const map = editedMap(draft, base, kind, name, {
								field: "model",
								...(value ? { value } : {}),
							});
							variant = {
								...options,
								[scope]: { ...draft, [kind]: map },
							};
							method = await describeEditor(
								snapshot,
								role,
								selection(variant, role),
							);
						}
						// Removing a group can expose a role underneath. Compare model sources
						// before resolving Pi so unchanged exceptions cannot veto the method.
						if (!method.restriction && members.length) {
							const before = selected ? previous : options;
							const affected = await Promise.all(
								members.map((member) => {
									const prior = selection(before, member.role).model;
									const fields = selection(variant, member.role);
									const { model } = fields;
									if (
										prior.scope === model.scope &&
										prior.source === model.source &&
										prior.value === model.value
									)
										return undefined;
									return selected
										? member.proposed
										: describeEditor(snapshot, member.role, fields);
								}),
							);
							method = affected.find((row) => row?.restriction) ?? method;
						}
						if (method.restriction && method.reason && method.fix)
							modelIssues.set(value, {
								reason: method.reason,
								fix: method.fix,
								restriction: method.restriction,
							});
					}
				}
				const assignmentIssue =
					(scope === "project" || menu) &&
					assignment.model &&
					assignment.model !== "pi" &&
					(assignment.model !== base[kind]?.[name]?.model ||
						(menu && selecting))
						? modelIssues.get(assignment.model)
						: undefined;
				const valid =
					!assignmentIssue &&
					!proposed.reason &&
					members.every((m) => !m.proposed.reason) &&
					validLayer(draft);
				const changed = changedAssignments(base, draft);
				const destination =
					scope === "session"
						? null
						: scope === "project"
							? store.sharedFile(project)
							: project.personalFile;
				const pending: PendingSave = {
					impact: "",
					draft,
					revision: snapshot.sessionRevision,
					previous: scope === "session" ? null : snapshot.previous[scope],
					changed,
					confirm:
						scope === "session"
							? null
							: fileRevision(store, owner, scope, snapshot.previous[scope]),
				};
				const card: Editor = {
					activePreset,
					name,
					scope,
					before: { ...base[kind]?.[name] },
					changed,
					destination,
					assignment,
					importsProject:
						scope === "project" &&
						snapshot.previous.project === null &&
						Object.values(base).some((map) => Object.keys(map).length > 0),
					modelIssues,
					...(assignmentIssue ? { assignmentIssue } : {}),
					...(snapshot.fileNotice ? { fileNotice: snapshot.fileNotice } : {}),
					group,
					current,
					proposed,
					members,
					levels,
					models: ids,
					canSave: valid && changed,
					async edit(edit) {
						const { member, field } = edit;
						if (
							member !== undefined &&
							!members.some((row) => row.role === member)
						)
							throw Error("Unknown group member");
						const kind = role !== null || member ? "roles" : "groups";
						const id = member ?? name;
						const map = editedMap(draft, base, kind, id, edit);
						return forecast(
							snapshot,
							{ ...draft, [kind]: map },
							field === "model",
							options,
						);
					},
					async save(options) {
						if (!options?.previewOnly && (!valid || !changed)) return "changed";
						return save(pending, options ?? {});
					},
				};
				pending.impact = impact(card);
				return card;
			}
			return forecast(initial, initial.assignments[scope] ?? {});
		}
	}
	function library(
		raw: ListInput,
		store: Storage,
		choices: Models,
		owner: Ownership,
	) {
		const input = structuredClone(raw);
		const destination = owner.project.personalFile;
		const refuse = (issue: keyof typeof errors | FileNotice): Denied => ({
			...version,
			kind: "denied",
			role: null,
			...select({}, null, null),
			...diagnostic(issue),
		});
		const modelChoices = async () =>
			(await choices()).filter((id) => text(id) && modelId(id));
		return prepare(
			input,
			"list",
			async (snapshot): Promise<PresetLibrary | Denied> => {
				if (snapshot.personalError)
					return {
						...refuse(snapshot.personalError),
						fix: `${errors[snapshot.personalError][1]} ${destination}`,
					};
				if (!snapshot.location) return refuse("project");
				const { presets, activePreset } = libraryState(snapshot);
				function reviewSelection<T>(
					review: (fresh: Snapshot) => Promise<T>,
					revisionError: "changed" | "selectionConflict" = "changed",
				) {
					return prepare(
						input,
						"list",
						async (fresh) => {
							if (fresh.personalError) return refuse(fresh.personalError);
							if (
								fresh.previous.personal !== snapshot.previous.personal ||
								fresh.sessionRevision !== snapshot.sessionRevision
							)
								return refuse(revisionError);
							return review(fresh);
						},
						owner,
					);
				}
				return {
					kind: "library",
					destination,
					activePreset,
					permanent: structuredClone(
						snapshot.personal?.version === 2
							? snapshot.personal.permanent
							: null,
					),
					temporary: structuredClone(snapshot.switches.temporary),
					pause: snapshot.switches.pause,
					remove: (id) => reviewSelection((fresh) => deletion(fresh, id)),
					async singleOptions() {
						return {
							models: (await modelChoices()).map((id) => ({
								id,
								issue: restriction(snapshot, id),
							})),
							afterSession: libraryState({
								personal: snapshot.personal,
								switches: { ...snapshot.switches, temporary: null },
							}).activePreset,
							async thinkingFor(model) {
								const levels: string[] = [];
								const { thinking, reason } = await describeEditor(
									snapshot,
									null,
									presetSelection(
										{},
										model ? { kind: "forceAllModel", model } : null,
										null,
										null,
									),
									levels,
								);
								return {
									inherited: reason ? null : thinking.value,
									rejected:
										reason === errors.incompatible[0] ? thinking.value : null,
									levels: model
										? thinkingLevels.filter((l) => levels.includes(l))
										: [],
								};
							},
						};
					},
					plan(change) {
						const seed = structuredClone(change);
						return reviewSelection(
							(fresh) => plan(fresh, seed),
							"force" in seed ? "selectionConflict" : "changed",
						);
					},
					presets: Object.entries(presets).map(([id, preset]) => ({
						id,
						name: preset.name,
					})),
					open(start) {
						const seed = structuredClone(start);
						return prepare(
							input,
							"list",
							(initial) =>
								initialize(initial, seed, snapshot.previous.personal),
							owner,
						);
					},
				};
			},
			owner,
		);

		async function selectionForecast(current: Snapshot, proposed: Snapshot) {
			const { activePreset: proposedPreset } = libraryState(proposed);
			const rows = await Promise.all(
				Array.from(current.members, async ([role, group]) => {
					const before = await describe(
						current,
						role,
						current.assignments,
						group,
					);
					const after = await describe(
						proposed,
						role,
						proposed.assignments,
						group,
					);
					const changes = (["model", "thinking"] as const).filter(
						(key) => before[key].value !== after[key].value,
					);
					return { role, group, current: before, proposed: after, changes };
				}),
			);
			const exceptions = (key: Field) =>
				rows.filter(
					(r) =>
						r.proposed[key].scope === "session" &&
						!r.proposed[key].preset &&
						proposedPreset?.scope === "personal",
				).length;
			const impact = {
				total: rows.length,
				changed: rows.filter((r) => r.changes.length).length,
				model: rows.filter((r) => r.changes.includes("model")).length,
				thinking: rows.filter((r) => r.changes.includes("thinking")).length,
			};
			return {
				exceptions: {
					model: exceptions("model"),
					thinking: exceptions("thinking"),
				},
				impact,
				rows,
				proposedPreset,
				stamp: JSON.stringify([
					rows,
					[...current.conflicts],
					proposedPreset,
					current.previous.project,
				]),
			};
		}
		async function deletion(
			snapshot: Snapshot,
			id: string,
		): Promise<Deletion | Denied> {
			const { personal, sessionRevision, switches } = snapshot;
			if (personal?.version !== 2 || !Object.hasOwn(personal.presets, id))
				return refuse("changed");
			const target = personal.presets[id];
			if (!target) return refuse("changed");
			const { name } = target;
			const permanent =
				personal.permanent?.kind === "named" && personal.permanent.id === id;
			const temporary =
				switches.temporary?.kind === "named" && switches.temporary.id === id;
			const next = structuredClone(personal);
			delete next.presets[id];
			if (permanent) next.permanent = null;
			const remaining = temporary
				? { temporary: null, pause: switches.pause }
				: switches;
			const forecast = (current: Snapshot) =>
				selectionForecast(current, {
					...current,
					personal: next,
					switches: remaining,
				});
			const { stamp, ...reviewed } = await forecast(snapshot);
			const protocolBlocked =
				snapshot.protocolVersion === 1 &&
				!!(reviewed.proposedPreset || remaining.pause);
			const previous = snapshot.previous.personal;
			const publish = fileRevision(store, owner, "personal", previous);
			const valid = () =>
				owner.active() &&
				(memory?.read(owner.project)?.revision ?? 0) === sessionRevision;
			function step(final: boolean): Deletion {
				return {
					kind: "deletion",
					name,
					permanent,
					temporary,
					final,
					...structuredClone(reviewed),
					protocolBlocked,
					activePreset: libraryState(snapshot).activePreset,
					async confirm() {
						if (!final) return step(true);
						const result = await publish((install) =>
							prepare(
								input,
								"list",
								async (fresh): Promise<SaveStatus | Deletion | Denied> => {
									if (
										!valid() ||
										fresh.personalError ||
										fresh.previous.personal !== previous
									)
										return "changed";
									const checked = await forecast(fresh);
									if (!valid()) return "changed";
									if (checked.stamp !== stamp) return deletion(fresh, id);
									return install(next, valid);
								},
								owner,
							),
						);
						if (result === "saved" && temporary)
							memory?.replace(
								owner.project,
								sessionRevision,
								snapshot.assignments.session ?? {},
								remaining,
							);
						return result;
					},
				};
			}
			return step(!permanent && !temporary);
		}

		async function plan(
			initial: Snapshot,
			change: ActivationChange,
		): Promise<Activation | Denied> {
			const { presets, activePreset } = libraryState(initial);
			const { scope } = change;
			const chosen =
				"force" in change
					? change.force
					: "id" in change && change.id !== null
						? { kind: "named" as const, id: change.id }
						: null;
			if (!validPermanent(chosen, presets)) return refuse("changed");
			const previous = initial.previous.personal;
			const confirm = fileRevision(store, owner, "personal", previous);
			const revision = initial.sessionRevision;
			const valid = () =>
				owner.active() &&
				(memory?.read(owner.project)?.revision ?? 0) === revision;
			async function forecast(current: Snapshot) {
				const switches: Switches = {
					temporary:
						scope === "reset"
							? null
							: scope === "session"
								? chosen
								: current.switches.temporary,
					pause:
						scope === "pause" ||
						(scope !== "reset" && scope !== "resume" && current.switches.pause),
				};
				const layer =
					scope === "reset" ? {} : (current.assignments.session ?? {});
				const personal = current.personal;
				const base = personalBaseline(current);
				const next: LibraryDocument = {
					version: 2,
					roles: base?.roles ?? {},
					groups: base?.groups ?? {},
					presets,
					permanent: chosen,
				};
				const proposed = {
					...current,
					switches,
					personal: scope === "personal" ? next : personal,
					assignments: { ...current.assignments, session: layer },
				};
				const result = await selectionForecast(current, proposed);
				let issue: Issue | null =
					scope === "personal" && !base ? diagnostic("personalType") : null;
				if (chosen?.kind === "forceAllModel")
					issue ??= restriction(current, chosen.model);
				const canSave =
					!issue &&
					result.rows.every((r) => !r.changes.length || !r.proposed.reason);
				return {
					issue,
					next,
					layer,
					switches,
					canSave,
					...result,
				};
			}
			const reviewed = await forecast(initial);
			let busy = false;
			return {
				kind: "activation",
				modelIssue: (id) => restriction(initial, id),
				...structuredClone({
					issue: reviewed.issue,
					change,
					activePreset,
					proposedPreset: reviewed.proposedPreset,
					rows: reviewed.rows,
					exceptions: reviewed.exceptions,
					impact: reviewed.impact,
					canSave: reviewed.canSave,
				}),
				async save() {
					if (busy || !valid() || !reviewed.canSave) return "changed";
					busy = true;
					try {
						const commit = (install?: Install) =>
							prepare(
								input,
								"list",
								async (fresh): Promise<SaveStatus> => {
									if (
										fresh.personalError ||
										fresh.previous.personal !== previous
									)
										return "changed";
									const checked = await forecast(fresh);
									if (
										!valid() ||
										reviewed.stamp !== checked.stamp ||
										!checked.canSave
									)
										return "changed";
									if (install) return install(checked.next, valid);
									let release: (() => void) | undefined;
									try {
										if (
											checked.switches.temporary?.kind === "named" &&
											store.holdLibrary
										) {
											const lease = await store
												.holdLibrary(owner.project)
												.catch(() => null);
											if (!lease) return "locked";
											release = lease;
										}
										const latest = await store.read(destination);
										if (
											!valid() ||
											(latest && "error" in latest) ||
											(latest?.raw ?? null) !== previous ||
											!memory?.replace(
												owner.project,
												revision,
												checked.layer,
												checked.switches,
												release,
											)
										)
											return "changed";
										release = undefined;
										return "saved";
									} finally {
										release?.();
									}
								},
								owner,
							);
						return await (scope === "personal" ? confirm(commit) : commit());
					} finally {
						busy = false;
					}
				},
			};
		}

		async function initialize(
			initial: Snapshot,
			start: PresetStart,
			previous: string | null,
		): Promise<PresetEditor | Denied> {
			if (initial.personalError) return refuse(initial.personalError);
			if (!initial.location) return refuse("project");
			if (initial.previous.personal !== previous) return refuse("changed");
			const { presets, activePreset, source } = libraryState(initial);
			if ("id" in start && !Object.hasOwn(presets, start.id))
				return refuse("changed");
			const editing = start.kind === "edit" || start.kind === "rename";
			const id = editing ? start.id : store.newPresetId();
			if (!text(id) || (!editing && Object.hasOwn(presets, id)))
				return refuse("changed");
			const editingActive =
				activePreset?.kind === "named" && activePreset.id === id;
			const issue = sourceError(initial);
			if (start.kind === "current" && issue && suspendedRoles(initial).length)
				return refuse(issue);
			const seed = "id" in start ? presets[start.id] : undefined;
			const before: Preset = {
				...(start.kind === "current"
					? capturePreset(initial.assignments, source, initial.members)
					: structuredClone(seed ?? { roles: {}, groups: {} })),
				name: editing && seed ? seed.name : "",
			};
			if (!presetShape(before)) return refuse("personalType");
			let ids: string[];
			try {
				ids = await modelChoices();
			} catch {
				return refuse("failed");
			}
			let ended = false;
			let saving = false;
			function stale(fresh: Snapshot) {
				if (fresh.personalError) return fresh.personalError;
				if (fresh.previous.personal !== previous) return "changed";
				if (
					fresh.switches.pause !== initial.switches.pause ||
					JSON.stringify(fresh.switches.temporary) !==
						JSON.stringify(initial.switches.temporary)
				)
					return "changed";
				if (
					!fresh.location ||
					fresh.members.size !== initial.members.size ||
					[...initial.members].some(
						([name, group]) => fresh.members.get(name) !== group,
					)
				)
					return "conflict";
				return null;
			}
			async function review(
				snapshot: Snapshot,
				draft: Preset,
				outdated?: { issue: Issue; retryRead: boolean },
			) {
				const change: PresetChange =
					start.kind === "rename"
						? { kind: "rename", id, name: draft.name }
						: { kind: editing ? "edit" : "create", id, preset: draft };
				const base = personalBaseline(snapshot);
				const next = base ? changePreset(base, change) : "type";
				const nameIssue = next === "blank" || next === "taken" ? next : null;
				const changed =
					before.name !== draft.name || changedAssignments(before, draft);
				const proposedPreset = editingActive
					? { ...activePreset, name: draft.name }
					: activePreset;
				const models = ids.map((id) => ({
					id,
					issue: restriction(snapshot, id),
				}));
				let assignmentIssue: Issue | null =
					outdated?.issue ??
					(next === "type" ? diagnostic("personalType") : null);
				for (const kind of ["roles", "groups"] as const) {
					for (const [key, { model }] of Object.entries(draft[kind])) {
						if (model && model !== "pi" && model !== before[kind][key]?.model)
							assignmentIssue ??= restriction(snapshot, model);
					}
				}
				const { groups, impact } = await presetForecast(
					snapshot.members,
					snapshot.assignments,
					source,
					draft,
					editingActive,
					async (role, fields) => {
						const levels: string[] = [];
						const description = await describeEditor(
							snapshot,
							role,
							fields,
							levels,
						);
						return { description, levels };
					},
				);
				const blocked = groups.flatMap((group) =>
					group.roles.filter((row) => row.blocked),
				);
				const validDraft = changed && typeof next !== "string";
				const canSave = validDraft && !assignmentIssue && !blocked.length;
				const retryable = (issue: Partial<Issue>) =>
					transient.some((code) => issue.reason === errors[code][0]);
				const canRecheck =
					validDraft &&
					!canSave &&
					(!assignmentIssue ||
						outdated?.retryRead ||
						retryable(assignmentIssue)) &&
					blocked.every((row) => retryable(row.proposed));
				const fileNotice = activePreset ? undefined : sourceError(snapshot);
				const stamp = JSON.stringify([
					snapshot.sessionRevision,
					groups,
					assignmentIssue,
				]);
				const confirm = fileRevision(store, owner, "personal", previous);
				async function commit(
					fresh: Snapshot,
					install: Install,
					previewOnly: boolean,
				): Promise<SaveStatus | PresetEditor> {
					const issue = stale(fresh);
					if (issue)
						return fresh.personalError === "changed"
							? "unstablePersonal"
							: issue;
					const checked = await review(fresh, draft);
					if (
						previewOnly ||
						!checked.editor.canSave ||
						stamp !== checked.stamp ||
						typeof checked.next === "string"
					)
						return checked.editor;
					const valid = () =>
						!ended &&
						(memory?.read(owner.project)?.revision ?? 0) ===
							fresh.sessionRevision;
					return valid() ? install(checked.next, valid) : "changed";
				}
				const editor: PresetEditor = {
					kind: "preset",
					operation: start.kind,
					scope: "personal",
					destination,
					id,
					changed,
					canSave,
					canRecheck,
					...(fileNotice ? { fileNotice } : {}),
					nameIssue,
					...structuredClone({
						before,
						preset: draft,
						activePreset,
						proposedPreset,
					}),
					...(assignmentIssue ? { assignmentIssue } : {}),
					groups,
					impact,
					models,
					async edit(edit) {
						if (start.kind === "rename" && !("name" in edit))
							throw Error("Rename only");
						const updated = presetEdit(draft, before, edit, snapshot);
						async function reviewEdit(
							current: Snapshot,
							problem?: typeof outdated,
						) {
							const { editor } = await review(current, updated, problem);
							// The inheritance preview supplies all picker choices from one rules read.
							if (
								!("name" in edit) &&
								edit.field === "model" &&
								edit.value === undefined
							) {
								const role = "role" in edit ? edit.role : null;
								const group =
									"group" in edit
										? edit.group
										: (current.members.get(edit.role) ?? null);
								const layer = presetEdit(
									draft,
									before,
									{ ...edit, value: "pi" },
									current,
								);
								const fields = presetSelection(
									{},
									{ kind: "named", layer },
									role,
									group,
								);
								const assigned =
									"role" in edit
										? draft.roles[edit.role]?.model
										: draft.groups[edit.group]?.model;
								editor.modelPicker = {
									pi: await describeEditor(current, role, fields),
									currentIssue:
										assigned && assigned !== "pi"
											? restriction(current, assigned)
											: null,
								};
							}
							return editor;
						}
						const refreshed = await prepare(
							input,
							"list",
							async (fresh) => {
								const issue = stale(fresh);
								if (!issue) return reviewEdit(fresh);
								return reviewEdit(snapshot, {
									issue: diagnostic(issue),
									retryRead: !!fresh.personalError,
								});
							},
							owner,
						);
						if (refreshed.kind === "preset") return refreshed;
						const { reason, fix } = refreshed;
						return reviewEdit(snapshot, {
							issue: { reason, fix },
							retryRead: true,
						});
					},
					cancel() {
						ended = true;
					},
					async save({ previewOnly = false } = {}) {
						if (ended || saving || (!canSave && !previewOnly)) return "changed";
						saving = true;
						try {
							const result = await confirm((install) =>
								prepare(
									input,
									"list",
									(fresh) => commit(fresh, install, previewOnly),
									owner,
								),
							);
							if (result === "saved") ended = true;
							return result;
						} finally {
							saving = false;
						}
					},
				};
				return { editor, next, stamp };
			}
			return (await review(initial, before)).editor;
		}
	}
	function launch(raw: unknown, transport?: { overlay: string | undefined }) {
		return prepare(
			raw,
			"launch",
			async (snapshot, { role }): Promise<Launch> => {
				const group = snapshot.members.get(role) ?? null;
				const { source } = libraryState(snapshot);
				const version = {
					packageVersion,
					protocolVersion: snapshot.protocolVersion,
					...contextFor(snapshot),
				};
				const result = await check(
					snapshot,
					role,
					presetSelection(snapshot.assignments, source, role, group),
				);
				if (memory?.signal.aborted)
					return {
						...version,
						role,
						kind: "denied",
						model: result.model,
						thinking: result.thinking,
						...diagnostic("project"),
					};
				return "reason" in result
					? { ...version, role, kind: "denied", ...result }
					: { ...version, role, kind: "allowed", ...result };
			},
			undefined,
			transport,
		);
	}
	return {
		...(languages
			? {
					async locale() {
						try {
							const mode = languageMode(
								await languages.read(await languages.file()),
							);
							if (mode && mode !== "auto") return mode;
						} catch {
							/* Unverified profile: display Auto. */
						}
						return languages.auto();
					},
				}
			: {}),
		selected,
		...(storage && models
			? {
					async begin(
						raw: ListInput,
						signal?: AbortSignal,
					): Promise<EditorSession | Denied> {
						const deny = (reason: keyof typeof errors): Denied => ({
							...version,
							kind: "denied",
							role: null,
							...select({}, null, null),
							...diagnostic(reason),
						});
						if (!valid(raw, "list")) return deny("invalid");
						if (!ports) return deny("project");
						const request = projectRequest(raw);
						const location = await ports.findProject(request);
						if ("error" in location) return deny(location.error);
						const lifetime =
							memory && signal
								? AbortSignal.any([signal, memory.signal])
								: (memory?.signal ?? signal);
						if (lifetime?.aborted) return deny("locked");
						const release = await storage.acquireEditor(location);
						if (typeof release === "string") return deny(release);
						const owner = ownership(location, release, lifetime);
						if (!owner.active()) return deny("locked");
						return {
							git: location.git,
							recovery: () =>
								recoveryPlan(storage, owner, async () => {
									const latest = await ports.findProject(request);
									return !("error" in latest) && sameProject(latest, location);
								}),
							close: owner.close,
							list: (raw) => list(raw, owner),
							selected: (raw) => selected(raw, owner),
							library: (input) => library(input, storage, models, owner),
							open: (input, subject, scope, menu) =>
								open(input, subject, storage, models, owner, scope, menu),
							...(languages
								? { language: () => languageEditor(languages, owner) }
								: {}),
						};
					},
				}
			: {}),
		async preview(raw) {
			return (await selected(raw)).response;
		},
		resolveLaunch: (raw) => launch(raw),
		async connectedPreview(raw, overlay) {
			return (await selected(raw, undefined, { overlay })).response;
		},
		connectedLaunch: (raw, overlay) => launch(raw, { overlay }),
		async sessionOverlay(raw) {
			const target = await locate(raw, "launch", undefined, true);
			if ("kind" in target) return target;
			const {
				data: { role, protocolVersion },
				location,
				membership,
				deny,
			} = target;
			if (!live || live.signal.aborted || !location) return deny("project");
			const current = live.read(location);
			if (storage && current?.temporary?.kind === "named") {
				const personal = readSettings(
					await storage.read(location.personalFile).catch(() => null),
					"personal",
				);
				if (live.signal.aborted) return deny("project");
				if (typeof personal !== "string" && deletedReference(personal, current))
					live.replace(location, current.revision, current.layer, {
						temporary: null,
						pause: current.pause,
					});
			}
			const switches = live.read(location) ?? defaults;
			if (protocolVersion === 1 && (switches.temporary || switches.pause))
				return deny("presetProtocol");
			return packOverlay(
				location.project,
				live.read(location)?.layer ?? {},
				role,
				membership.members.get(role) ?? null,
				protocolVersion,
				switches,
			);
		},
		list,
	};
}
