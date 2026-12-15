import {
	type Access,
	type Assignments,
	assess,
	buildCatalog,
	type CatalogEntry,
	type Field,
	type Personal,
	type Rules,
	reconcile,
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
	roles: { role: string; current: Description }[];
};
export type List = Version & {
	kind: "list";
	groups: Group[];
	malformed: string[];
	conflicts: string[];
};
type OpenResult = Editor | (Denied & { affected?: string[] });
type SaveResult = SaveStatus | Editor | Denied;
type PersonalError =
	| "changed"
	| "unreadablePersonal"
	| "invalidPersonal"
	| "personalVersion"
	| "personalType";
type Read =
	{ raw: string; document: unknown } | { error: PersonalError } | null;
export type Storage = {
	read: (file: string) => Promise<Read>;
	lock: <T>(
		project: Project,
		run: () => Promise<T>,
	) => Promise<T | "unsafeLocation" | "locked" | "permission">;
	replace: (
		project: Project,
		previous: string | null,
		next: Required<Personal>,
	) => Promise<"saved" | "changed" | "permission" | "backupFailed">;
};
export type Models = () => Promise<string[]>;
type Subject = { role: string } | { group: string };
type Edit = { member?: string; field?: Field; value?: string };
type SaveStatus =
	| "saved"
	| "conflict"
	| "writeFailed"
	| "locked"
	| "unsafeLocation"
	| "permission"
	| "backupFailed"
	| PersonalError;
export type Editor = {
	name: string;
	group: string | null;
	current: Description;
	proposed: Description;
	members: { role: string; proposed: Description }[];
	models: string[];
	levels: string[];
	canSave: boolean;
	edit: (edit: Edit) => Promise<Editor>;
	save: () => Promise<SaveResult>;
};
type Selected = { response: Preview | Denied; group: string | null };
export type Operations = {
	open?: (input: ListInput, subject: Subject) => Promise<OpenResult>;
	list: (input: unknown) => Promise<List | Denied>;
	selected: (input: unknown) => Promise<Selected>;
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
	previous: string | null;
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
function validPersonal(data: unknown): data is Personal {
	if (!assignments({ personal: data })) return false;
	for (const map of Object.values(data as Personal))
		for (const { model, thinking } of Object.values(map)) {
			if (model !== undefined && model !== "pi" && !modelId(model))
				return false;
			if (thinking !== undefined && thinking !== "pi" && !level(thinking))
				return false;
		}
	return true;
}
function loadPersonal(read: Read, options: Assignments): PersonalError | null {
	if (read === null) return null;
	if ("error" in read) return read.error;
	const doc = read.document;
	if (
		!record(doc) ||
		!only(doc, ["version", "roles", "groups"]) ||
		!record(doc.roles) ||
		!record(doc.groups)
	)
		return "personalType";
	if (doc.version !== 1) return "personalVersion";
	const data = { roles: doc.roles, groups: doc.groups };
	if (!validPersonal(data)) return "personalType";
	options.personal = data;
	return null;
}
export function createOperations(
	packageVersion: string,
	facts?: Facts,
	ports?: DiscoveryPorts,
	storage?: Storage,
	models?: Models,
): Operations {
	const version = { protocolVersion: 1 as const, packageVersion };
	async function prepare<M extends Mode, T>(
		raw: unknown,
		mode: M,
		run: (snapshot: Snapshot, input: Request<M>) => Promise<T>,
	): Promise<T | Denied> {
		let data: unknown;
		try {
			data = structuredClone(raw);
		} catch {
			data = null;
		}
		const deny = (code: keyof typeof errors): Denied => ({
			...version,
			...knownFields(data),
			kind: "denied",
			role: record(data) && text(data.role) ? data.role : null,
			reason: errors[code][0],
			fix: errors[code][1],
		});
		if (!valid(data, mode)) return deny("invalid");
		const { cwd, user, session, role, catalog } = data;
		const assignments = { ...data.assignments };
		let entries: CatalogEntry[] = [];
		let malformed: string[] = [];
		if (!ports) return deny("project");
		const found = await ports.findProject(
			"projectRoot" in data && data.projectRoot && data.catalogDir
				? { cwd, projectRoot: data.projectRoot, catalogDir: data.catalogDir }
				: catalog
					? { cwd, suppliedCatalog: true }
					: { cwd },
		);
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
		const read =
			location && storage ? await storage.read(location.personalFile) : null;
		const personalError = loadPersonal(read, assignments);
		if (personalError) {
			delete assignments.personal;
			delete assignments.project;
		}
		return run(
			{
				...membership,
				location,
				personalError,
				previous: read && "raw" in read ? read.raw : null,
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
	async function selected(raw: unknown): Promise<Selected> {
		const result = await prepare(
			raw,
			"preview",
			async (snapshot, input): Promise<Selected> => {
				const { role } = input;
				const group = snapshot.members.get(role) ?? null;
				return {
					group,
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
									{ ...snapshot, personalError: null },
									role,
									input.draft,
									group,
								)
							: null,
					},
				};
			},
		);
		return "kind" in result ? { response: result, group: null } : result;
	}
	async function open(
		raw: ListInput,
		subject: Subject,
		store: Storage,
		choices: Models,
	) {
		const input = structuredClone(raw);
		const role = "role" in subject ? subject.role : null;
		const name = "group" in subject ? subject.group : subject.role;
		const affected = (s: Snapshot) =>
			[...s.members].filter(([id, group]) =>
				role === null ? group === name : id === role,
			);
		return prepare(input, "list", async (initial): Promise<OpenResult> => {
			const membership = affected(initial);
			const refuse = (code: keyof typeof errors): Denied => ({
				...version,
				kind: "denied",
				role,
				...select({}, role, null),
				reason: errors[code][0],
				fix: errors[code][1],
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
			if (!validPersonal(initial.assignments.personal ?? {}))
				return refuse("personalType");
			const group = role === null ? name : (initial.members.get(role) ?? null);
			let ids: string[];
			try {
				ids = (await choices()).filter((id) => text(id) && modelId(id));
			} catch {
				return refuse("failed");
			}
			async function commit(
				base: Personal,
				draft: Personal,
			): Promise<SaveResult> {
				return prepare(input, "list", async (fresh): Promise<SaveResult> => {
					if ("error" in fresh.verification)
						return refuse(fresh.verification.error);
					if (
						fresh.location?.personalFile !== project.personalFile ||
						affected(fresh).length !== membership.length ||
						membership.some(([id, group]) => fresh.members.get(id) !== group)
					)
						return "conflict";
					if (fresh.personalError) return fresh.personalError;
					const merged = reconcile(
						base,
						fresh.assignments.personal ?? {},
						draft,
					);
					if (!merged) return "conflict";
					if (!validPersonal(merged)) return "personalType";
					const checked = await forecast(fresh, merged);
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
						const code = transient.find(
							(code) => errors[code][0] === row.proposed.reason,
						);
						if (!code) return checked;
						retry ??= { ...refuse(code), ...row.proposed, role: row.role };
					}
					if (retry) return retry;
					// A lost acknowledgement must not rotate the backup on retry.
					if (!checked.canSave && fresh.previous !== null) return "saved";
					return store.replace(project, fresh.previous, merged);
				});
			}
			async function forecast(
				snapshot: Snapshot,
				draft: Personal,
			): Promise<Editor> {
				const base = snapshot.assignments.personal ?? {};
				const options = { ...snapshot.assignments, personal: draft };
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
								membership.map(async ([id]) => ({
									role: id,
									proposed: await describe(snapshot, id, options, group),
								})),
							)
						: [];
				const valid =
					!proposed.reason &&
					members.every((m) => !m.proposed.reason) &&
					validPersonal(draft);
				const changed =
					JSON.stringify(reconcile(base, base, draft)) !==
					JSON.stringify(reconcile(base, base, base));
				return {
					name,
					group,
					current,
					proposed,
					members,
					levels,
					models: ids,
					canSave: valid && changed,
					async edit({ member, field, value }) {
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
						return forecast(snapshot, { ...draft, [kind]: map });
					},
					async save() {
						if (!valid || !changed) return "changed";
						try {
							return await store.lock(project, async () => {
								for (let attempts = 0; attempts < 3; attempts++) {
									const outcome = await commit(base, draft);
									if (outcome !== "changed") return outcome;
								}
								return "changed";
							});
						} catch {
							return "writeFailed";
						}
					},
				};
			}
			return forecast(initial, initial.assignments.personal ?? {});
		});
	}
	return {
		selected,
		...(storage && models
			? {
					open: (raw: ListInput, subject: Subject) =>
						open(raw, subject, storage, models),
				}
			: {}),
		async preview(raw) {
			return (await selected(raw)).response;
		},
		resolveLaunch(raw) {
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
					return "reason" in result
						? { ...version, role, kind: "denied", ...result }
						: { ...version, role, kind: "allowed", ...result };
				},
			);
		},
		list(raw) {
			return prepare(raw, "list", async (snapshot): Promise<List> => {
				const { assignments, malformed, conflicts, members } = snapshot;
				const grouped = Map.groupBy(members, ([, group]) => group);
				const groups: Group[] = [];
				for (const [name, entries] of grouped) {
					const header =
						name === null
							? null
							: await describe(snapshot, null, assignments, name);
					const roles = await Promise.all(
						entries.map(async ([role]) => ({
							role,
							current: await describe(snapshot, role, assignments, name),
						})),
					);
					groups.push({ name, header, roles });
				}
				groups.sort(
					(a, b) => Number(a.name === null) - Number(b.name === null),
				);
				return {
					...version,
					kind: "list",
					groups,
					malformed,
					conflicts: [...conflicts],
				};
			});
		},
	};
}
