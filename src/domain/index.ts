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

export type RestrictionNotice =
	| { kind: "providerDenied"; provider: string }
	| { kind: "modelDenied"; model: string }
	| { kind: "unverifiedModel" };

export function hasRestrictions(rules: Rules) {
	return (
		!("error" in rules) &&
		(rules.deniedProviders.length > 0 || rules.deniedModels.length > 0)
	);
}

// Unknown evidence requires a separate explanation, not a confirmed match.
export function restrictionNotice(
	model: string | null,
	rules: Rules,
): RestrictionNotice | undefined {
	if ("error" in rules) return;
	if (!model)
		return hasRestrictions(rules) ? { kind: "unverifiedModel" } : undefined;
	const provider = model.slice(0, model.indexOf("/"));
	if (rules.deniedProviders.includes(provider))
		return { kind: "providerDenied", provider };
	if (rules.deniedModels.includes(model)) return { kind: "modelDenied", model };
}

export function modelRestriction(model: string | null, rules: Rules) {
	if ("error" in rules) return rules.error;
	const notice = restrictionNotice(model, rules);
	return notice && notice.kind !== "unverifiedModel" ? notice.kind : null;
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
export type PresetChoice =
	| null
	| { kind: "named"; id: string }
	| { kind: "forceAllModel"; model: string; thinking?: string };
export function effectivePreset(
	presets: Readonly<Record<string, Layer>>,
	permanent: PresetChoice,
	temporary: PresetChoice,
	pause: boolean,
) {
	if (
		temporary &&
		(temporary.kind !== "named" || Object.hasOwn(presets, temporary.id))
	)
		return { scope: "session" as const, choice: temporary };
	return { scope: "personal" as const, choice: pause ? null : permanent };
}
export type PresetSource = { scope?: "session" | "personal" } & (
	| { kind: "named"; layer: Layer }
	| { kind: "forceAllModel"; model: string; thinking?: string }
);
export type PresetSelection = Pick<Selection, "value" | "scope"> & {
	source: Selection["source"] | "forceAllModel";
	preset: PresetSource["kind"] | null;
};

// An ordinary gap needs the next layer. A preset gap goes straight to Pi.
export function dependsOnAssignments(
	{ model, thinking }: Record<Field, PresetSelection>,
	scope: "personal" | "project",
) {
	if (scope === "personal") {
		if (model.scope === "session" && model.preset === "forceAllModel")
			return false;
		return (
			model.scope !== "session" ||
			thinking.scope !== "session" ||
			model.preset === "named"
		);
	}
	return [model, thinking].some(
		(field) =>
			field.preset === null &&
			(field.scope === null || field.scope === "project"),
	);
}

// A stored selection replaces the entire personal and project fallback, not the session.
export function presetSelection(
	assignments: Assignments,
	active: PresetSource | null,
	role: string | null,
	group: string | null,
): Record<Field, PresetSelection> {
	if (!active) return select(assignments, role, group);
	const fields = select(
		{
			session: active.scope === "session" ? {} : (assignments.session ?? {}),
			personal: active.kind === "named" ? active.layer : {},
		},
		role,
		group,
	);
	const field = (key: Field): PresetSelection => {
		const selected = fields[key];
		if (selected.scope === "session") return selected;
		const preset = active.kind;
		if (active.kind === "forceAllModel" && active[key] !== undefined)
			return {
				value: active[key],
				source: "forceAllModel",
				scope: active.scope ?? "personal",
				preset,
			};
		return {
			...selected,
			scope: selected.scope === null ? null : (active.scope ?? "personal"),
			preset,
		};
	};
	return { model: field("model"), thinking: field("thinking") };
}

// Capture choices, never the values supplied later by a particular child profile.
export function capturePreset(
	assignments: Assignments,
	active: PresetSource | null,
	members: ReadonlyMap<string, string | null>,
): Required<Layer> {
	const roles = Object.fromEntries(
		Array.from(members, ([role, group]) => {
			const { model, thinking } = presetSelection(
				assignments,
				active,
				role,
				group,
			);
			return [
				role,
				{ model: model.value ?? "pi", thinking: thinking.value ?? "pi" },
			];
		}),
	);
	return { roles, groups: {} };
}

type Values = Record<Field, Pick<Selection, "value">>;
export function differences(fields: Values, header: Values | null) {
	return (["model", "thinking"] as const).filter((key) => {
		const base = header?.[key].value;
		return (
			base != null && fields[key].value !== null && fields[key].value !== base
		);
	});
}

export function changedAssignments(base: Layer, draft: Layer) {
	for (const kind of ["roles", "groups"] as const) {
		const names = new Set([
			...Object.keys(base[kind] ?? {}),
			...Object.keys(draft[kind] ?? {}),
		]);
		for (const name of names) {
			for (const field of ["model", "thinking"] as const) {
				if (base[kind]?.[name]?.[field] !== draft[kind]?.[name]?.[field])
					return true;
			}
		}
	}
	return false;
}
