export type Scope = "session" | "personal" | "project";
export type Field = "model" | "thinking";
type Pair<T> = Partial<Record<Field, T>>;
export type Assignments<T = string> = Partial<
	Record<
		Scope,
		{ roles?: Record<string, Pair<T>>; groups?: Record<string, Pair<T>> }
	>
>;
export type Selection = {
	value: string | null;
	source: "role" | "group" | "role-pi" | "group-pi" | "unset";
	scope: Scope | null;
	preset: null;
};
export function select(
	assignments: Assignments<unknown>,
	role: string | null,
	group: string | null,
) {
	function field(key: Field): Selection {
		for (const scope of ["session", "personal", "project"] as const) {
			const entry = assignments[scope];
			const candidates = [
				["role", role === null ? undefined : entry?.roles?.[role]],
				["group", group === null ? undefined : entry?.groups?.[group]],
			] as const;
			for (const [source, pair] of candidates) {
				if (!pair || !Object.hasOwn(pair, key)) continue;
				const value = pair[key];
				if (value === "pi")
					return { value: null, scope, source: `${source}-pi`, preset: null };
				return {
					value: typeof value === "string" ? value : null,
					scope,
					source,
					preset: null,
				};
			}
		}
		return { value: null, scope: null, source: "unset", preset: null };
	}
	return { model: field("model"), thinking: field("thinking") };
}

export type CatalogEntry = { name: string; group: string | null };
export function buildCatalog(entries: readonly CatalogEntry[]) {
	const members = new Map<string, string | null>();
	const conflicts = new Set<string>();
	for (const { name, group } of entries) {
		if (members.has(name)) conflicts.add(name);
		else members.set(name, group);
	}
	for (const name of conflicts) members.delete(name);
	return { members, conflicts };
}

export type Rules =
	| { deniedProviders: string[]; deniedModels: string[] }
	| { error: "invalidRules" | "unreadableRules" };
export type Access = {
	availability: "available" | "unavailable" | "offline";
	supported: string[];
};

export function modelRestriction(model: string | null, rules: Rules) {
	if ("error" in rules) return rules.error;
	if (!model) return null;
	const provider = model.slice(0, model.indexOf("/"));
	if (rules.deniedProviders.includes(provider)) return "providerDenied";
	if (rules.deniedModels.includes(model)) return "modelDenied";
	return null;
}

export function assess(
	model: string | null,
	thinking: string | null,
	access: Access | null,
	rules: Rules,
) {
	const restriction = modelRestriction(model, rules);
	if (restriction) return restriction;
	if (!access) return "unverified";
	if (access.availability === "offline") return "offline";
	if (
		!model ||
		model === "unknown/unknown" ||
		access.availability !== "available"
	)
		return "unavailable";
	if (!thinking || !access.supported.length) return "unverified";
	return access.supported.includes(thinking) ? null : "incompatible";
}

export type Layer = NonNullable<Assignments[Scope]>;
export type FieldConflict = {
	kind: keyof Layer;
	name: string;
	field: Field;
	saved: string | undefined;
	draft: string | undefined;
};
export type Resolution = FieldConflict & { keep: "saved" | "draft" };

export function differences(
	fields: Record<Field, Selection>,
	header: Record<Field, Selection> | null,
) {
	return (["model", "thinking"] as const).filter((key) => {
		const base = header?.[key].value;
		return (
			base != null && fields[key].value !== null && fields[key].value !== base
		);
	});
}

// A decision applies to the saved value the user saw, even when a later
// writer restores the original base while the question is open.
export function reconcileValue(
	before: string | undefined,
	current: string | undefined,
	next: string | undefined,
	answer?: Pick<Resolution, "saved" | "keep">,
) {
	if (before === next || current === next) return "saved";
	if ((answer ? answer.saved : before) !== current) return "conflict";
	return answer?.keep ?? "draft";
}

// Absence is a value here: removing an override must survive a concurrent
// change to its neighbour, but may not overwrite a change to the same field.
export function reconcile(
	base: Layer,
	saved: Layer,
	draft: Layer,
	answers: readonly Resolution[] = [],
): Required<Layer> | FieldConflict {
	const merged: Required<Layer> = { roles: {}, groups: {} };
	for (const kind of ["roles", "groups"] as const) {
		const names = new Set(
			[base, saved, draft].flatMap((layer) => Object.keys(layer[kind] ?? {})),
		);
		for (const name of names) {
			const pair: Pair<string> = {};
			for (const field of ["model", "thinking"] as const) {
				const before = base[kind]?.[name]?.[field];
				const current = saved[kind]?.[name]?.[field];
				const next = draft[kind]?.[name]?.[field];
				const answer = answers.findLast(
					(a) =>
						a.kind === kind &&
						a.name === name &&
						a.field === field &&
						a.draft === next,
				);
				const decision = reconcileValue(before, current, next, answer);
				if (decision === "conflict")
					return { kind, name, field, saved: current, draft: next };
				const value = decision === "saved" ? current : next;
				if (value !== undefined) pair[field] = value;
			}
			if (Object.keys(pair).length)
				Object.defineProperty(merged[kind], name, {
					value: pair,
					enumerable: true,
				});
		}
	}
	return merged;
}
