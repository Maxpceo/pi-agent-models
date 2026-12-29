import { differences, presetSelection, } from "../domain/index.js";
const keys = ["model", "thinking"];
// A header is a default, not a launch. Only changed effective role pairs can block a save.
export async function presetForecast(members, assignments, active, draft, editingActive, describe) {
    const contents = { kind: "named", layer: draft };
    async function row(role, group, assignment) {
        const own = presetSelection({}, contents, role, group);
        const before = presetSelection(assignments, active, role, group);
        const after = editingActive
            ? presetSelection(assignments, { ...contents, scope: active?.scope ?? "personal" }, role, group)
            : before;
        const current = await describe(role, before);
        // Identical actions for one role need one proof, even if the authors differ.
        async function resolve(fields, prior, checked) {
            if (fields.model.value !== prior.model.value ||
                fields.thinking.value !== prior.thinking.value)
                return describe(role, fields);
            const { description, levels } = checked;
            return {
                levels,
                description: {
                    ...description,
                    model: { ...fields.model, value: description.model.value },
                    thinking: { ...fields.thinking, value: description.thinking.value },
                },
            };
        }
        const proposed = after === before ? current : await resolve(after, before, current);
        const item = active
            ? await resolve(own, after, proposed)
            : await describe(role, own);
        const changes = keys.filter((field) => current.description[field].value !== proposed.description[field].value);
        // A session field masks this edit only if the underlying preset choice changed.
        const previous = editingActive
            ? presetSelection({}, active, role, group)
            : own;
        const masked = keys.filter((field) => after[field].scope === "session" &&
            after[field].preset === null &&
            (previous[field].value !== own[field].value ||
                previous[field].source !== own[field].source));
        return {
            assignment: { ...assignment },
            contents: item.description,
            levels: item.levels,
            current: current.description,
            proposed: proposed.description,
            supported: proposed.levels,
            changes,
            masked,
            blocked: role !== null && changes.length > 0 && !!proposed.description.reason,
        };
    }
    const groups = [];
    const impact = { total: members.size, changed: 0, model: 0, thinking: 0 };
    for (const [name, entries] of Map.groupBy(members, ([, group]) => group)) {
        const header = name === null ? null : await row(null, name, draft.groups[name]);
        const roles = await Promise.all(entries.map(async ([role]) => {
            const item = await row(role, name, draft.roles[role]);
            if (item.changes.length)
                impact.changed++;
            for (const field of item.changes)
                impact[field]++;
            return {
                ...item,
                role,
                differences: differences(item.contents, header?.contents ?? null),
            };
        }));
        groups.push({ name, header, roles });
    }
    groups.sort((a, b) => Number(a.name === null) - Number(b.name === null));
    return { groups, impact };
}
