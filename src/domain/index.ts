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
	role: string,
	group: string | null,
) {
	function field(key: Field): Selection {
		for (const scope of ["session", "personal", "project"] as const) {
			const entry = assignments[scope];
			const candidates = [
				["role", entry?.roles?.[role]],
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
