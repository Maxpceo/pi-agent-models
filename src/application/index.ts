import {
	type Access,
	type Assignments,
	assess,
	buildCatalog,
	type CatalogEntry,
	type Field,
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
type Selected = { response: Preview | Denied; group: string | null };
export type Operations = {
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
	context: Omit<Context, "role">;
	verification: ProjectError | { profile: string; rules: Rules };
	malformed: string[];
	assignments: Assignments;
};
export const rulePath = ".pi/agent-models.rules.json";
const restoreModel =
	"Restore access and retry or explicitly choose another model.";
export const errors = {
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
export function createOperations(
	packageVersion: string,
	facts?: Facts,
	ports?: DiscoveryPorts,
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
		const { cwd, user, session, role, catalog, assignments } = data;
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
		return run(
			{
				...membership,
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
	) {
		const deny = (code: keyof typeof errors, known = fields, suffix = "") => ({
			...known,
			reason: errors[code][0],
			fix: errors[code][1] + suffix,
		});
		const { model, thinking } = fields;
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
						current: await describe(snapshot, role, input.assignments, group),
						proposed: input.draft
							? await describe(snapshot, role, input.draft, group)
							: null,
					},
				};
			},
		);
		return "kind" in result ? { response: result, group: null } : result;
	}
	return {
		selected,
		async preview(raw) {
			return (await selected(raw)).response;
		},
		resolveLaunch(raw) {
			return prepare(
				raw,
				"launch",
				async (snapshot, { role, assignments }): Promise<Launch> => {
					const group = snapshot.members.get(role) ?? null;
					const result = await check(
						snapshot,
						role,
						select(assignments, role, group),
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
