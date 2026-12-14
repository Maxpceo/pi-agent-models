import {
	type Assignments,
	type Field,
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
type Action = { action: "omit" } | { action: "send"; value: string };
type Actions = Record<Field, Action>;
type Pair = Record<Field, string>;
export type Facts = (
	actions: Actions,
	context: Context,
) => Promise<Pair | null>;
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
type Description = Fields & { reason?: string; fix?: string };
export type Preview = Version & {
	kind: "preview";
	role: string;
	current: Description;
	proposed: Description | null;
};
export type Operations = {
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
function valid(o: unknown, preview: boolean): o is PreviewInput {
	const contextual = ["project", "cwd", "user", "session", "role"];
	return (
		record(o) &&
		o.protocolVersion === 1 &&
		only(o, [
			...contextual,
			"protocolVersion",
			"catalog",
			"assignments",
			"draft",
		]) &&
		contextual.every((name) => text(o[name])) &&
		record(o.catalog) &&
		Object.hasOwn(o.catalog, String(o.role)) &&
		Object.entries(o.catalog).every(
			([name, group]) => text(name) && (group === null || text(group)),
		) &&
		assignments(o.assignments) &&
		(!("draft" in o) || (preview && assignments(o.draft)))
	);
}
const modelId = (id: string) => /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._/-]+$/.test(id);
const level = (v: string) =>
	["off", "minimal", "low", "medium", "high", "xhigh", "max"].includes(v);
function action(field: Selection): Action {
	return field.value === null
		? { action: "omit" }
		: { action: "send", value: field.value };
}
export function createOperations(
	packageVersion: string,
	facts?: Facts,
): Operations {
	const version = { protocolVersion: 1 as const, packageVersion };
	function parse(raw: unknown, preview: boolean): PreviewInput | Denied {
		let data: unknown;
		try {
			data = structuredClone(raw);
		} catch {
			data = null;
		}
		if (valid(data, preview)) return data;
		return {
			...version,
			...knownFields(data),
			kind: "denied",
			role: record(data) && text(data.role) ? data.role : null,
			reason: "Invalid request",
			fix: "Provide one catalog role and protocol v1 input. Use drafts only for preview.",
		};
	}
	async function check(input: Input, options: Assignments): Promise<Launch> {
		const { project, cwd, user, session, role } = input;
		const fields = select(options, role, input.catalog[role] ?? null);
		const deny = (reason: string): Denied => ({
			...version,
			kind: "denied",
			role,
			...fields,
			reason,
			fix: "Check the assignments and verify the child model and Thinking.",
		});
		const { model, thinking } = fields;
		if (model.value !== null && !modelId(model.value))
			return deny("Invalid model");
		if (thinking.value !== null && !level(thinking.value))
			return deny("Invalid Thinking");
		const actions = { model: action(model), thinking: action(thinking) };
		let proof: Pair | null | undefined;
		try {
			proof = await facts?.(structuredClone(actions), {
				project,
				cwd,
				user,
				session,
				role,
			});
		} catch {
			return deny("Child verification failed");
		}
		if (
			!proof ||
			!text(proof.model) ||
			!modelId(proof.model) ||
			!level(proof.thinking) ||
			(model.value !== null && model.value !== proof.model) ||
			(thinking.value !== null && thinking.value !== proof.thinking)
		)
			return deny("Unverified child pair");
		return {
			...version,
			kind: "allowed",
			role,
			model: { ...model, value: proof.model },
			thinking: { ...thinking, value: proof.thinking },
			actions,
		};
	}
	return {
		async preview(raw) {
			const input = parse(raw, true);
			if ("kind" in input) return input;
			const describe = async (a: Assignments) => {
				const result = await check(input, a);
				const { model, thinking } = result;
				return result.kind === "denied"
					? { model, thinking, reason: result.reason, fix: result.fix }
					: { model, thinking };
			};
			return {
				...version,
				kind: "preview",
				role: input.role,
				current: await describe(input.assignments),
				proposed: input.draft ? await describe(input.draft) : null,
			};
		},
		async resolveLaunch(raw) {
			const input = parse(raw, false);
			return "kind" in input ? input : check(input, input.assignments);
		},
	};
}
