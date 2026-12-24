import {
	type Access,
	type Assignments,
	assess,
	buildCatalog,
	type CatalogEntry,
	changedAssignments,
	differences,
	type Field,
	type Layer,
	modelRestriction,
	type Rules,
	type Selection,
	select,
} from "../domain/index.js";
export type Context = {
	project: string;
	cwd: string;
	user: string;
	session: string;
	role: string;
};
export type Input = Context & {
	protocolVersion: 1;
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
export type Fields = Record<Field, Selection>;
type Version = { protocolVersion: 1; packageVersion: string };
type Denied = Version &
	Fields & { kind: "denied"; role: string | null; reason: string; fix: string };
type Allowed = Version & {
	kind: "allowed";
	role: string;
	actions: Actions;
} & Record<Field, Selection & { value: string }>;
export type Launch = Allowed | Denied;
export type Description = Fields & { reason?: string; fix?: string };
export type Preview = Version & {
	kind: "preview";
	role: string;
	current: Description;
	proposed: Description | null;
};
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
export type DiscoveryPorts = {
	readRules: (sharedRoot: string) => Promise<Rules>;
	findProject: (request: ProjectRequest) => Promise<Project | ProjectError>;
	readCatalog: (
		dir: string,
	) => Promise<{ entries: CatalogEntry[]; malformed: string[] }>;
};
export type Group = {
	name: string | null;
	header: Description | null;
	roles: { role: string; current: Description; differences: Field[] }[];
};
type FileNotice = {
	code: (typeof sharedErrors)[LayerError] | "copyFailed";
	address: string;
};
type FileScope = "personal" | "project";
export type EditScope = FileScope | "session";

type SessionRevision = { readonly layer: Layer; readonly revision: number };
// One instance per live Pi generation. Neither a request label nor a chat ID grants access.
export function createLiveSession() {
	const lifetime = new AbortController();
	const confirmed = new Map<string, SessionRevision>();
	const key = ({ project, profile, personalFile }: Project) =>
		JSON.stringify([project, profile, personalFile]);
	return {
		signal: lifetime.signal,
		read: (project: Project) => confirmed.get(key(project)),
		replace(project: Project, revision: number, draft: Layer) {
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
			confirmed.set(
				key(project),
				Object.freeze({ layer: Object.freeze(layer), revision: revision + 1 }),
			);
			return true;
		},
		shutdown() {
			confirmed.clear();
			lifetime.abort();
		},
	};
}
export type LiveSession = ReturnType<typeof createLiveSession>;
export type List = Version & {
	kind: "list";
	fileNotice?: FileNotice;
	groups: Group[];
	malformed: string[];
	conflicts: string[];
};
type OpenResult = Editor | (Denied & { affected?: string[] });
type SaveResult = SaveStatus | Editor | Denied;
type LayerError = "changed" | "invalidJson" | "unreadable" | "version" | "type";
type PersonalError = (typeof personalErrors)[LayerError];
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
		next: Required<Layer>,
		scope?: FileScope,
		publication?: Publication,
	) => Promise<
		| "saved"
		| "unstable"
		| "writeFailed"
		| "changed"
		| "permission"
		| "backupFailed"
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
	current: Description;
	proposed: Description;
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
		card.destination,
		row(card),
		card.members.map((m) => [m.role, row(m)]),
	]);
}
export type Editor = Projection & {
	scope: EditScope;
	destination: string | null;
	changed: boolean;
	importsProject: boolean;
	fileNotice?: FileNotice;
	name: string;
	group: string | null;
	assignmentIssue?: Pick<Description, "reason" | "fix">;
	members: (Projection & {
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
type Selected = {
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
	list: (input: unknown) => Promise<List | Denied>;
	selected: (input: unknown) => Promise<Selected>;
};
export type EditorSession = MenuReader & {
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
		o.protocolVersion !== 1 ||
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
	location: Project | null;
	previous: Record<FileScope, string | null>;
	sessionRevision: number;
	fileNotice?: FileNotice | undefined;
	personalError: PersonalError | null;
	context: Omit<Context, "role">;
	verification: ProjectError | { profile: string; rules: Rules };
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
const blockedByPersonal = ({ model, thinking }: Fields) =>
	model.scope !== "session" || thinking.scope !== "session";
const modelId = (id: string) =>
	/^[a-zA-Z0-9._-]+(?:\/[a-zA-Z0-9._-]+)+$/.test(id);
const level = (v: string) =>
	["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(v);
function action(field: Selection): Action {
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
function readOverlay(
	raw: string,
	project: string,
	role: string,
	group: string | null,
): Layer | null {
	let data: unknown;
	try {
		data = JSON.parse(raw);
	} catch {
		return null;
	}
	if (
		!record(data) ||
		!only(data, ["protocolVersion", "project", "assignments"]) ||
		data.protocolVersion !== 1 ||
		data.project !== project ||
		!/^[a-f0-9]{64}$/.test(project) ||
		!validLayer(data.assignments)
	)
		return null;
	const layer = data.assignments;
	if (!Object.keys(layer).length) return null;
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
	return layer;
}
function packOverlay(
	project: string,
	layer: Layer,
	role: string,
	group: string | null,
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
		value: Object.keys(assignments).length
			? JSON.stringify({ protocolVersion: 1, project, assignments })
			: undefined,
	};
}
function loadLayer(
	read: Read,
	options: Assignments,
	scope: FileScope,
): LayerError | null {
	if (read === null) return null;
	if ("error" in read) return read.error;
	const doc = read.document;
	if (
		!record(doc) ||
		!only(doc, ["version", "roles", "groups"]) ||
		!record(doc.roles) ||
		!record(doc.groups)
	)
		return "type";
	if (doc.version !== 1) return "version";
	const data = { roles: doc.roles, groups: doc.groups };
	if (!validLayer(data)) return "type";
	options[scope] = data;
	return null;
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
function diagnostic(issue: keyof typeof errors | FileNotice) {
	const [reason, fix] = errors[typeof issue === "string" ? issue : issue.code];
	return { reason, fix: typeof issue === "string" ? fix : fix + issue.address };
}
function sourceError(snapshot: Snapshot) {
	const notice = snapshot.fileNotice;
	return notice?.code === "copyFailed" ? undefined : notice;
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
function ownership(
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
		const deny = (code: keyof typeof errors): Denied => ({
			...version,
			...(connected || live ? select({}, null, null) : knownFields(data)),
			kind: "denied",
			role: record(data) && text(data.role) ? data.role : null,
			...diagnostic(code),
		});
		if (!valid(data, mode)) return deny("invalid");
		if (connected && !("discovery" in data)) return deny("project");
		const { role, catalog } = data;
		let entries: CatalogEntry[] = [];
		let malformed: string[] = [];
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
					return deny("catalog");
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
		if (transport && role) {
			const layer =
				transport.overlay === undefined
					? {}
					: readOverlay(
							transport.overlay,
							project,
							role,
							membership.members.get(role) ?? null,
						);
			if (!layer)
				return {
					...deny("invalid"),
					reason: "Invalid session overlay",
					fix: "Refresh the session assignments for this project and role using protocol v1.",
				};
			assignments.session = layer;
		}
		const previous: Snapshot["previous"] = { personal: null, project: null };
		let personalError: PersonalError | null = null;
		let fileNotice: FileNotice | undefined;
		if (location && storage) {
			const path = storage.sharedFile(location);
			const [mine, shared] = await Promise.all([
				storage.read(location.personalFile),
				storage.read(path),
			]);
			const mineIssue = loadLayer(mine, assignments, "personal");
			if (mineIssue) personalError = personalErrors[mineIssue];
			if (mine && "raw" in mine) previous.personal = mine.raw;
			const issue = loadLayer(shared, assignments, "project");
			if (issue) {
				delete assignments.project;
				const line = shared && "error" in shared ? shared.line : undefined;
				fileNotice = {
					code: sharedErrors[issue],
					address: line ? `${path}:${line}` : path,
				};
			} else if (shared && "raw" in shared) {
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
		const result = await run(
			{
				...membership,
				location,
				personalError,
				previous,
				sessionRevision: temporary?.revision ?? 0,
				...(fileNotice ? { fileNotice } : {}),
				verification:
					"error" in found
						? found
						: {
								profile: found.profile,
								rules: await ports
									.readRules(found.sharedRoot)
									.catch(() => ({ error: "unreadableRules" as const })),
							},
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
	async function check(
		snapshot: Snapshot,
		role: string | null,
		fields: Fields,
		levels?: string[],
	) {
		const deny = (code: keyof typeof errors, known = fields, suffix = "") => ({
			...known,
			reason: errors[code][0],
			fix: errors[code][1] + suffix,
		});
		const { model, thinking } = fields;
		if (snapshot.personalError && blockedByPersonal(fields))
			return deny(snapshot.personalError);
		const problemFile = sourceError(snapshot);
		if (problemFile && (!model.scope || !thinking.scope))
			return { ...fields, ...diagnostic(problemFile) };
		if (model.value !== null && !modelId(model.value))
			return deny("invalidModel");
		if (thinking.value !== null && !level(thinking.value))
			return deny("invalidThinking");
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
		if (proof) levels?.push(...proof.supported);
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
	async function describe(
		snapshot: Snapshot,
		role: string | null,
		options: Assignments,
		group: string | null,
	): Promise<Description> {
		const result = await check(snapshot, role, select(options, role, group));
		if ("reason" in result) return result;
		return { model: result.model, thinking: result.thinking };
	}
	function list(raw: unknown, owner?: Ownership) {
		return prepare(
			raw,
			"list",
			async (snapshot): Promise<List> => {
				const { assignments, malformed, conflicts, members } = snapshot;
				async function listEntry(role: string | null, group: string | null) {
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
					...version,
					kind: "list",
					...(snapshot.fileNotice ? { fileNotice: snapshot.fileNotice } : {}),
					groups,
					malformed,
					conflicts: [...conflicts],
				};
			},
			owner,
		);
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
				return {
					group,
					...(snapshot.fileNotice ? { fileNotice: snapshot.fileNotice } : {}),
					response: {
						...version,
						kind: "preview",
						role,
						current: await describe(
							snapshot,
							role,
							snapshot.assignments,
							group,
						),
						proposed: input.draft
							? await describe(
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
			if (initial.personalError)
				return {
					...refuse(initial.personalError),
					affected: membership
						.filter(([id, group]) =>
							blockedByPersonal(select(initial.assignments, id, group)),
						)
						.map(([id]) => id),
				};
			const issue = sourceError(initial);
			if (scope === "project" && issue) return refuse(issue);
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
				proof: ReturnType<typeof receipt> | null;
			};
			async function save(
				pending: PendingSave,
				review: Review,
			): Promise<SaveResult> {
				if (!owner.active()) return "writeFailed";
				async function recheck(): Promise<SaveResult> {
					if (!owner.active()) return "writeFailed";
					if (pending.proof?.pending()) return pending.proof.verify();
					for (let attempt = 1; ; attempt++) {
						const result = await prepare(
							input,
							"list",
							(fresh) => commit(fresh, pending, review),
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
				try {
					// The file write lock prepares personal storage. Session revisions use an in-memory compare-and-replace instead.
					return scope === "session"
						? await recheck()
						: await store.lock<SaveResult>(project, recheck, owner.active);
				} catch {
					return pending.proof?.verify() ?? "writeFailed";
				}
			}
			async function commit(
				fresh: Snapshot,
				pending: PendingSave,
				review: Review,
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
				const transient = [
					"failed",
					"untrusted",
					"unverified",
					"offline",
					"unavailable",
					"invalidRules",
					"unreadableRules",
				] as const;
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
						...row.proposed,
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
				if (!pending.proof) return "writeFailed";
				return pending.proof.write((publication) =>
					store.replace(
						project,
						pending.previous,
						{
							roles: draft.roles ?? {},
							groups: draft.groups ?? {},
						},
						scope,
						publication,
					),
				);
			}
			async function forecast(
				snapshot: Snapshot,
				draft: Layer,
				selecting = false,
			): Promise<Editor> {
				const base = snapshot.assignments[scope] ?? {};
				const options = { ...snapshot.assignments, [scope]: draft };
				const levels: string[] = [];
				const current = await describe(
					snapshot,
					role,
					snapshot.assignments,
					group,
				);
				const result = await check(
					snapshot,
					role,
					select(options, role, group),
					levels,
				);
				const proposed: Description =
					"reason" in result
						? result
						: { model: result.model, thinking: result.thinking };
				const members =
					role === null
						? await Promise.all(
								membership.map(async ([id]) => {
									const member = await describe(snapshot, id, options, group);
									return {
										role: id,
										before: { ...base.roles?.[id] },
										assignment: { ...draft.roles?.[id] },
										current: await describe(
											snapshot,
											id,
											snapshot.assignments,
											group,
										),
										proposed: member,
										differences: differences(member, proposed),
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
				// Check newly assigned IDs even when the author's effective pair is personal.
				const restriction =
					(scope === "project" || menu) &&
					assignment.model &&
					assignment.model !== "pi" &&
					(assignment.model !== base[kind]?.[name]?.model ||
						(menu && selecting)) &&
					!("error" in snapshot.verification)
						? modelRestriction(assignment.model, snapshot.verification.rules)
						: null;
				const valid =
					!restriction &&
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
					proof:
						destination === null
							? null
							: receipt(owner, () => store.read(destination)),
				};
				const card: Editor = {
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
					...(restriction ? { assignmentIssue: diagnostic(restriction) } : {}),
					...(snapshot.fileNotice ? { fileNotice: snapshot.fileNotice } : {}),
					group,
					current,
					proposed,
					members,
					levels,
					models: ids,
					canSave: valid && changed,
					async edit({ member, field, value, undo }) {
						if (
							member !== undefined &&
							!members.some((row) => row.role === member)
						)
							throw Error("Unknown group member");
						const kind = role !== null || member ? "roles" : "groups";
						const id = member ?? name;
						const pair = { ...draft[kind]?.[id] };
						if (field) {
							if (value === undefined) delete pair[field];
							else pair[field] = value;
						}
						const map = { ...draft[kind], [id]: pair };
						if (!field || !Object.keys(pair).length) delete map[id];

						if (undo && Object.hasOwn(base[kind] ?? {}, id))
							map[id] = { ...base[kind]?.[id] };
						return forecast(
							snapshot,
							{ ...draft, [kind]: map },
							field === "model",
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
	function launch(raw: unknown, transport?: { overlay: string | undefined }) {
		return prepare(
			raw,
			"launch",
			async (snapshot, { role }): Promise<Launch> => {
				const group = snapshot.members.get(role) ?? null;
				const result = await check(
					snapshot,
					role,
					select(snapshot.assignments, role, group),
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
						const location = await ports.findProject(projectRequest(raw));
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
							close: owner.close,
							list: (raw) => list(raw, owner),
							selected: (raw) => selected(raw, owner),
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
				data: { role },
				location,
				membership,
				deny,
			} = target;
			if (!live || live.signal.aborted || !location) return deny("project");
			return packOverlay(
				location.project,
				live.read(location)?.layer ?? {},
				role,
				membership.members.get(role) ?? null,
			);
		},
		list,
	};
}
