import { errors, } from "../application/index.js";
import { agentUnit, direction, end, enter, esc, graphemes, home, left, line, listKeys, listText, matches, move, part, pgDown, pgUp, restrictionLabel, right, search, } from "./terminal.js";
const fields = ["model", "thinking"];
const { measure, ellipsize, pad, pair, wrap, wrapNotice } = listText;
// Names are data, including names imported from a file, never terminal sequences.
const escapedCode = (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`;
const escapeName = (name) => name.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029\\]/gu, escapedCode);
const safe = (name) => escapeName(name.trim() !== name ? `«${name}»` : name);
// A delimiter can itself be part of a name. Escape significant spacing instead.
export const targetName = (name) => escapeName(name).replace(/^\s|\s$|(?<= ) /gu, escapedCode);
function deletionOutcome(t, plan) {
    const next = plan.proposedPreset;
    if (plan.protocolBlocked)
        return t.presetProtocol;
    return next
        ? presetLabel(t, next) +
            " · " +
            (next.scope === "session" ? t.temporary : t.mine)
        : t.ordinaryResult;
}
function tail(value, width) {
    if (measure(value) <= width)
        return value;
    let result = "";
    for (const c of Array.from(graphemes.segment(value)).reverse()) {
        if (measure(c.segment + result) >= width)
            break;
        result = c.segment + result;
    }
    return `…${result}`;
}
function entries(d) {
    const result = [];
    const match = matches(d.query);
    for (const group of d.card.groups) {
        const roles = group.roles.filter((r) => match(r.role));
        if (!roles.length)
            continue;
        const folded = (d.query ? d.filtered : d.folded).has(group.name);
        const header = { group, found: roles.length, folded, row: group.header };
        result.push(header);
        if (!folded)
            for (const row of roles)
                result.push({ ...header, role: row.role, row, marks: row.differences });
    }
    return result;
}
function subject(e) {
    if (e.role !== undefined)
        return { role: e.role };
    if (e.group.name === null)
        throw Error("Ungrouped has no preset fields");
    return { group: e.group.name };
}
function rowFor(card, e) {
    const group = card.groups.find((g) => g.name === e.group.name);
    const row = e.role === undefined
        ? group?.header
        : group?.roles.find((r) => r.role === e.role);
    if (!row)
        throw Error("Missing preset row");
    return row;
}
function itemChanged(d, item) {
    const row = rowFor(d.card, item.entry);
    return fields.some((field) => row.assignment[field] !== item.entry.row?.assignment[field]);
}
function active(card) {
    return (card.proposedPreset?.kind === "named" && card.proposedPreset.id === card.id);
}
// Impact counts only value changes. Equal values can still change their source.
function unchanged(plan, row) {
    const { current, proposed } = row;
    if (row.masked?.length ||
        current.reason ||
        proposed.reason ||
        "restriction" in current ||
        "restriction" in proposed)
        return false;
    return fields.every((field) => {
        const a = current[field], b = proposed[field];
        if (a.value === null ||
            a.value !== b.value ||
            a.source !== b.source ||
            a.scope !== b.scope ||
            a.preset !== b.preset ||
            (plan.kind === "preset" && plan.fileNotice && a.source === "unset"))
            return false;
        if (!a.preset)
            return true;
        const before = plan.activePreset, after = plan.proposedPreset;
        return (before?.scope === after?.scope &&
            (a.preset !== "named" ||
                (before?.kind === "named" &&
                    after?.kind === "named" &&
                    before.id === after.id &&
                    before.name === after.name)));
    });
}
function source(t, f, group, preset) {
    const pi = f.source === "unset" || f.source.endsWith("-pi");
    const owner = f.source.startsWith("group")
        ? `${f.preset ? t.presetGroup : t.group} · ${group}`
        : f.source.startsWith("role")
            ? f.preset
                ? t.presetRole
                : t.role
            : "";
    const scope = f.scope === "personal" || (f.preset && preset?.scope === "personal")
        ? t.mine
        : f.scope === "project"
            ? t.shared
            : f.scope === "session" || (f.preset && preset?.scope === "session")
                ? t.temporary
                : "";
    const title = preset?.kind === "named" ? safe(preset.name) : preset ? t.allModel : "";
    return [
        pi ? t.piDefault : "",
        owner,
        preset && f.preset ? title : "",
        preset === undefined ? "" : scope,
    ]
        .filter(Boolean)
        .join(" · ");
}
export function presetLabel(t, preset) {
    return preset.kind === "named"
        ? safe(preset.name)
        : `${t.allModel} · ${preset.model} · ${preset.thinking ?? t.piDefault}`;
}
function reported(t, card) {
    const messages = new Set();
    for (const g of card.groups)
        for (const row of g.roles)
            for (const field of row.masked) {
                const value = row.proposed[field];
                const owner = value.source.startsWith("group")
                    ? `${t.group}: ${g.name}`
                    : `${t.card}: ${row.role}`;
                messages.add(t.removeSession
                    .replace("{owner}", () => owner)
                    .replace("{field}", field === "model" ? t.modelObject : "Thinking"));
            }
    return [...messages];
}
function switchLabel(t, c) {
    switch (c.scope) {
        case "personal":
            return c.id === null ? t.disablePersonal : t.activate;
        case "session":
            return c.id === null ? t.disableHere : t.activateHere;
        case "pause":
            return t.pausePresets;
        case "resume":
            return t.resumePresets;
        case "reset":
            return t.resetSession;
    }
}
function toggles(lib, id) {
    return ["personal", "session"].map((scope) => {
        const chosen = scope === "personal" ? lib.permanent : lib.temporary;
        return {
            scope,
            id: chosen?.kind === "named" && chosen.id === id ? null : id,
        };
    });
}
function controls(lib, v2) {
    const beforeCards = [];
    const afterCards = [];
    if (!v2)
        return { beforeCards, afterCards };
    if (lib.permanent?.kind === "forceAllModel" &&
        lib.activePreset?.scope !== "personal")
        afterCards.push({ scope: "personal", id: null });
    if (lib.pause)
        afterCards.push({ scope: "resume" });
    else
        beforeCards.push({ scope: "pause" });
    afterCards.push({ scope: "reset" });
    return { beforeCards, afterCards };
}
function cardLabel(t, command, opened) {
    switch (command.kind) {
        case "switch":
            return switchLabel(t, command.change);
        case "edit":
            return t.edit;
        case "more":
            return opened ? t.actions : t.more;
        case "rename":
        case "copy":
            return `  ${t[command.kind]}`;
        case "delete":
            return `  ${t.deletePreset}`;
    }
}
function cardActions(lib, id, v2, opened) {
    const list = [];
    if (v2)
        for (const change of toggles(lib, id))
            list.push({ kind: "switch", change, id });
    list.push({ kind: "edit", id }, { kind: "more", id });
    if (opened)
        list.push({ kind: "rename", id }, { kind: "copy", id }, { kind: "delete", id });
    return list;
}
function actions(library, v2, expanded) {
    const list = [{ kind: "create" }];
    const { beforeCards, afterCards } = controls(library, v2);
    for (const change of beforeCards)
        list.push({ kind: "switch", change });
    for (const { id } of library.presets)
        list.push(...cardActions(library, id, v2, id === expanded));
    for (const change of afterCards)
        list.push({ kind: "switch", change });
    return list;
}
function options(d, item, picker) {
    const row = rowFor(d.card, item.entry);
    const value = row.assignment[picker.field];
    const models = picker.field === "model";
    const catalog = models
        ? picker.preview.models.map((m) => m.id)
        : row.blocked && row.proposed.reason === errors.incompatible[0]
            ? row.supported
            : row.levels;
    const issueFor = (v) => {
        if (!models)
            return null;
        if (v !== undefined && v !== "pi")
            return (picker.preview.models.find((m) => m.id === v)?.issue ??
                (v === value ? picker.preview.modelPicker?.currentIssue : null));
        const method = v === "pi" ? picker.preview.modelPicker?.pi : picker.inherited.contents;
        return method?.restriction ? method : null;
    };
    const unavailable = (value !== undefined && value !== "pi" && !catalog.includes(value)) ||
        !!issueFor(value);
    const values = picker.query
        ? catalog.filter(matches(picker.query))
        : [...(unavailable ? [value] : []), "pi", undefined, ...catalog];
    return values.map((v, i) => ({
        value: v,
        checked: v === value,
        unavailable: unavailable && !picker.query && i === 0,
        issue: issueFor(v),
    }));
}
export function presetMenu(session, request, translate, warning, back, mode) {
    const v2 = request.protocolVersion === 2;
    let single;
    function selection(d) {
        return {
            scope: d.scope,
            force: {
                kind: "forceAllModel",
                model: d.model,
                ...(d.thinking ? { thinking: d.thinking } : {}),
            },
        };
    }
    function values(d, field) {
        if (field === "scope")
            return ["personal", "session"];
        if (field === "thinking")
            return ["", ...d.levels];
        return d.models.map((m) => m.id).filter(matches(d.pick?.query ?? ""));
    }
    function pickSingle(d, field) {
        page = undefined;
        d.pick = {
            field,
            cursor: Math.max(0, values(d, field).indexOf(d[field])),
            query: "",
        };
    }
    function canReviewSingle(d) {
        return !!d.model && !d.stale && !d.incompatible;
    }
    async function refreshThinking(d, lib) {
        const { levels, inherited, rejected } = await d.thinkingFor(d.model);
        d.levels = levels;
        d.inherited = inherited;
        delete d.incompatible;
        const level = d.thinking || rejected;
        if (!level || !levels.length || levels.includes(level))
            return;
        d.incompatible = { level, roles: [] };
        if (d.stale)
            return;
        // Only the forecast knows which agents actually use this pair.
        const plan = await reviewPreset(lib, selection(d));
        if (!plan)
            return;
        // Unchanged rows can carry errors even when the plan allows saving.
        if (!d.thinking &&
            plan.canSave &&
            plan.rows.length &&
            plan.rows.every(({ proposed }) => !proposed.reason)) {
            delete d.incompatible;
            return;
        }
        d.incompatible.roles = plan.rows
            .filter(({ proposed }) => proposed.reason === errors.incompatible[0] &&
            proposed.model.value === d.model &&
            proposed.thinking.value === level)
            .map(({ role }) => role);
    }
    function editSingle(d, lib, key, visible) {
        if (discard !== undefined) {
            discard = move(key, discard, 2);
            if (key === esc || (key === enter && !discard)) {
                discard = undefined;
                delete d.nextScope;
            }
            else if (key === enter && visible) {
                if (!d.nextScope)
                    return back();
                d.scope = d.nextScope;
                delete d.nextScope;
                discard = undefined;
                d.model = d.thinking = "";
                d.dirty = false;
                d.cursor = 0;
                return refreshThinking(d, lib);
            }
            return;
        }
        const p = d.pick;
        if (p) {
            if (key === esc && !p.query) {
                delete d.pick;
                return;
            }
            if (p.field === "model" && key !== enter) {
                const q = key === esc ? "" : search(p.query, key);
                if (q !== p.query) {
                    p.query = q;
                    p.cursor = q ? 0 : Math.max(0, values(d, p.field).indexOf(d.model));
                }
            }
            const list = values(d, p.field);
            p.cursor = move(key, p.cursor, list.length);
            const value = list[p.cursor];
            if (key === enter && value !== undefined) {
                if (p.field === "model") {
                    if (d.models.find((m) => m.id === value)?.issue)
                        return;
                    d.dirty ||= d.model !== value;
                    d.model = value;
                    delete d.pick;
                    return refreshThinking(d, lib);
                }
                if (p.field === "scope") {
                    const target = value === "session" ? "session" : "personal";
                    if (d.stale && target !== d.scope)
                        return;
                    if (target !== d.scope && d.dirty) {
                        d.nextScope = target;
                        discard = 0;
                    }
                    else {
                        d.scope = target;
                        d.cursor = 0;
                    }
                }
                else if (value !== d[p.field]) {
                    d[p.field] = value;
                    delete d.incompatible;
                    d.dirty = true;
                }
                delete d.pick;
                if (p.field === "thinking" && !value)
                    return refreshThinking(d, lib);
            }
            return;
        }
        if (key === esc) {
            if (!d.dirty)
                return back();
            discard = 0;
            return;
        }
        d.cursor = move(key, d.cursor, 4);
        if (key !== enter)
            return;
        const field = ["scope", "model", "thinking"][d.cursor];
        if (field)
            pickSingle(d, field);
        else if (canReviewSingle(d))
            return switchPreset(lib, selection(d));
    }
    let activation;
    async function reviewPreset(lib, change) {
        const result = await lib.plan(change);
        if (result.kind === "denied") {
            if (single) {
                if (result.reason === errors.selectionConflict[0]) {
                    activation = undefined;
                    single.stale = true;
                    notice = [];
                }
                else
                    notice = readError(result);
                return;
            }
            failure = result;
            return;
        }
        if (single)
            single.models = single.models.map(({ id }) => ({
                id,
                issue: result.modelIssue(id),
            }));
        notice = [];
        return result;
    }
    async function switchPreset(lib, change) {
        const plan = await reviewPreset(lib, change);
        if (plan)
            activation = plan;
    }
    function outcome(t, plan, lib) {
        const { change, proposedPreset } = plan;
        const name = "id" in change
            ? lib.presets.find((p) => p.id === change.id)?.name
            : undefined;
        const title = "force" in change
            ? t.activate +
                " · " +
                presetLabel(t, { ...change.force, scope: change.scope })
            : mode && mode !== "single"
                ? t.turnOffAll
                : switchLabel(t, change) +
                    (name
                        ? " · " + safe(name)
                        : change.scope === "personal" &&
                            change.id === null &&
                            lib.permanent?.kind === "forceAllModel"
                            ? " · " +
                                presetLabel(t, { ...lib.permanent, scope: "personal" })
                            : "");
        const effective = proposedPreset
            ? presetLabel(t, proposedPreset) +
                " · " +
                (proposedPreset.scope === "session" ? t.temporary : t.mine)
            : t.ordinaryResult;
        const hidden = change.scope === "personal" && change.id !== null;
        const advice = [
            ...(hidden && proposedPreset?.scope === "session"
                ? [t.temporary + " → " + t.disableHere]
                : []),
            ...(hidden && lib.pause
                ? [t.pausePresets + " → " + t.resumePresets]
                : []),
            ...(change.scope === "reset" ? [t.resetEffect] : []),
        ];
        return { title, effective, advice };
    }
    async function apply(plan) {
        const previous = library;
        const result = await plan.save();
        const failureMessage = (t) => typeof result === "string"
            ? [
                result === "conflict"
                    ? t.collision
                    : result === "unstablePersonal"
                        ? t.unstable
                        : t[result],
            ]
            : readError(result);
        if (result === "changed" && previous && single) {
            // Recheck the same draft against the original target revision, never merge an external edit.
            await switchPreset(previous, plan.change);
            if (activation && activation !== plan)
                notice = [translate().review];
            return;
        }
        if (mode && result !== "saved") {
            notice = failureMessage(translate());
            return;
        }
        activation = undefined;
        if (!mode)
            await load();
        if (result === "saved" && previous) {
            const { change } = plan;
            if (library && "id" in change && change.id != null)
                cursor = Math.max(0, actions(library, v2).findIndex((a) => a.kind === "switch" &&
                    a.id === change.id &&
                    a.change.scope === change.scope));
            receipt = (t) => {
                const { title, effective, advice } = outcome(t, plan, previous);
                return [
                    t.saved +
                        " · " +
                        title +
                        " · " +
                        (plan.change.scope === "personal" ? t.mine : t.temporary),
                    effective,
                    ...advice,
                ];
            };
            if (mode)
                return back(receipt(translate()));
            return;
        }
        receipt = failureMessage;
    }
    let deletion, deleteCursor = 0;
    async function confirmDeletion(plan) {
        const result = await plan.confirm();
        deleteCursor = 0;
        if (typeof result !== "string" && result.kind === "deletion") {
            deletion = result;
            return;
        }
        deletion = undefined;
        await load();
        if (result === "saved") {
            receipt = (t) => [
                t.deleted + ": " + targetName(plan.name) + " · " + t.mine,
                t.savedLaunch + ": " + deletionOutcome(t, plan),
            ];
            return;
        }
        receipt = (t) => typeof result !== "string"
            ? readError(result)
            : [
                result === "conflict"
                    ? t.collision
                    : result === "unstablePersonal"
                        ? t.unstable
                        : t[result],
            ];
    }
    let library, failure;
    let cursor = 0, expanded, start, base;
    let draft, item, picker;
    let name;
    let discard, notice = [], receipt;
    let page, origin = 0, max = 0, step = 1;
    const origins = new WeakMap();
    function scrollContext() {
        if (discard !== undefined ||
            activation ||
            deletion ||
            failure ||
            draft?.reviewing)
            return;
        if (draft)
            return picker ?? item ?? draft;
        if (single)
            return single.pick ?? single;
        if (start !== undefined)
            return base !== undefined ? library?.presets : undefined;
        return library;
    }
    function readError(issue) {
        if (issue.reason === errors.conflict[0])
            return [translate().collision];
        const code = [
            "invalidPersonal",
            "personalType",
            "personalVersion",
            "unreadablePersonal",
        ].find((k) => errors[k][0] === issue.reason);
        const path = code
            ? issue.fix?.slice(errors[code][1].length).trim()
            : undefined;
        return [...warning(issue, true), ...(path ? [path] : [])];
    }
    async function load() {
        const fresh = await session.library(request);
        start = base = expanded = undefined;
        if (fresh.kind === "denied") {
            failure = fresh;
            library = undefined;
            return;
        }
        failure = undefined;
        library = fresh;
        cursor = 0;
        if (mode === "single") {
            const options = await fresh.singleOptions();
            const { levels, inherited } = await options.thinkingFor("");
            single = {
                ...options,
                levels,
                inherited,
                scope: "personal",
                model: "",
                thinking: "",
                cursor: 1,
                dirty: false,
            };
        }
        else if (mode) {
            const current = fresh.activePreset;
            if (current?.kind !== "forceAllModel" ||
                mode.kind !== "forceAllModel" ||
                current.scope !== mode.scope ||
                current.model !== mode.model ||
                current.thinking !== mode.thinking)
                return back([translate().changed]);
            await switchPreset(fresh, { scope: mode.scope, id: null });
        }
    }
    async function open(lib, operation) {
        const card = await lib.open(operation);
        if (card.kind === "denied") {
            failure = card;
            start = base = undefined;
            return;
        }
        const source = "id" in operation
            ? lib.presets.find((p) => p.id === operation.id)?.name
            : "";
        draft = {
            card,
            cursor: card.operation === "edit" && card.groups.length ? 2 : 0,
            query: "",
            searching: false,
            previous: 0,
            folded: new Set(),
            filtered: new Set(),
            source: safe(source ?? ""),
            directCopy: card.operation === "copy" && base === undefined,
            reviewing: false,
        };
    }
    function dismiss(d) {
        discard = undefined;
        notice = [];
        if (item) {
            d.card = item.initial;
            item = undefined;
            return;
        }
        d.card.cancel();
        draft = undefined;
    }
    function leaving(d) {
        if (item ? itemChanged(d, item) : d.card.changed)
            discard = 0;
        else
            dismiss(d);
    }
    async function save(d) {
        const t = translate(), card = d.card;
        const result = await card.save({ previewOnly: !card.canSave });
        if (result === "saved") {
            receipt = (t) => [
                `${t.saved} · ${t.mine}`,
                `${safe(card.preset.name)} · ${active(card) ? `${t.active} ${card.proposedPreset?.scope === "session" ? t.temporary : t.mine}` : t.inactive}`,
                ...reported(t, card),
            ];
            draft = undefined;
            library = undefined;
            notice = [];
            await load();
            if (library)
                cursor = Math.max(0, actions(library, v2).findIndex((a) => a.kind === "edit" && a.id === card.id));
        }
        else if (typeof result === "string")
            notice = [
                result === "conflict"
                    ? t.collision
                    : result === "unstablePersonal"
                        ? t.unstable
                        : t[result],
            ];
        else if (result.kind === "denied")
            notice = readError(result);
        else {
            d.card = result;
            d.reviewing = result.canSave;
            notice = [t.review];
        }
    }
    function typeName(d, key) {
        if (!name)
            return;
        if (key === esc) {
            name = undefined;
            return;
        }
        if (key === enter) {
            const input = name;
            return d.card.edit({ name: input.value }).then((card) => {
                if (card.nameIssue) {
                    input.issue = card.nameIssue;
                    return;
                }
                d.card = card;
                name = undefined;
                notice = [];
            });
        }
        if (key === "\x15" ||
            key === "\x7f" ||
            key === "\b" ||
            !/[\p{Cc}]/u.test(key)) {
            name.value = search(name.replace && !/\p{Cc}/u.test(key) ? "" : name.value, key);
            name.replace = false;
            name.issue = null;
        }
    }
    async function pick(d, editing, field, previous) {
        const card = await d.card.edit({ ...subject(editing.entry), field });
        const next = {
            field,
            cursor: 0,
            query: previous?.query ?? "",
            inherited: rowFor(card, editing.entry),
            preview: card,
        };
        const focused = previous && options(d, editing, previous)[previous.cursor];
        next.cursor = options(d, editing, next).findIndex((o) => focused ? !o.unavailable && o.value === focused.value : o.checked);
        picker = next;
    }
    function choose(d, editing, p, key) {
        const list = options(d, editing, p);
        if (key === esc && !p.query) {
            picker = undefined;
            return;
        }
        if (key === enter && list.length) {
            const option = list[p.cursor];
            if (!option || option.unavailable || option.issue)
                return;
            if (option.checked) {
                picker = undefined;
                return;
            }
            return d.card
                .edit({
                ...subject(editing.entry),
                field: p.field,
                ...(option.value === undefined ? {} : { value: option.value }),
            })
                .then((card) => {
                if (p.field === "model" &&
                    rowFor(card, editing.entry).contents.restriction)
                    return pick(d, editing, p.field, p);
                d.card = card;
                picker = undefined;
                notice = [];
            });
        }
        if (p.field === "model") {
            const query = key === esc || key === enter
                ? ""
                : search(p.query, key === "/" && !p.query ? "" : key);
            if (query !== p.query) {
                p.query = query;
                p.cursor = query
                    ? 0
                    : options(d, editing, p).findIndex((o) => o.checked);
                return;
            }
        }
        p.cursor = move(key, p.cursor, Math.max(1, list.length));
    }
    function changeItem(d, editing, key) {
        if (picker)
            return choose(d, editing, picker, key);
        editing.cursor = move(key, editing.cursor, 4);
        if (key === esc || (key === enter && editing.cursor === 3)) {
            leaving(d);
            return;
        }
        if (key !== enter)
            return;
        const field = fields[editing.cursor];
        if (!field) {
            if (itemChanged(d, editing))
                item = undefined;
            return;
        }
        return pick(d, editing, field);
    }
    function filter(d, query) {
        if (!d.query)
            d.previous = d.cursor;
        d.query = query;
        d.filtered.clear();
        d.searching = false;
        d.cursor = query ? offset(d) + Number(entries(d).length > 0) : d.previous;
    }
    // V2 action order before the grid: optional name, Save changes, Cancel.
    const offset = (d) => (d.card.operation === "edit" ? 2 : 3);
    function changeDraft(d, key, visible) {
        if (discard !== undefined) {
            discard = move(key, discard, 2);
            if (key === esc || (key === enter && discard === 0))
                discard = undefined;
            else if (key === enter && visible)
                dismiss(d);
            return;
        }
        if (name)
            return typeName(d, key);
        if (item)
            return changeItem(d, item, key);
        const card = d.card, rename = card.operation === "rename";
        if (d.reviewing) {
            if (key === esc)
                d.reviewing = false;
            else if (key === enter && visible && card.canSave)
                return save(d);
            return;
        }
        if (key === esc) {
            if (d.query || d.searching)
                filter(d, "");
            else
                leaving(d);
            return;
        }
        const records = entries(d), first = offset(d);
        const count = first + (rename ? 0 : records.length || Number(!!d.query));
        if (direction(key) || key === home || key === end) {
            d.cursor = move(key, d.cursor, count);
            return;
        }
        const entry = records[d.cursor - first];
        if (entry &&
            (key === left || key === right || (key === enter && !entry.row))) {
            const folds = d.query ? d.filtered : d.folded;
            if (key === left || (key === enter && !entry.folded))
                folds.add(entry.group.name);
            else
                folds.delete(entry.group.name);
            d.cursor = first + records.findIndex((r) => r.group === entry.group);
            return;
        }
        if (key === enter) {
            if (d.cursor === first - 1) {
                leaving(d);
                return;
            }
            if (d.cursor === first - 2) {
                if (card.canRecheck)
                    return save(d);
                d.reviewing = card.canSave;
            }
            else if (d.cursor === 0)
                name = { value: card.preset.name, replace: true, issue: null };
            else if (entry)
                item = { entry, initial: card, cursor: 0 };
            else
                filter(d, "");
            return;
        }
        if (!rename) {
            if (key === "/" && !d.query) {
                d.searching = true;
                return;
            }
            const query = search(d.query, key);
            if (query !== d.query)
                filter(d, query);
        }
    }
    const expandedForecasts = new WeakSet();
    let foldable;
    function forecastContext() {
        if (discard !== undefined || name || item)
            return;
        return deletion ?? activation ?? (draft?.reviewing ? draft.card : draft);
    }
    function input(key, visible) {
        if (key === "\x1bOQ") {
            if (foldable && foldable === forecastContext()) {
                if (!expandedForecasts.delete(foldable))
                    expandedForecasts.add(foldable);
            }
            return;
        }
        if (key === pgDown || key === pgUp) {
            if (!name) {
                const next = Math.max(0, Math.min(max, (page ?? origin) + (key === pgDown ? step : -step)));
                page = next === origin ? undefined : next;
            }
            return;
        }
        const away = page !== undefined;
        page = undefined;
        if (away && key === enter)
            return;
        if (key === home) {
            const context = scrollContext();
            if (context)
                origins.delete(context);
        }
        if (deletion) {
            if (key === left || key === right)
                deleteCursor = key === left ? 0 : 1;
            else
                deleteCursor = move(key, deleteCursor, 2);
            if (key === esc || (key === enter && !deleteCursor))
                deletion = undefined;
            else if (key === enter && visible)
                return confirmDeletion(deletion);
            return;
        }
        if (activation) {
            if (key === esc) {
                notice = [];
                activation = undefined;
                if (single && library)
                    return refreshThinking(single, library);
                if (mode && !single)
                    return back();
            }
            else if (key === enter && visible && activation.canSave)
                return apply(activation);
            return;
        }
        if (draft)
            return changeDraft(draft, key, visible);
        const lib = library;
        if (failure || !lib) {
            if (key === enter)
                return load();
            if (key === esc)
                return back();
            return;
        }
        if (single)
            return editSingle(single, lib, key, visible);
        if (key === enter || key === esc)
            receipt = undefined;
        if (base !== undefined) {
            base = move(key, base, lib.presets.length + 1);
            const p = lib.presets[base];
            if (key === esc || (key === enter && !p))
                base = undefined;
            else if (key === enter && p)
                return open(lib, { kind: "copy", id: p.id });
            return;
        }
        if (start !== undefined) {
            start = move(key, start, 4);
            if (key === esc || (key === enter && start === 3))
                start = undefined;
            else if (key === enter) {
                if (start !== 1)
                    return open(lib, { kind: start === 0 ? "current" : "empty" });
                if (lib.presets.length)
                    base = 0;
            }
            return;
        }
        const list = actions(lib, v2, expanded);
        if (key === esc) {
            if (!expanded)
                return back();
            cursor = list.findIndex((a) => a.kind === "more" && a.id === expanded);
            expanded = undefined;
            return;
        }
        cursor = move(key, cursor, list.length);
        const selected = list[cursor];
        if (key !== enter || !selected)
            return;
        if (selected.kind === "switch")
            return switchPreset(lib, selected.change);
        if (selected.kind === "create") {
            start = 0;
            return;
        }
        if (selected.kind === "more") {
            expanded = expanded === selected.id ? undefined : selected.id;
            cursor = actions(lib, v2, expanded).findIndex((a) => a.kind === (expanded ? "rename" : "more") && a.id === selected.id);
            return;
        }
        if (selected.kind === "delete") {
            return lib.remove(selected.id).then(async (plan) => {
                if (plan.kind === "denied") {
                    await load();
                    receipt = () => readError(plan);
                    return;
                }
                deletion = plan;
                deleteCursor = 0;
            });
        }
        return open(lib, { kind: selected.kind, id: selected.id });
    }
    function render(w, h, wide, agents, total, languageNotice) {
        const t = translate();
        const head = [], body = [];
        const divider = line([part("─".repeat(w), "edge")]);
        let focus = 0, until = 0, locked = false, confirm = false;
        const text = (s, tone = "ink", bg = "bg", bold = false) => line([part(s.replace(/\p{Cc}/gu, "?"), tone, bold)], bg);
        const write = (s, tone = "ink", bg = "bg") => {
            if (measure(s) <= w) {
                body.push(text(s, tone, bg));
                return;
            }
            const indent = s.startsWith("  ") ? "  " : "";
            for (const row of wrapNotice(s.slice(indent.length), w - indent.length))
                body.push(text(indent + row, tone, bg));
        };
        const title = (label, badge = "") => head.push(line([
            part(pad(ellipsize(label, w - measure(badge) - 1), w - measure(badge)), "accent", true),
            part(badge, badge === t.draft ? "warn" : "accent", true),
        ]));
        const scope = () => {
            write(t.mine, "accent");
            write(t.audience, "sub");
        };
        function action(label, on, disabled = false) {
            if (on) {
                focus = body.length;
                locked = disabled;
            }
            for (const [i, s] of (measure(label) <= w - 2
                ? [label]
                : wrapNotice(label, w - 2)).entries())
                body.push(line([
                    part(on && !i ? "› " : "  ", "accent", on),
                    part(s, disabled ? "sub" : on ? "accent" : "ink", on),
                ], on ? "focus" : "bg"));
            if (on)
                until = body.length;
        }
        function query(value, placeholder, typing = false) {
            let s = pair(ellipsize(placeholder, w - 5), "/", w - 2);
            if (value || typing) {
                s = `${tail(value, w - 4)}▏`;
            }
            head.push(line([part("⌕ "), part(s, value || typing ? "accent" : "sub")], "field"));
        }
        const tagged = (label) => [
            part(label.endsWith(" ◆") ? label.slice(0, -2) : label, "ink"),
            ...(label.endsWith(" ◆") ? [part(" ◆", "warn")] : []),
        ];
        const arrows = deletion ? "↑↓ ←→" : "↑↓";
        const hint = (label = t.select, clear = false) => {
            const command = `Enter ${label}`;
            const back = clear ? `Esc ${t.clear}` : t.back;
            const move = activation || draft?.reviewing
                ? ""
                : wide
                    ? `${arrows} ${t.move}  `
                    : `${arrows} `;
            const full = `${move}${command}  ${back}`;
            if (measure(full) <= w)
                return full;
            return measure(`${command}  ${back}`) <= w
                ? `${command}  ${back}`
                : `${command}  Esc`;
        };
        let keys = hint();
        function messages() {
            for (const message of [...(receipt?.(t) ?? []), languageNotice])
                if (message)
                    for (const row of wrapNotice(message, w))
                        (head.length < 5 ? head : body).push(text(row, "accent", "field"));
        }
        function libraryView(lib) {
            const sections = `Tab ${t.sections}`;
            title(t.presets, sections);
            head.push(wide
                ? line([
                    part(`${agents}    `, "sub"),
                    part(`[ ${t.presets} ]`, "accent", true),
                    ...(v2 ? [part(`    ${t.allModel}`, "sub")] : []),
                ])
                : v2
                    ? text(`${agents} · ${t.allModel}`)
                    : text(agents, "sub"));
            const headingRows = head.length;
            messages();
            if (v2) {
                write(t.activationHint);
                if (masked)
                    write(t.scopeEffect, "sub");
            }
            const create = cursor === 0;
            const label = `＋ ${t.createPreset}`;
            if (measure(label + t.createSummary) + 6 <= w) {
                focus = body.length;
                body.push(line([
                    part(create ? "› " : "  ", "accent", create),
                    part(pad(label, w - measure(t.createSummary) - 4), "accent", true),
                    part(t.createSummary, "sub"),
                ], create ? "focus" : "bg"));
                until = body.length;
            }
            else {
                action(label, create);
                for (const s of wrapNotice(t.createSummary, w - 2))
                    write(`  ${s}`, "sub");
            }
            if (create)
                keys = hint(t.create);
            const { beforeCards, afterCards } = controls(lib, v2);
            let index = 1;
            for (const c of beforeCards)
                action(switchLabel(t, c), index++ === cursor);
            if (!lib.presets.length)
                write(t.noPresets, "sub");
            for (const { id, name } of lib.presets) {
                const opened = id === expanded;
                const commands = cardActions(lib, id, v2, opened);
                const selected = cursor >= index && cursor < index + commands.length;
                const nameLabel = targetName(name);
                const top = body.length;
                const label = ellipsize(nameLabel, w - 5);
                body.push(line([
                    part("╭─ ", "edge"),
                    part(label, "accent", true),
                    part(" " + "─".repeat(w - 5 - measure(label)) + "╮", "edge"),
                ]));
                function cardLine(s, tone, on = false) {
                    body.push(line([
                        part("│", "edge"),
                        part(pad(s, w - 2), tone, on),
                        part("│", "edge"),
                    ], on ? "focus" : "bg"));
                }
                if (nameLabel !== label)
                    for (const s of wrap(nameLabel, w - 4))
                        cardLine("  " + s, "accent");
                const state = lib.activePreset?.kind === "named" && lib.activePreset.id === id
                    ? `${t.active} ${lib.activePreset.scope === "session" ? t.temporary : t.mine}`
                    : v2 && lib.permanent?.kind === "named" && lib.permanent.id === id
                        ? t.permanent + " " + t.mine
                        : t.inactive;
                for (const s of wrapNotice(opened && h < 19
                    ? state
                    : `${t.personalPreset} · ${t.agentCount} ${total} · ${state} · ${t.presetAudience}`, w - 4))
                    cardLine("  " + s, "sub");
                for (const command of commands) {
                    const on = index++ === cursor;
                    if (on)
                        focus = body.length;
                    cardLine((on ? "› " : "  ") + cardLabel(t, command, opened), on ? "accent" : "ink", on);
                }
                body.push(text("╰" + "─".repeat(w - 2) + "╯", "edge"));
                if (selected) {
                    const room = h - head.length - 2;
                    if (body.length - top <= room) {
                        focus = top;
                        until = body.length;
                    }
                    else {
                        const pinned = wrap(nameLabel, w);
                        let remaining = room - pinned.length;
                        if (v2 && opened && remaining < commands.length - 1) {
                            // Even a shared title needs the notice to scroll with the library.
                            const notices = head.splice(headingRows);
                            body.unshift(...notices);
                            focus += notices.length;
                            remaining += notices.length;
                        }
                        if (v2 && opened && remaining === commands.length - 1) {
                            // Share the title row rather than scroll the first or last command away.
                            const gap = w - measure(t.presets + sections);
                            const heading = line([
                                part(t.presets, "accent", true),
                                part(pad(ellipsize(`  ${agents}`, gap - 1), gap), "sub"),
                                part(sections, "accent", true),
                            ]);
                            head.splice(0, headingRows, heading);
                        }
                        // Expanded cards already reserve Edit, More and its three commands.
                        const pinName = opened
                            ? remaining >= 5
                            : v2 && remaining >= commands.length;
                        if (pinName) {
                            for (const row of pinned)
                                head.push(text(row, "accent"));
                        }
                        else
                            head.push(text(label, "accent"));
                        if (pinName || (v2 && !opened)) {
                            until = body.length - 1;
                            const count = Math.min(commands.length, h - head.length - 2);
                            focus = Math.min(focus, until - count);
                        }
                        else
                            until = focus + 1;
                    }
                }
            }
            for (const c of afterCards)
                action(switchLabel(t, c) +
                    (c.scope === "personal" && lib.permanent?.kind === "forceAllModel"
                        ? " · " + t.allModel
                        : ""), index++ === cursor);
        }
        function startView(lib, choice) {
            if (base !== undefined) {
                title(t.chooseBase);
                write(t.baseHint);
                lib.presets.forEach((p, i) => {
                    action(safe(p.name), base === i);
                    write(`  ${t.personalPreset}`, "sub");
                });
                action(t.return, base === lib.presets.length);
                return;
            }
            title(t.createPreset);
            write(t.start);
            const unavailable = !lib.presets.length;
            [t.fromCurrent, t.fromCopy, t.fromScratch, t.cancel].forEach((label, i) => {
                action(label, i === choice, i === 1 && unavailable);
            });
            const descriptions = [
                t.currentHint,
                unavailable ? t.noBase : t.copyHint,
                t.emptyHint,
            ].map((s) => wrapNotice(s, w));
            const rows = descriptions[choice] ?? [];
            const height = Math.max(...descriptions.map((lines) => lines.length));
            body.push(divider);
            for (let i = 0; i < height; i++)
                body.push(text(rows[i] ?? "", locked ? "warn" : "sub", "field"));
            until = body.length;
        }
        function grid(e, on) {
            const { group, row, role } = e;
            const groupRow = role === undefined;
            const n = group.roles.length;
            const count = draft?.query
                ? `${e.found} / ${n}`
                : `${n} ${agentUnit(t, n)}`;
            const label = groupRow
                ? `${e.folded ? "▸" : "▾"} ${group.name ?? t.ungrouped} · ${count}`
                : `  ${role}`;
            const bg = on ? "focus" : groupRow ? "group" : "bg";
            const prefix = on ? "› " : "  ";
            if (on) {
                focus = body.length;
                keys = hint(!row
                    ? e.folded
                        ? t.expand
                        : t.collapse
                    : groupRow
                        ? t.editGroup
                        : t.open, !!draft?.query);
                if (!wide && row && groupRow && keys.startsWith("↑↓ "))
                    keys = keys.slice(3);
                const arrows = wide ? `←→ ${t.group}` : "←→";
                if (measure(keys + arrows) < w)
                    keys = pair(keys, arrows, w);
            }
            const col = Math.floor((w - 2) * 0.36) + 2, m = Math.floor((w - 2) * 0.35);
            const own = !wide || measure(label) + 2 >= col || !row;
            if (own)
                for (const [i, s] of wrap(label, w - 2).entries())
                    body.push(text((i ? "  " : prefix) + s, on || groupRow ? "accent" : "ink", bg, on || groupRow));
            if (row) {
                const value = (field) => (row.contents[field].value ?? t.piDefault) +
                    (e.marks?.includes(field) ? " ◆" : "");
                const model = value("model"), level = value("thinking");
                const left = source(t, row.contents.model, group.name), right = source(t, row.contents.thinking, group.name);
                if (wide) {
                    const columns = (a, b, values) => {
                        const l = wrapNotice(a, m - 1), r = wrapNotice(b, w - col - m);
                        for (let i = 0; i < Math.max(l.length, r.length); i++) {
                            const first = values && !own && !i ? prefix + label : "", a = l[i] ?? "", b = r[i] ?? "";
                            const parts = values
                                ? [
                                    ...tagged(a),
                                    part(" ".repeat(m - measure(a))),
                                    ...tagged(b).map((p) => p.tone === "warn" ? p : part(p.text, "violet")),
                                ]
                                : [part(pad(a, m) + b, "sub")];
                            body.push(line([
                                part(pad(first, col), on || groupRow ? "accent" : "ink", on || groupRow),
                                ...parts,
                            ], bg));
                        }
                    };
                    columns(model, level, true);
                    columns(left, right, false);
                }
                else {
                    if (measure(model + level) + 3 <= w)
                        body.push(line([
                            part("  "),
                            ...tagged(model),
                            part(" ".repeat(w - 2 - measure(model + level))),
                            ...tagged(level).map((p) => p.tone === "warn" ? p : part(p.text, "violet")),
                        ], bg));
                    else {
                        write("  " + model, "ink", bg);
                        write("  " + level, "violet", bg);
                    }
                    write(`${pad(t.model, 10)}${left}`, "sub", bg);
                    write(`Thinking  ${right}`, "sub", bg);
                }
            }
            if (on)
                until = body.length;
        }
        function diagnostics(card) {
            const problems = [];
            if (card.assignmentIssue)
                problems.push(...readError(card.assignmentIssue));
            const blocked = card.groups.flatMap((group) => group.roles.filter((row) => row.blocked));
            for (const row of blocked) {
                const after = row.proposed;
                problems.push(`${row.role} · ${after.model.value ?? t.unknown} · ${after.thinking.value ?? t.unknown}`);
                if (after.reason === errors.incompatible[0])
                    problems.push(t.incompatible, `${t.supported}: ${row.supported.join(", ")}`, `${t.model} / Thinking`);
                else
                    problems.push(...warning(after, true));
            }
            const [first, second] = blocked;
            const reason = first && second ? warning(first.proposed, false)[0] : undefined;
            return { problems, reason };
        }
        foldable = undefined;
        let disclosure = "", shortDisclosure = "", boundary = -1;
        function forecastRows(plan, show) {
            const rows = plan.kind === "preset"
                ? plan.groups.flatMap(({ name, roles }) => roles.map((row) => ({ ...row, group: name })))
                : plan.rows;
            const same = [];
            for (const row of rows) {
                if (unchanged(plan, row))
                    same.push(row);
                else
                    show(row);
            }
            if (!same.length)
                return;
            foldable = forecastContext();
            const open = foldable && expandedForecasts.has(foldable);
            boundary = body.length;
            const toggle = `${foldable ? "F2 " : ""}${open ? "▾" : "▸"}`;
            disclosure = `${toggle} ${t.unchanged} · ${same.length}`;
            shortDisclosure = `${toggle} ${same.length}`;
            write(disclosure, "accent", "group");
            if (open)
                same.forEach(show);
        }
        function forecast(card) {
            body.push(divider);
            write(t.savedLaunch, "accent");
            if (!v2 && card.activePreset)
                write(t.presetProtocol, "warn");
            forecastRows(card, (row) => {
                write(row.role, "accent", "group");
                for (const field of fields) {
                    const label = field === "model" ? t.model : "Thinking";
                    const before = row.current[field], after = row.proposed[field];
                    const fieldText = (value, preset) => [
                        value.value,
                        card.fileNotice && value.source === "unset"
                            ? t.unknown
                            : source(t, value, row.group, preset),
                    ]
                        .filter(Boolean)
                        .join(" · ");
                    const a = fieldText(before, card.activePreset), b = fieldText(after, card.proposedPreset);
                    const tone = field === "model" ? "ink" : "violet";
                    const cell = Math.floor((w - 14) / 2);
                    if (wide && measure(a) < cell && measure(b) <= cell) {
                        write(pad("", 14) + pad(t.current, cell) + t.forecast, "sub");
                        write(pad(label, 14) + pad(a, cell) + b, tone);
                    }
                    else {
                        write(`${label} · ${t.current} → ${t.forecast}`, "sub");
                        write(`${a} → ${b}`, tone);
                    }
                }
                for (const msg of warning(row.proposed, true))
                    write(msg, "warn");
            });
        }
        function summary(d) {
            const { card } = d, rename = card.operation === "rename";
            const { changed, total, model, thinking } = card.impact;
            const chosen = card.proposedPreset;
            const result = [
                ...(rename
                    ? [`${d.source} → ${safe(card.preset.name)}`, t.renameSummary]
                    : [safe(card.preset.name) || t.noName]),
                ...(!active(card) && !rename ? [t.inactiveSummary] : []),
            ];
            if (chosen)
                result.push(`${t.active} ${presetLabel(t, chosen)} · ${chosen.scope === "session" ? t.temporary : t.mine}`);
            if (!rename && (d.query || d.folded.size))
                result.push(t.filteredPreset);
            result.push(`${t.savedLaunch} · ${changed ? `${t.willChange} ${changed} ${t.of} ${total}` : t.unchanged}`);
            if (active(card) && !rename) {
                result.push(`${t.model}: ${model} · Thinking: ${thinking}`);
                for (const g of card.groups)
                    for (const r of g.roles) {
                        const exceptions = fields.filter((k) => r.masked.includes(k) ||
                            (r.proposed[k].preset === "named" &&
                                r.proposed[k].source.startsWith("role") &&
                                g.header?.changes.includes(k) &&
                                !r.changes.includes(k)));
                        if (exceptions.length)
                            result.push(`${r.role}: ${exceptions.map((k) => `${k === "model" ? t.model : "Thinking"} · ${source(t, r.proposed[k], g.name, card.proposedPreset)}`).join(" · ")}`);
                    }
            }
            for (const msg of notice)
                write(msg, "warn");
            write(`${t.mine} · ${t.allSessions}`, "accent");
            write(t.audience, "sub");
            for (const s of result)
                write(s);
            keys = hint(t.save);
            action(t.save, true);
            confirm = card.canSave;
            focus = 0;
            until = body.length;
        }
        function draftView(d) {
            const { card } = d, op = card.operation, rename = op === "rename", editing = op === "edit", creating = !rename && !editing;
            const id = safe(card.preset.name), first = offset(d);
            title(rename
                ? t.rename
                : editing
                    ? `${t.editPreset} · ${id}`
                    : d.directCopy
                        ? t.copy
                        : t.createPreset, card.changed || creating ? t.draft : "");
            if (d.reviewing)
                summary(d);
            else {
                if (!rename)
                    query(d.query, t.searchPreset, d.searching);
                if (d.directCopy)
                    write(`${t.personalPreset} · ${d.source}`);
                scope();
                if (rename) {
                    write(`${t.personalPreset} · ${d.source}`);
                    write(t.renameHint, "sub");
                }
                if (d.directCopy)
                    write(t.independentCopy, "sub");
                if (!editing) {
                    if (d.cursor === 0)
                        focus = body.length;
                    write(rename || d.directCopy ? t.newName : t.presetName);
                    const full = name ? safe(name.value) : id;
                    const field = tail(full, w - 3);
                    body.push(line([
                        part(d.cursor === 0 ? "› " : "  ", "accent"),
                        part(field || (!name ? t.exampleName : ""), field ? "ink" : "sub"),
                        part(name ? "▏" : "", "accent"),
                    ], "field"));
                    if (name?.issue)
                        write(t[name.issue], "warn");
                    if (d.cursor === 0)
                        until = body.length;
                }
                if (name)
                    keys = `Enter ${t.done}  Esc ${t.cancel}`;
                if (!rename) {
                    const note = editing
                        ? active(card)
                            ? `${t.active} ${card.proposedPreset?.scope === "session" ? t.temporary : t.mine}. ${t.activeHint}`
                            : t.inactiveHint
                        : `${op === "copy" ? `${t.independent} ${d.source}.` : op === "current" ? t.snapshot : t.scratch} ${t.notActivated}`;
                    if (!d.directCopy)
                        write(note, "sub");
                    write(t.contents, "sub");
                }
                const onSave = d.cursor === first - 2;
                action(card.canRecheck ? t.recheck : t.save, onSave, !card.canSave && !card.canRecheck);
                if (card.nameIssue && !name)
                    write(`  ${t[card.nameIssue]}`, "warn");
                else if (!card.changed && !card.nameIssue)
                    write(`  ${t.noChanges}`, "sub");
                for (const message of notice)
                    write(message, "warn");
                // Keep the full member list pageable without separating Save and Cancel.
                const { problems, reason } = diagnostics(card);
                if (reason)
                    write(reason, "warn");
                else
                    for (const message of problems)
                        write(message, "warn");
                if (onSave) {
                    until = body.length;
                    if (card.canRecheck)
                        keys = hint(t.recheck);
                }
                action(card.changed || creating ? t.cancel : t.return, d.cursor === first - 1);
                if (card.changed || creating)
                    write(t.unsaved, "sub");
                if (reason)
                    for (const message of problems)
                        write(message, "warn");
            }
            if (rename)
                return;
            if (!d.reviewing) {
                body.push(divider);
                write(t.onlyPreset, "accent");
                write(t.difference, "warn");
            }
            if (wide)
                write(pad("  " + t.heading, 2 + Math.floor((w - 2) * 0.36)) +
                    pad(t.model, Math.floor((w - 2) * 0.35)) +
                    "Thinking", "sub");
            const rows = entries(d);
            if (!rows.length) {
                if (d.query) {
                    write(t.noResults);
                    action(t.clearSearch, d.cursor === first);
                }
                else {
                    write(t.empty);
                    write(t.hint, "sub");
                }
            }
            rows.forEach((e, i) => {
                grid(e, d.cursor === first + i);
            });
            if (d.reviewing)
                write(t.difference, "warn");
            forecast(card);
        }
        function pickerView(d, editing, p) {
            const { entry } = editing, row = rowFor(d.card, entry), model = p.field === "model";
            const name = entry.role ?? entry.group.name;
            title(`${name} · ${model ? t.chooseModelTitle : "Thinking"}`);
            if (model)
                query(p.query, t.searchModel);
            head.push(text(t.mine, "accent"));
            for (const row of wrapNotice(t.audience, w))
                head.push(text(row, "sub"));
            if (!model) {
                const levels = `${t.levels} ${(row.blocked && row.proposed.reason === errors.incompatible[0] ? row.proposed : row.contents).model.value ?? t.unknown}`;
                head.push(text(ellipsize(levels, w), "sub"));
                if (measure(levels) > w)
                    write(levels, "sub");
            }
            const list = options(d, editing, p);
            if (!list.length) {
                write(t.noMatch);
                action(t.clearSearch, true);
                return;
            }
            for (const [i, option] of list.entries()) {
                const { value: v, issue, checked, unavailable } = option, on = i === p.cursor;
                const inherited = p.inherited.contents[p.field];
                const inherit = inherited.source.startsWith("group")
                    ? model
                        ? t.groupModel
                        : t.groupThinking
                    : model
                        ? t.removeModel
                        : t.removeThinking;
                const label = unavailable
                    ? t.choiceUnavailable
                    : v === "pi"
                        ? model
                            ? t.piModel
                            : t.piThinking
                        : (v ?? inherit);
                action((checked && !unavailable && !issue ? "✓ " : "") + label, on, unavailable || !!issue);
                if (unavailable && v && v !== "pi")
                    write(`  ${v}`, "warn");
                if (issue?.restriction)
                    write("  " + restrictionLabel(t, issue.restriction), "warn");
                else if (issue)
                    for (const message of warning(issue, true))
                        write(message, "warn");
                if (v === undefined)
                    write(`  ${[inherited.value, source(t, inherited, entry.group.name)].filter(Boolean).join(" · ")}`, "sub");
                if (!issue && (v === "pi" || v === "off"))
                    write(`  ${v === "pi" ? t.piHint : t.offHint}`, "sub");
                if (on)
                    until = body.length;
            }
            keys = hint(t.select, !!p.query);
        }
        function itemView(d, editing) {
            if (picker)
                return pickerView(d, editing, picker);
            const { entry, cursor } = editing;
            const row = rowFor(d.card, entry);
            const changed = itemChanged(d, editing);
            title(entry.role ?? `${t.group} · ${entry.group.name}`, changed ? t.draft : "");
            scope();
            write(t.itemHint.replace("{name}", () => safe(d.card.preset.name) || t.createPreset), "sub");
            for (const [i, key] of fields.entries()) {
                const f = row.contents[key], label = i ? "Thinking" : t.model;
                const value = f.value ?? t.piDefault;
                const inline = measure(value + label) + 3 <= w;
                action(inline ? pair(label, value, w - 2) : label, cursor === i);
                if (!inline)
                    write(`  ${value}`, i ? "violet" : "ink");
                write(`  ${source(t, f, entry.group.name)}`, "sub");
                if (cursor === i) {
                    until = body.length;
                    keys = hint(t.edit);
                }
            }
            action(t.applyDraft, cursor === 2, !changed);
            action(t.cancel, cursor === 3);
            for (const msg of diagnostics(d.card).problems)
                write(msg, "warn");
        }
        function roleDetails(plan) {
            const { activePreset, proposedPreset } = plan;
            forecastRows(plan, (row) => {
                write(row.role, "accent", "group");
                for (const key of fields) {
                    const show = (f, preset) => (f.value ?? t.unknown) + " · " + source(t, f, row.group, preset);
                    const before = show(row.current[key], activePreset), after = show(row.proposed[key], proposedPreset);
                    write((key === "model" ? t.model : "Thinking") +
                        ": " +
                        (before === after ? "= " + after : before + " → " + after), key === "model" ? "ink" : "violet");
                }
                for (const msg of warning(row.proposed, true))
                    write(msg, "warn");
            });
        }
        const scopeName = (v) => (v === "personal" ? t.mine : t.temporary);
        const masked = library?.pause || library?.activePreset?.scope === "session";
        if (deletion) {
            const { name, permanent, temporary, final, impact, exceptions } = deletion;
            const extra = final && (permanent || temporary);
            if (extra) {
                for (const row of wrapNotice(t.deleteConfirm.replace("{name}", () => targetName(name)) +
                    " · " +
                    t.personalPreset, w))
                    head.push(text(row, "accent"));
            }
            else {
                title(t.deleteQuestion);
                write(t.personalPreset + " · " + targetName(name), "accent");
            }
            write(t.irreversible, "warn");
            write(t.deleteWarning, "warn");
            if (extra && permanent)
                write(t.deletePermanent);
            if (extra && temporary)
                write(t.deleteHere);
            const compact = w < 64 || h < 19;
            const counts = impact.changed + "/" + impact.total;
            const result = deletionOutcome(t, deletion);
            write(compact
                ? "→ " + result + " · " + counts
                : t.savedLaunch + ": " + result, deletion.protocolBlocked ? "warn" : "ink");
            if (!compact)
                write(t.affected + ": " + counts);
            if (exceptions.model || exceptions.thinking)
                write(t.temporary +
                    " · " +
                    t.model +
                    " " +
                    exceptions.model +
                    " · Thinking " +
                    exceptions.thinking, "warn");
            const command = final ? t.deletePreset : t.continueDelete;
            write((deleteCursor ? "  " : "› ") +
                t.cancel +
                (deleteCursor ? "   › " : "     ") +
                command, "accent", "focus");
            until = body.length;
            confirm = true;
            if (!deletion.protocolBlocked)
                roleDetails(deletion);
        }
        else if (activation && library) {
            const { change, rows, impact, proposedPreset, canSave } = activation;
            const compact = !!mode && (w < 64 || h < 19);
            title(mode ? t.allModel : t.presets, compact ? "" : t.forecast);
            const summary = outcome(t, activation, library);
            if (mode)
                for (const msg of notice)
                    write(msg, "warn");
            if (compact) {
                write(("force" in change ? t.activate : t.turnOff) +
                    " · " +
                    (change.scope === "personal" ? t.mine : t.temporary), "accent");
                const pair = "force" in change ? change.force : activation.activePreset;
                if (pair?.kind === "forceAllModel")
                    write(pair.model + " · " + (pair.thinking ?? t.piDefault));
            }
            else
                write(summary.title, "accent");
            if ("force" in change) {
                const old = change.scope === "session" ? library.temporary : library.permanent;
                if (old)
                    write(t.replaces +
                        ": " +
                        (old.kind === "named"
                            ? safe(library.presets.find((p) => p.id === old.id)?.name ??
                                old.id)
                            : presetLabel(t, { ...old, scope: change.scope })));
            }
            else if (mode && activation.activePreset && !compact)
                write(presetLabel(t, activation.activePreset));
            if (!compact)
                write(change.scope === "personal"
                    ? t.mine + " · " + t.scopeEffect
                    : t.temporary, "sub");
            if (!compact ||
                !("force" in change) ||
                change.scope !== proposedPreset?.scope)
                write(t.savedLaunch + ": " + summary.effective);
            for (const line of summary.advice)
                write(line, "warn");
            if (compact) {
                write(t.affected + ": " + impact.changed + "/" + impact.total);
                write(t.model + " " + impact.model + " · Thinking " + impact.thinking);
            }
            else
                write(t.affected +
                    ": " +
                    impact.changed +
                    "/" +
                    impact.total +
                    " · " +
                    t.model +
                    " " +
                    impact.model +
                    " · Thinking " +
                    impact.thinking);
            const { exceptions } = activation;
            if (mode || exceptions.model || exceptions.thinking)
                write((mode ? t.exceptions : t.temporary) +
                    (compact ? ": " : " · ") +
                    t.model +
                    " " +
                    exceptions.model +
                    " · Thinking " +
                    exceptions.thinking, "warn");
            if (activation.issue)
                for (const msg of warning(activation.issue, true))
                    write(msg, "warn");
            const blocked = rows.find((r) => r.changes.length && r.proposed.reason);
            if (blocked && !activation.issue?.restriction) {
                write(blocked.role +
                    " · " +
                    (blocked.proposed.model.value ?? t.unknown) +
                    " · " +
                    (blocked.proposed.thinking.value ?? t.unknown), "warn");
                for (const msg of warning(blocked.proposed, true))
                    write(msg, "warn");
            }
            action(t.applyPreset, true, !canSave);
            focus = 0;
            confirm = canSave;
            keys = canSave ? hint(t.applyPreset) : t.back;
            roleDetails(activation);
        }
        else if (discard !== undefined) {
            const target = single?.nextScope;
            title(target ? t.whereTitle : t.exitQuestion);
            write(target && single
                ? t.lost
                    .replace("{from}", scopeName(single.scope))
                    .replace("{to}", scopeName(target))
                : t.exitHint);
            action(t.stay, discard === 0);
            action(target ? t.discard : t.exit, discard === 1);
            confirm = true;
            focus = 0;
            until = body.length;
        }
        else if (draft) {
            if (item)
                itemView(draft, item);
            else
                draftView(draft);
        }
        else if (failure) {
            title(t.presets, `Tab ${t.sections}`);
            messages();
            for (const s of readError(failure))
                write(s, "warn");
            action(t.retryRead, true);
            keys = t.back;
            focus = 0;
        }
        else if (!library) {
            title(t.presets);
            write(t.loadingPresets);
        }
        else if (single) {
            const d = single, p = d.pick;
            const audience = wrapNotice(d.scope === "personal" ? t.audience : t.sessionAudience, w);
            if (d.scope === "personal" && masked)
                audience.push(...wrapNotice(t.scopeEffect, w));
            if (p) {
                title(p.field === "model"
                    ? t.chooseModelTitle
                    : p.field === "scope"
                        ? t.whereTitle
                        : "Thinking");
                if (p.field === "scope")
                    write(t.summaryScope);
                if (p.field === "model") {
                    query(p.query, t.searchModel);
                    keys = hint(t.select, !!p.query);
                }
                if (p.field !== "scope") {
                    head.push(text(scopeName(d.scope), "accent"));
                    for (const row of audience)
                        head.push(text(row, "sub"));
                }
                const list = values(d, p.field);
                if (!list.length)
                    write(t.noResults);
                list.forEach((value, i) => {
                    const label = p.field === "scope" ? scopeName(value) : value || t.piDefault;
                    const issue = p.field === "model"
                        ? d.models.find((m) => m.id === value)?.issue
                        : null;
                    const staleScope = p.field === "scope" && d.stale && value !== d.scope;
                    action((value === d[p.field] ? "✓ " : "") + label, i === p.cursor, !!issue || staleScope);
                    if (p.field === "scope")
                        write("  " + (value === "personal" ? t.personalHint : t.sessionHint), "sub");
                    if (staleScope)
                        write("  " + t.collision, "warn");
                    if (issue?.restriction)
                        write("  " + restrictionLabel(t, issue.restriction), "warn");
                    else if (issue)
                        for (const msg of warning(issue, true))
                            write(msg, "warn");
                    if (i === p.cursor)
                        until = body.length;
                });
            }
            else {
                if (!d.dirty)
                    title(t.allModel, t.settings);
                else {
                    const tab = wide ? `  ${t.settings}` : " · Tab";
                    const badge = [part(t.draft, "warn"), part(tab, "accent", true)];
                    const room = w - measure(t.draft + tab);
                    if (measure(t.allModel) < room)
                        head.push(line([part(pad(t.allModel, room), "accent", true), ...badge]));
                    else {
                        title(t.allModel);
                        head.push(line(badge));
                    }
                }
                messages();
                for (const msg of notice)
                    write(msg, "warn");
                function field(label, value, index) {
                    const on = d.cursor === index;
                    const tone = index === 2 ? "violet" : "accent";
                    if (on)
                        focus = body.length;
                    const inline = measure(label + value) + 3 <= w;
                    body.push(line([
                        part(on ? "› " : "  ", "accent", on),
                        part(inline ? pad(label, w - measure(value) - 2) : label, on ? "accent" : "ink", on),
                        ...(inline ? [part(value, tone, true)] : []),
                    ], on ? "focus" : "bg"));
                    if (!inline)
                        write(`  ${value}`, tone, on ? "focus" : "bg");
                    if (on)
                        until = body.length;
                }
                const scopeStart = body.length;
                field(t.to, scopeName(d.scope), 0);
                for (const row of audience)
                    body.push(text(row, "sub"));
                field(t.model, d.model || t.chooseModelTitle, 1);
                field("Thinking", d.thinking || d.inherited || t.piDefault, 2);
                if (!d.thinking && d.inherited) {
                    write(`  ${t.piDefault}`, "sub", d.cursor === 2 ? "focus" : "bg");
                    if (d.cursor === 2)
                        until = body.length;
                }
                let restore = t.allModelRestore;
                if (d.scope === "session") {
                    if (library.pause)
                        restore = t.allModelRestorePause;
                    else if (d.afterSession) {
                        const name = presetLabel(t, d.afterSession);
                        restore = t.allModelRestorePreset.replace("{name}", () => name);
                    }
                }
                else if (masked)
                    restore = "";
                write(restore ? `${t.allModelHint} ${restore}` : t.allModelHint);
                if (d.incompatible) {
                    write([...d.incompatible.roles, d.model, d.incompatible.level].join(" · "), "warn");
                    write(t.incompatible, "warn");
                    write(`${t.supported}: ${d.levels.join(", ")}`, "warn");
                    write(`${t.model} / Thinking`, "warn");
                    if (d.cursor === 1 || d.cursor === 2)
                        until = body.length;
                }
                if (d.stale)
                    write(t.collision, "warn");
                action(t.save, d.cursor === 3, !canReviewSingle(d));
                if (!d.dirty) {
                    write(`  ${t.noChanges}`, "warn");
                    if (d.cursor === 3)
                        until = body.length;
                }
                if (d.cursor === 1 || d.cursor === 2) {
                    // The scope and audience are part of the selected field's context.
                    if (until - scopeStart <= h - head.length - 2)
                        focus = scopeStart;
                    keys = hint(t.edit);
                }
            }
        }
        else if (start !== undefined)
            startView(library, start);
        else
            libraryView(library);
        const compactDeletion = deletion && until + head.length + 2 > h;
        const room = h - head.length - (compactDeletion ? 1 : 2);
        max = Math.max(0, body.length - room);
        step = room - 1;
        const context = scrollContext();
        const previous = context ? (origins.get(context) ?? 0) : 0;
        origin = Math.min(focus, max, Math.max(previous, until - room));
        if (context)
            origins.set(context, origin);
        if (foldable && page !== undefined && page > max)
            page = max === origin ? undefined : max;
        const offsetY = page ?? origin;
        if (confirm && until > room)
            return {
                view: [text(w >= 118 && h >= 44 ? t.limit : t.enlarge, "warn")],
                confirmed: false,
            };
        const range = `PgUp/PgDn ${offsetY + 1}–${Math.min(body.length, offsetY + room)}/${body.length}`;
        const offscreen = foldable && (boundary < offsetY || boundary >= offsetY + room);
        if (compactDeletion && max)
            keys = `${arrows} Enter Esc PgUp/PgDn`;
        if (!compactDeletion) {
            const space = w - measure(range) - 1;
            const hint = offscreen
                ? measure(disclosure) <= space
                    ? disclosure
                    : shortDisclosure
                : "";
            const rule = hint + "─".repeat(Math.max(0, space - measure(hint)));
            head.push(max ? text(pair(rule, range, w), "sub") : divider);
        }
        const visible = body.slice(offsetY, offsetY + room);
        // The complete summary must precede its command, even when details continue below.
        if (confirm && draft && discard === undefined && page === undefined) {
            const command = visible.splice(until - 1, 1)[0];
            const rule = head.pop();
            head.push(...visible.splice(0, until - 1), rule ?? divider);
            if (command)
                visible.push(command);
        }
        if (page !== undefined)
            keys = `Enter ${t.focus}  ${t.back}`;
        else if (locked && !activation) {
            const clear = picker?.query || single?.pick?.query;
            keys = `↑↓  ${clear ? `Esc ${t.clear}` : t.back}`;
        }
        if (compactDeletion && offscreen)
            keys +=
                measure(keys + shortDisclosure) + 2 <= w
                    ? `  ${shortDisclosure}`
                    : "  F2";
        return {
            view: [...head, ...visible, listKeys(keys)],
            confirmed: confirm && page === undefined,
        };
    }
    return {
        load,
        input,
        render,
        get singleScope() {
            return single &&
                !single.pick &&
                !activation &&
                !failure &&
                discard === undefined
                ? single.scope
                : undefined;
        },
        openScope() {
            if (single)
                pickSingle(single, "scope");
        },
        get listing() {
            return !mode && !deletion && !activation && !draft && start === undefined;
        },
        reset() {
            page = undefined;
        },
        failed() {
            if (draft)
                notice = [translate().writeFailed];
            else
                failure = { reason: errors.failed[0] };
        },
    };
}
