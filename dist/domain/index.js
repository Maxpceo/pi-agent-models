export function select(assignments, role, group) {
    function field(key) {
        for (const scope of ["session", "personal", "project"]) {
            const entry = assignments[scope];
            const candidates = [
                ["role", role === null ? undefined : entry?.roles?.[role]],
                ["group", group === null ? undefined : entry?.groups?.[group]],
            ];
            for (const [source, pair] of candidates) {
                if (!pair || !Object.hasOwn(pair, key))
                    continue;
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
export function buildCatalog(entries) {
    const members = new Map();
    const conflicts = new Set();
    for (const { name, group } of entries) {
        if (members.has(name))
            conflicts.add(name);
        else
            members.set(name, group);
    }
    for (const name of conflicts)
        members.delete(name);
    return { members, conflicts };
}
export function hasRestrictions(rules) {
    return (!("error" in rules) &&
        (rules.deniedProviders.length > 0 || rules.deniedModels.length > 0));
}
// Unknown evidence requires a separate explanation, not a confirmed match.
export function restrictionNotice(model, rules) {
    if ("error" in rules)
        return;
    if (!model)
        return hasRestrictions(rules) ? { kind: "unverifiedModel" } : undefined;
    const provider = model.slice(0, model.indexOf("/"));
    if (rules.deniedProviders.includes(provider))
        return { kind: "providerDenied", provider };
    if (rules.deniedModels.includes(model))
        return { kind: "modelDenied", model };
}
export function modelRestriction(model, rules) {
    if ("error" in rules)
        return rules.error;
    const notice = restrictionNotice(model, rules);
    return notice && notice.kind !== "unverifiedModel" ? notice.kind : null;
}
export function assess(model, thinking, access, rules) {
    const restriction = modelRestriction(model, rules);
    if (restriction)
        return restriction;
    if (!access)
        return "unverified";
    if (access.availability === "offline")
        return "offline";
    if (!model ||
        model === "unknown/unknown" ||
        access.availability !== "available")
        return "unavailable";
    if (!thinking || !access.supported.length)
        return "unverified";
    return access.supported.includes(thinking) ? null : "incompatible";
}
export function effectivePreset(presets, permanent, temporary, pause) {
    if (temporary &&
        (temporary.kind !== "named" || Object.hasOwn(presets, temporary.id)))
        return { scope: "session", choice: temporary };
    return { scope: "personal", choice: pause ? null : permanent };
}
// An ordinary gap needs the next layer. A preset gap goes straight to Pi.
export function dependsOnAssignments({ model, thinking }, scope) {
    if (scope === "personal") {
        if (model.scope === "session" && model.preset === "forceAllModel")
            return false;
        return (model.scope !== "session" ||
            thinking.scope !== "session" ||
            model.preset === "named");
    }
    return [model, thinking].some((field) => field.preset === null &&
        (field.scope === null || field.scope === "project"));
}
// A stored selection replaces the entire personal and project fallback, not the session.
export function presetSelection(assignments, active, role, group) {
    if (!active)
        return select(assignments, role, group);
    const fields = select({
        session: active.scope === "session" ? {} : (assignments.session ?? {}),
        personal: active.kind === "named" ? active.layer : {},
    }, role, group);
    const field = (key) => {
        const selected = fields[key];
        if (selected.scope === "session")
            return selected;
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
export function capturePreset(assignments, active, members) {
    const roles = Object.fromEntries(Array.from(members, ([role, group]) => {
        const { model, thinking } = presetSelection(assignments, active, role, group);
        return [
            role,
            { model: model.value ?? "pi", thinking: thinking.value ?? "pi" },
        ];
    }));
    return { roles, groups: {} };
}
export function differences(fields, header) {
    return ["model", "thinking"].filter((key) => {
        const base = header?.[key].value;
        return (base != null && fields[key].value !== null && fields[key].value !== base);
    });
}
export function changedAssignments(base, draft) {
    for (const kind of ["roles", "groups"]) {
        const names = new Set([
            ...Object.keys(base[kind] ?? {}),
            ...Object.keys(draft[kind] ?? {}),
        ]);
        for (const name of names) {
            for (const field of ["model", "thinking"]) {
                if (base[kind]?.[name]?.[field] !== draft[kind]?.[name]?.[field])
                    return true;
            }
        }
    }
    return false;
}
