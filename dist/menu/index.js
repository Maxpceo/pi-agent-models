import { createLiveSession, errors, rulePath, } from "../application/index.js";
import en from "./en.js";
import { presetLabel, presetMenu } from "./presets.js";
import { backupReview, recoveryIssues, recoveryText } from "./recovery.js";
import ru from "./ru.js";
import { agentUnit, appendLines, direction, editorText, end, enter, esc, graphemes, home, left, line, listKeys, listText, matches, move, palette, part, pgDown, pgUp, restrictionLabel, right, search, } from "./terminal.js";
const { pad, ellipsize, wrapNotice } = editorText;
const f2 = "\x1bOQ";
// Normalize legacy, application-cursor, Kitty and modifyOtherKeys sequences
// once. Modified keys and release events must not trigger plain actions.
function decodeKey(data) {
    if (data === "\n" || data === "\x1bOM")
        return "\r";
    if (data === "\x1b" || !data.startsWith("\x1b"))
        return data;
    const sequence = data.slice(1);
    if (sequence === "[[B" || sequence === "[12~")
        return f2;
    const page = /^\[\[?([145678])(?:;(\d+)(?::[12])?)?~$/.exec(sequence);
    const arrow = /^(?:O|\[(?:1(?:;(\d+)(?::[12])?)?)?)([ABCDFHQ])$/.exec(sequence);
    const kitty = /^\[(\d+)(?::\d*){0,2}(?:;(\d+)(?::[12])?)?u$/.exec(sequence);
    const other = /^\[27;(\d+);(\d+)~$/.exec(sequence);
    if (!page && !arrow && !kitty && !other)
        return;
    const encoded = Number(page?.[2] ?? arrow?.[1] ?? kitty?.[2] ?? other?.[1] ?? 1);
    if (encoded < 1 || encoded > 256)
        return;
    // Kitty encodes modifiers plus one; Caps Lock and Num Lock are state.
    const modifiers = (encoded - 1) & ~(64 | 128);
    const n = Number(kitty?.[1] ?? other?.[2]);
    if (modifiers === 4 && n === 117)
        return "\x15";
    if (modifiers)
        return;
    if (n === 57365 || arrow?.[2] === "Q")
        return /:2[Qu]$/.test(sequence) ? undefined : f2;
    if (page)
        return page[1] === "5"
            ? pgUp
            : page[1] === "6"
                ? pgDown
                : page[1] === "1" || page[1] === "7"
                    ? home
                    : end;
    if ((n === 13 || n === 57414) && sequence.endsWith(":2u"))
        return;
    if (n >= 57421 && n <= 57424)
        return [pgUp, pgDown, home, end][n - 57421];
    if (arrow)
        return `\x1b[${arrow[2]}`;
    if (n === 57414)
        return "\r";
    if (n >= 57417 && n <= 57420)
        return `\x1b[${"DCAB"[n - 57417]}`;
    if (n <= 0x10ffff && !(n >= 0xd800 && n <= 0xf8ff))
        return String.fromCodePoint(n);
}
function filter(groups, query, collapsed) {
    const match = matches(query);
    return groups.flatMap((group) => {
        const found = group.roles.filter(({ role }) => match(role));
        const folded = collapsed.has(group.name);
        return (folded ? found.slice(0, 1) : found).map((item) => ({
            ...item,
            group,
            found: found.length,
            folded,
        }));
    });
}
const modes = ["auto", "en", "ru"];
const languageName = { en: "English", ru: "Русский" };
function translations(state, fallback) {
    const language = state?.mode === "auto"
        ? (fallback ?? state.auto)
        : (state?.mode ?? fallback);
    return language === "ru" ? ru : en;
}
const paused = (width, height) => width < 38 || height < 16;
function pauseFrame(width, height, prompt, color) {
    if (width <= 0 || height <= 0)
        return [];
    const message = ellipsize(prompt, width);
    return Array.from({ length: height }, (_, i) => {
        const row = pad(i === Math.floor(height / 2) ? message : "", width);
        return color
            ? `\x1b[48;2;${palette.bg}m\x1b[38;2;${palette.warn}m${row}\x1b[0m`
            : row;
    });
}
function continuationLines(section, parts, prefix = 0, mark = "") {
    let offset = -prefix;
    return parts.map((text, i) => {
        const start = Math.max(0, offset);
        offset += text.length;
        return {
            section,
            offset: start,
            text,
            mark: i === parts.length - 1 ? mark : "",
        };
    });
}
// Overlap the last visible record only when the next one still fits.
function listWindow(starts, room, focus, requested, details = []) {
    const count = starts.length - 1;
    const row = (i) => starts[i] ?? 0;
    function endingAt(end) {
        let first = end - 1;
        while (first > 0 && row(end) - row(first - 1) <= room)
            first--;
        return first;
    }
    const last = endingAt(count);
    const detailsStart = row(count) - details.length;
    const showsFocus = (first) => first <= focus && row(focus + 1) - row(first) <= room;
    let start = endingAt(focus + 1);
    if (requested && "section" in requested) {
        // Reflow can move the text to a different page, or back into the owner.
        const at = details.findLastIndex((d) => d.section === requested.section && d.offset <= requested.offset);
        if (at >= 0)
            start = Math.min(last, starts.findLastIndex((n) => n <= detailsStart + at));
    }
    else if (requested) {
        const first = Math.min(requested.record, last);
        if (!requested.keepFocus || showsFocus(first))
            start = first;
        else if (focus < first)
            start = focus;
    }
    const anchor = (index) => index === start
        ? undefined
        : (details[row(index) - detailsStart] ?? {
            record: index,
            keepFocus: showsFocus(index),
        });
    let end = start + 1;
    while (end < count && row(end + 1) - row(start) <= room)
        end++;
    const up = start === 0 ? 0 : Math.min(start - 1, endingAt(start + 1));
    const down = end === count
        ? start
        : Math.min(last, row(end + 1) - row(end - 1) <= room ? end - 1 : end);
    return {
        start,
        offset: row(start),
        end: row(end),
        up: anchor(up),
        down: anchor(down),
        hidden: focus < start || focus >= end,
    };
}
function paint(lines, width, height, color, messageTone, textStyle = editorText) {
    if (width <= 0 || height <= 0)
        return [];
    // Keep conservative editor wrapping, but pad the frame using Pi’s actual cell widths.
    const { ellipsize } = textStyle;
    const { pad } = listText;
    const { room, inset, box, framed, limit } = geometry(width, height);
    const space = " ".repeat(inset), outer = " ".repeat(Math.floor((width - box) / 2));
    const fg = (tone) => (color ? `\x1b[38;2;${palette[tone]}m` : ""), bg = (tone) => (color ? `\x1b[48;2;${palette[tone]}m` : ""), reset = color ? "\x1b[0m" : "";
    function outside(row) {
        return (bg("black") +
            outer +
            row +
            bg("black") +
            " ".repeat(width - box - outer.length) +
            reset);
    }
    function border(a, b) {
        return outside(bg("bg") + fg("edge") + a + "─".repeat(box - 2) + b);
    }
    // Pi composites only the rows we return, including during loading and errors.
    const length = textStyle === listText || lines.some((row) => typeof row !== "string")
        ? Math.min(limit, lines.length)
        : limit;
    const content = Array.from({ length }, (_, i) => {
        const raw = lines[i] ?? "";
        if (typeof raw !== "string") {
            const { measure, ellipsize } = listText;
            const plain = raw.parts.map((p) => p.text).join("");
            const text = measure(plain) > room
                ? fg("ink") + ellipsize(plain, room)
                : raw.parts
                    .map((p) => fg(p.tone) +
                    (color && p.bold ? "\x1b[1m" : "") +
                    p.text +
                    (color && p.bold ? "\x1b[22m" : ""))
                    .join("");
            return outside(bg("bg") +
                fg("edge") +
                "│" +
                space +
                bg(raw.background) +
                text +
                " ".repeat(Math.max(0, room - measure(plain))) +
                reset +
                bg("bg") +
                space +
                bg("bg") +
                fg("edge") +
                "│");
        }
        const s = ellipsize(raw, room), active = s.startsWith("›"), group = /^..[▸▾]/.test(s), field = s.startsWith("⌕");
        const tone = messageTone ??
            (active
                ? "accent"
                : s.startsWith("──")
                    ? "edge"
                    : s.includes("◆") ||
                        s.includes("Git") ||
                        s.startsWith("!") ||
                        s.includes("🔒")
                        ? "warn"
                        : s.includes("Thinking")
                            ? "violet"
                            : i === 0 || group
                                ? "accent"
                                : s.includes(" · ") || s.startsWith("  ")
                                    ? "sub"
                                    : "ink");
        const styled = color
            ? pad(s, room)
                .replaceAll("◆", `${fg("warn")}◆${fg(tone)}`)
                .replaceAll("Thinking", `${fg("violet")}Thinking${fg(tone)}`)
            : pad(s, room);
        const main = bg(active ? "focus" : group ? "group" : field ? "field" : "bg") +
            fg(tone) +
            (color && active ? "\x1b[1m" : "") +
            styled +
            reset;
        if (!framed)
            return main;
        return outside(bg("bg") +
            fg("edge") +
            "│" +
            space +
            main +
            bg("bg") +
            space +
            bg("bg") +
            fg("edge") +
            "│");
    });
    const frame = framed
        ? [border("╭", "╮"), ...content, border("╰", "╯")]
        : content;
    const extra = Number.isFinite(height) ? height - frame.length : 0;
    const margin = bg("black") + " ".repeat(width) + reset;
    return [
        ...Array(Math.floor(extra / 2)).fill(margin),
        ...frame,
        ...Array(Math.ceil(extra / 2)).fill(margin),
    ];
}
function geometry(width, height) {
    const framed = width >= 32 && height >= 9, wide = width >= 66, inset = framed ? (wide ? 2 : 1) : 0, box = framed ? Math.min(124, width - (width >= 76 ? 4 : 0)) : width;
    return {
        wide,
        box,
        inset,
        framed,
        room: Math.max(1, box - (framed ? 2 : 0) - 2 * inset),
        limit: Math.max(1, Math.min(44, height - (framed ? 2 : 0))),
    };
}
// Copy failures leave the verified fields intact. Only read failures can
// turn an otherwise unassigned field into one with an unknown source.
const sourceReadErrors = new Set([
    errors.project,
    errors.git,
    errors.main,
    errors.changed,
    errors.presetProtocol,
    errors.invalidPersonal,
    errors.unreadablePersonal,
    errors.personalType,
    errors.personalVersion,
    errors.sharedChanged,
    errors.invalidShared,
    errors.unreadableShared,
    errors.sharedType,
    errors.sharedVersion,
].map(([reason]) => reason));
const scopes = ["personal", "session", "project"];
const fields = ["model", "thinking"];
const differs = (item) => fields.some((key) => {
    const a = item.current[key], b = item.proposed[key];
    return a.scope !== b.scope || a.source !== b.source || a.value !== b.value;
});
const unchangedDetail = (member) => !differs(member) &&
    !member.current.reason &&
    !member.proposed.reason &&
    !member.current.restriction &&
    !member.proposed.restriction &&
    fields.every((k) => member.before[k] === member.assignment[k] &&
        member.current[k].preset === member.proposed[k].preset);
const removed = (item) => fields.some((k) => item.before[k] !== undefined && item.assignment[k] === undefined);
function resetDenied(card, index, forecast) {
    const member = card.members[index];
    if (!member || removed(member))
        return;
    return forecast
        ? forecast.members[index]?.proposed.restriction
        : member.resetRestriction;
}
const hasOverride = (member) => fields.some((key) => member.before[key] !== undefined);
export function bindMenu(operations) {
    return async (input, language, signal) => {
        const { role: _, ...request } = { role: null, ...input };
        const v2 = input?.protocolVersion === 2;
        let session, disposed = false, mounted = false;
        function dispose() {
            disposed = true;
            session?.close();
        }
        let backup = null;
        async function inspect(result) {
            backup =
                result &&
                    typeof result === "object" &&
                    "personalNotice" in result &&
                    result.personalNotice
                    ? ((await session?.recovery?.()) ?? null)
                    : null;
        }
        const load = async () => {
            if (input && typeof input === "object" && "role" in input)
                return (session ?? operations).selected(input);
            const response = await (session ?? operations).list(input);
            return {
                response,
                group: null,
                activePreset: response.kind === "list" ? response.activePreset : undefined,
                fileNotice: response.kind === "list" ? response.fileNotice : undefined,
            };
        };
        async function initialize() {
            const result = await operations.begin?.(request, signal);
            if (result && "kind" in result)
                return {
                    initial: {
                        response: result,
                        group: null,
                        fileNotice: undefined,
                        activePreset: undefined,
                    },
                    initialLanguage: undefined,
                    locale: await operations.locale?.(),
                };
            session = result;
            if (disposed)
                session?.close();
            try {
                const [initial, initialLanguage, locale] = await Promise.all([
                    load(),
                    session?.language?.(),
                    session ? undefined : operations.locale?.(),
                ]);
                await inspect(initial.response);
                return { initial, initialLanguage, locale };
            }
            catch (error) {
                session?.close();
                session = undefined;
                throw error;
            }
        }
        const { initial, initialLanguage, locale } = await initialize();
        function mount(redraw, close, height, theme) {
            let t = translations(initialLanguage, language ?? locale);
            function warning({ reason, fix, restriction, }, card) {
                if (restriction &&
                    (restriction.kind !== "unverifiedModel" ||
                        reason === errors.unverified[0]))
                    return [
                        restrictionLabel(t, restriction, card),
                        ...(card && restriction.kind === "unverifiedModel"
                            ? [t.verifyChild]
                            : []),
                        ...(card ? [t.chooseModel] : []),
                    ];
                if (!reason)
                    return [];
                for (const code of [
                    "sharedChanged",
                    "invalidShared",
                    "unreadableShared",
                    "sharedVersion",
                    "sharedType",
                    "copyFailed",
                ]) {
                    if (reason === errors[code][0])
                        return card && fix
                            ? [t[code], fix.slice(errors[code][1].length)]
                            : [t[code]];
                }
                if (card && reason === errors.incompatible[0] && fix)
                    return [
                        t.incompatible,
                        `${t.supported}: ${fix.slice(errors.incompatible[1].length)}`,
                    ];
                const warnings = {
                    [errors.presetProtocol[0]]: [t.presetProtocol, t.presetAdapter],
                    [errors.invalidPersonal[0]]: [t.invalidPersonal, t.repairPersonal],
                    [errors.personalType[0]]: [t.personalType, t.repairPersonal],
                    [errors.personalVersion[0]]: [t.personalVersion, t.repairPersonal],
                    [errors.unreadablePersonal[0]]: [
                        t.unreadablePersonal,
                        t.repairPersonal,
                    ],
                    [errors.invalidModel[0]]: [t.invalidModel, t.fixModel],
                    [errors.invalidThinking[0]]: [t.invalidThinking, t.fixThinking],
                    [errors.failed[0]]: [t.verificationFailed, t.checkProfile],
                    [errors.untrusted[0]]: [t.untrusted, t.confirmTrust],
                    [errors.offline[0]]: [t.offline, t.restoreModel],
                    [errors.unavailable[0]]: [t.unavailable, t.restoreModel],
                    [errors.incompatible[0]]: [t.incompatible],
                    [errors.invalidRules[0]]: [t.invalidRules, rulePath, t.repairRules],
                    [errors.unreadableRules[0]]: [
                        t.unreadableRules,
                        rulePath,
                        t.restoreRules,
                    ],
                    [errors.providerDenied[0]]: [
                        t.providerDenied,
                        rulePath,
                        t.chooseProvider,
                    ],
                    [errors.modelDenied[0]]: [t.modelDenied, rulePath, t.chooseModel],
                    [errors.project[0]]: [t.projectError, t.checkProject],
                    [errors.main[0]]: [t.mainError, t.checkProject],
                    [errors.git[0]]: [t.gitError, t.checkProject],
                    [errors.catalog[0]]: [t.catalogError, t.hint],
                    [errors.unknown[0]]: [t.unknownRole],
                    [errors.changed[0]]: card ? [t.mine, t.unstable] : [t.unstable],
                    [errors.editorBusy[0]]: [t.editorBusy],
                    [errors.unsafeLocation[0]]: [t.unsafeLocation],
                    [errors.permission[0]]: [t.permission],
                    [errors.locked[0]]: [t.locked],
                };
                const message = warnings[reason] ?? [t.unverified, t.verifyChild];
                const details = card ? message : message.slice(0, 1);
                return restriction
                    ? [restrictionLabel(t, restriction), ...details]
                    : details;
            }
            const scopeName = (scope) => scope === "session"
                ? t.temporary
                : scope === "project"
                    ? t.shared
                    : t.mine;
            const audience = (scope) => scope === "session"
                ? t.sessionAudience
                : scope === "personal"
                    ? t.audience
                    : session?.git
                        ? t.sharedAudience
                        : t.projectAudience;
            const sharedFile = (card) => `${session?.git ? t.git : t.projectFile} ${card.destination}`;
            function fieldLabels(fields, name, differences, list = false) {
                function field(key) {
                    const f = fields[key];
                    const group = f.source.startsWith("group");
                    const owner = f.source === "forceAllModel"
                        ? t.allModel
                        : group
                            ? `${t.group}: ${name}`
                            : t.role;
                    const place = f.scope === "personal"
                        ? t.mine
                        : f.scope === "session"
                            ? t.listSession
                            : t.project;
                    const obscured = fields.reason && sourceReadErrors.has(fields.reason);
                    const source = list
                        ? f.scope === null
                            ? obscured
                                ? t.unknown
                                : t.piDefault
                            : `${f.source.endsWith("-pi") ? t.piDefault + " · " : ""}${place}${group ? " · " + name : ""}`
                        : (f.scope === null
                            ? fields.reason === errors.presetProtocol[0]
                                ? t.unknown
                                : t.unset
                            : `${t[f.scope]} · ${owner}`) +
                            (f.source.endsWith("-pi") ? " · Pi" : "");
                    const mark = differences?.includes(key) ? " ◆" : "";
                    const raw = f.value ?? t.unknown;
                    const value = list ? raw.replace(/\p{Cc}/gu, "?") : raw;
                    return {
                        key,
                        value,
                        mark,
                        source: f.preset && v2 ? `${t.preset} · ${source}` : source,
                        label: `${key === "model" ? t.model : "Thinking"}: ${value}`,
                    };
                }
                return [field("model"), field("thinking")];
            }
            let { response, group, fileNotice, activePreset } = initial, profile = initialLanguage;
            function readIssues() {
                const issues = "rulesStatus" in response ? recoveryIssues(response) : [];
                return backup && issues.length
                    ? [issues[0], "restore", ...issues.slice(1)]
                    : issues;
            }
            let restoring = false, acceptBackup = false;
            const restoredPersonal = () => [t.restoredPersonal];
            async function applyBackup() {
                const result = await backup?.save();
                restoring = acceptBackup = false;
                const failure = result === "locked"
                    ? t.recoveryBusy
                    : result === "unverifiedRecovery" ||
                        result === "stageFailed" ||
                        result === "renameFailed" ||
                        result === "permission" ||
                        result === "unsafeLocation" ||
                        result === "changed"
                        ? t[result]
                        : t.recoveryFailed;
                await reload(true);
                status = result === "saved" ? restoredPersonal : () => [failure];
            }
            let recovery = readIssues(), retryIndex = 0;
            let listStart, listHeight, searching = false, details = false, previewGroup = false, query = "", cursor = 0, onHeader = false;
            const collapsed = new Set(), filteredCollapsed = new Set();
            const folds = () => (query ? filteredCollapsed : collapsed);
            const filtered = () => filter(response.kind === "list" ? response.groups : [], query, folds());
            let rows = filtered(), prior;
            function position() {
                const row = rows[cursor];
                return row
                    ? { role: row.role, header: onHeader, group: row.group.name }
                    : undefined;
            }
            function restore(pos = position()) {
                rows = filtered();
                cursor = Math.max(0, rows.findIndex((r) => pos?.header ? r.group.name === pos.group : r.role === pos?.role));
                onHeader = !!(rows[cursor]?.folded ||
                    (pos?.header && pos.group === rows[cursor]?.group.name));
            }
            function searchList(next) {
                if (next === query)
                    return;
                listStart = undefined;
                if (!query)
                    prior = position();
                query = next;
                filteredCollapsed.clear();
                restore(next ? { role: "", header: false, group: null } : prior);
            }
            let affected = [];
            // A nested editor can return only to a clean snapshot, never to a second draft.
            let editor, focus = "m", lastEdit = "m", memberField = "model", groupBase, parent, switchTo;
            let dialog;
            let nextScope = "personal";
            let choice = 0, modelQuery = "", forecast, inherited, generation = 0;
            let settings, setting = 0, languageChoice = 0, stale, languageNotice = "";
            let status, busy = false, reread = false, retryRefresh;
            let shownStatus, maskedReceipt;
            let lastWidth = 38, size = "", lastHeight = 0, cardTop = 0, dialogTop = 0, confirmed = false, hidden = false, page = 0, total = 0;
            function resetView() {
                page = total = 0;
                confirmed = false;
                hidden = false;
            }
            const agentCount = () => response.kind === "list"
                ? response.groups.reduce((n, g) => n + g.roles.length, 0)
                : 0;
            const agentsLabel = () => response.kind === "list" ? `${t.agents} ${agentCount()}` : t.agents;
            const modeName = (mode) => mode === "auto"
                ? `Auto — ${languageName[language ?? profile?.auto ?? "en"]}`
                : languageName[mode];
            const fieldName = (field) => field === "model" ? t.model : "Thinking";
            function ordinaryNotice(card) {
                return v2 && card.activePreset
                    ? [permanent(card.activePreset)]
                    : card.activePreset
                        ? [
                            ...(v2 ? [] : [t.presetProtocol]),
                            permanent(card.activePreset),
                            t.ordinary,
                        ]
                        : [];
            }
            function permanent(preset) {
                return `${preset.scope === "session" ? t.temporary : t.permanent} ${presetLabel(t, preset)}`;
            }
            const display = (value) => value === "pi" ? t.follow : (value ?? t.resetField);
            function sessionMasks(card) {
                if (card.scope === "session" &&
                    (!v2 || card.activePreset?.scope !== "session"))
                    return [];
                const messages = new Set();
                for (const row of [card, ...card.members]) {
                    for (const key of fields) {
                        const source = row.proposed[key];
                        if (card.assignment[key] === card.before[key] &&
                            row.assignment[key] === row.before[key])
                            continue;
                        if (v2 && source.preset && card.activePreset) {
                            messages.add(card.activePreset.scope === "session"
                                ? t.disableHere
                                : t.disablePersonal);
                            continue;
                        }
                        if (source.scope !== "session")
                            continue;
                        const owner = source.source.startsWith("group")
                            ? `${t.group}: ${card.group}`
                            : `${t.card}: ${"role" in row ? row.role : card.name}`;
                        messages.add(t.removeSession
                            .replace("{field}", key === "model" ? t.modelObject : "Thinking")
                            .replace("{owner}", () => owner));
                    }
                }
                return [...messages];
            }
            const subject = (card) => card.members.length ? { group: card.name } : { role: card.name };
            const identity = (card) => `${card.members.length ? t.group : t.card}: ${card.name}`;
            let presets;
            const hasLibrary = () => !!session?.library && !editor && !details && !("role" in input);
            let disableFocused = false;
            function singleActive() {
                return v2 && hasLibrary() && activePreset?.kind === "forceAllModel"
                    ? activePreset
                    : undefined;
            }
            function openPresets(mode) {
                if (!session)
                    return;
                presets = presetMenu(session, request, () => t, warning, leavePresets, mode);
                return presets.load();
            }
            async function leavePresets(message) {
                const restoreDisable = disableFocused && !message;
                status = message ? () => message(t) : undefined;
                presets = undefined;
                await reload();
                disableFocused = restoreDisable && !!singleActive();
            }
            const languageIndex = () => (hasLibrary() ? (v2 ? 3 : 2) : 1);
            const retryRules = () => !editor &&
                "rulesStatus" in response &&
                typeof response.rulesStatus === "object";
            let lastRetry;
            async function retryFiles() {
                const previous = retryRules()
                    ? "rules"
                    : fileNotice?.code === "invalidShared"
                        ? "shared"
                        : undefined;
                settings = presets = status = undefined;
                await reload(true);
                lastRetry = previous;
            }
            function configure(key, visible) {
                if (!profile)
                    return;
                resetView();
                if (key === "\t" || key === esc) {
                    languageNotice = "";
                    settings = key === "\t" || settings === "menu" ? undefined : "menu";
                    return;
                }
                if (settings === "menu") {
                    setting = move(key, setting, presets?.singleScope
                        ? 2
                        : languageIndex() + 1 + Number(retryRules()));
                    if (key !== enter)
                        return;
                    if (setting && presets?.singleScope) {
                        settings = undefined;
                        presets.openScope();
                        return;
                    }
                    if (!setting && !editor && !presets?.singleScope) {
                        settings = undefined;
                        if (presets)
                            return leavePresets();
                        return;
                    }
                    if (hasLibrary() && (setting === 1 || (setting === 2 && v2))) {
                        settings = undefined;
                        if (setting === 1 && presets)
                            return;
                        return openPresets(setting === 2 ? "single" : undefined);
                    }
                    if (setting && editor) {
                        dialogTop = 0;
                        settings = undefined;
                        dialog = "scope";
                        choice = scopes.indexOf(editor.scope);
                        return;
                    }
                    const show = (state) => {
                        profile = state;
                        t = translations(profile, language);
                        languageChoice = modes.indexOf(profile.mode);
                        settings = "language";
                        languageNotice = "";
                    };
                    if (!profile.save && session?.language)
                        return session.language().then(show);
                    show(profile);
                    return;
                }
                if (!settings)
                    return;
                languageChoice = move(key, languageChoice, 3);
                if (key !== enter || !visible || !profile.save)
                    return;
                const result = profile.save(modes[languageChoice] ?? "auto");
                return result.then((r) => {
                    if (typeof r === "string") {
                        languageNotice = r === "locked" ? t.languageLocked : t[r];
                        settings = "language";
                        return;
                    }
                    profile = r;
                    t = translations(r, language);
                    settings = undefined;
                    languageNotice = `${t.languageSaved}: ${modeName(r.mode)}`;
                });
            }
            async function reload(retry = false) {
                const pos = position();
                affected = [];
                if (!session && operations.begin) {
                    const state = await initialize();
                    ({ response, group, fileNotice, activePreset } = state.initial);
                    profile = state.initialLanguage;
                    t = translations(profile, language ?? state.locale);
                }
                else
                    ({ response, group, fileNotice, activePreset } = await load());
                await inspect(response);
                recovery = readIssues();
                lastRetry = undefined;
                retryIndex = 0;
                if (retry || recovery.length) {
                    listStart = undefined;
                    disableFocused = false;
                    resetView();
                }
                restore(pos);
                reread = false;
                if (!group)
                    previewGroup = false;
            }
            async function open(target, scope = "personal", nested = false) {
                if (!session?.open)
                    return;
                const card = await session.open(request, target, scope, true);
                if ("kind" in card) {
                    if (editor) {
                        status = () => warning(card, true);
                        return;
                    }
                    affected = card.affected ?? [];
                    response = card;
                    return;
                }
                if (nested && "role" in target)
                    parent = {
                        member: target.role,
                        query: modelQuery,
                        field: memberField,
                        top: cardTop,
                    };
                cardTop = dialogTop = 0;
                if ("group" in target)
                    groupBase = card;
                forecast = undefined;
                focus = editor && !nested ? "p" : "m";
                lastEdit = focus;
                modelQuery = "";
                editor = card;
                stale = undefined;
                status = undefined;
                retryRefresh = undefined;
                if (nested)
                    await pick(card, memberField);
            }
            function actions(card) {
                return [
                    "p",
                    "m",
                    "t",
                    ...card.members.flatMap((m, i) => hasOverride(m) ? [i, `reset:${i}`] : [i]),
                    "defaults",
                    "s",
                    "back",
                ];
            }
            function unavailable(card, field, value) {
                return (!!value &&
                    value !== "pi" &&
                    !(field === "model" ? card.models : card.levels).includes(value));
            }
            function options(card, field) {
                const assigned = card.assignment[field], values = [...new Set(field === "model" ? card.models : card.levels)];
                return field === "model" && modelQuery
                    ? values.filter(matches(modelQuery))
                    : [
                        ...(unavailable(card, field, assigned) ||
                            (field === "model" && card.modelIssues.has(assigned))
                            ? [assigned]
                            : []),
                        "pi",
                        undefined,
                        ...values,
                    ];
            }
            // These outcomes belong to the option, not the cursor. Only the current
            // generation's focused forecast can be applied to the draft.
            const pickerOutcomes = new Map();
            function pickerIssue(card, value, index = choice) {
                const source = index === choice && forecast
                    ? forecast
                    : value === undefined && inherited
                        ? inherited
                        : card;
                return source.modelIssues.get(value);
            }
            async function predict(card) {
                const id = ++generation;
                forecast = undefined;
                if (dialog === "member") {
                    if (retryRefresh)
                        return;
                    const member = card.members[choice];
                    if (!member)
                        return;
                    const next = await card.edit({
                        member: member.role,
                        undo: removed(member),
                    });
                    if (generation === id)
                        forecast = next;
                }
                else if (dialog === "model" || dialog === "thinking") {
                    const values = options(card, dialog);
                    if (!values.length)
                        return;
                    const value = values[choice];
                    if (dialog === "model" &&
                        value !== undefined &&
                        card.modelIssues.has(value))
                        return;
                    const next = card.assignment[dialog] === value &&
                        (dialog !== "model" || value !== undefined)
                        ? card
                        : await card.edit({
                            field: dialog,
                            ...(value === undefined ? {} : { value }),
                        });
                    if (generation !== id)
                        return;
                    forecast = next;
                    if (value === undefined)
                        inherited = next;
                    else if (value === "pi" || value === "off")
                        pickerOutcomes.set(value, next.proposed);
                }
            }
            async function pick(card, field) {
                dialog = field;
                lastEdit = focus = field === "model" ? "m" : "t";
                if (field === "model" &&
                    !options(card, field).includes(card.assignment[field]))
                    modelQuery = "";
                choice = options(card, field).indexOf(card.assignment[field]);
                inherited = undefined;
                pickerOutcomes.clear();
                const pending = predict(card);
                const id = generation;
                if (card.assignment[field] !== undefined) {
                    const from = await card.edit({ field });
                    if (id === generation)
                        inherited = from;
                }
                await pending;
                const source = card.proposed[field];
                if ((source.scope || card.activePreset) &&
                    source.scope !== card.scope &&
                    (v2 || !card.activePreset)) {
                    const methods = field === "thinking" && card.levels.includes("off")
                        ? ["pi", "off"]
                        : ["pi"];
                    await Promise.all(methods.map(async (value) => {
                        if (pickerOutcomes.has(value) ||
                            (field === "model" && card.modelIssues.has(value)))
                            return;
                        const outcome = await card.edit({ field, value });
                        if (id === generation)
                            pickerOutcomes.set(value, outcome.proposed);
                    }));
                }
            }
            async function leave() {
                if (parent && groupBase) {
                    const { member, query, field } = parent;
                    cardTop = parent.top;
                    parent = undefined;
                    // The discarded member's conflict does not belong to the clean group.
                    stale = undefined;
                    memberField = field;
                    modelQuery = query;
                    editor = groupBase;
                    focus = lastEdit = groupBase.members.findIndex((m) => m.role === member);
                    await refreshParent(groupBase, { member, field });
                    return;
                }
                groupBase = undefined;
                editor = undefined;
                stale = undefined;
                retryRefresh = undefined;
                status = undefined;
                if (reread)
                    await reload();
            }
            async function receive(card, result, refresh) {
                resetView();
                if (result === "saved" || refresh)
                    dialog = undefined;
                retryRefresh = refresh;
                reread = true;
                if (result === "saved") {
                    const masked = sessionMasks(card).length > 0;
                    const saved = (width, next) => {
                        let receipt = `${t.saved} · ${scopeName(card.scope)}`;
                        if (masked) {
                            const changes = [card, ...card.members].flatMap((row) => {
                                const owner = "role" in row
                                    ? `${t.card}: ${row.role}`
                                    : card.members.length
                                        ? identity(card)
                                        : card.name;
                                return fields
                                    .filter((k) => row.assignment[k] !== row.before[k])
                                    .map((k) => `${owner} · ${fieldName(k)}: ${display(row.assignment[k])}`);
                            });
                            return [receipt, ...changes, ...sessionMasks(card)];
                        }
                        receipt += ` · ${ellipsize(card.name, width)}`;
                        if (next)
                            receipt += ` · ${t.savedLaunch}: ${next}`;
                        return [receipt];
                    };
                    if (switchTo && groupBase) {
                        const role = switchTo;
                        switchTo = undefined;
                        busy = { receipt: saved() };
                        redraw();
                        editor = groupBase;
                        await open({ role }, card.scope, true);
                        if (!parent) {
                            const failure = status;
                            await refreshParent(groupBase, {
                                member: role,
                                field: memberField,
                            });
                            if (!retryRefresh)
                                status = failure;
                        }
                        const notice = status;
                        status = (width) => [...saved(width), ...(notice?.(width) ?? [])];
                        return;
                    }
                    if (parent) {
                        await leave();
                        const message = status;
                        status = (width) => [...saved(width), ...(message?.(width) ?? [])];
                        return;
                    }
                    status = () => saved();
                    if (response.kind === "list") {
                        if (masked)
                            maskedReceipt = status;
                        editor = undefined;
                        await reload();
                        // Only a single agent has one effective launch. Use the refreshed
                        // list, not the draft (a higher-priority assignment may still win).
                        if (!masked && !card.members.length && response.kind === "list") {
                            for (const group of response.groups) {
                                const entry = group.roles.find((r) => r.role === card.name);
                                if (!entry)
                                    continue;
                                const { model, thinking, reason } = entry.current;
                                if (!reason && model.value && thinking.value) {
                                    const next = `${model.value} · ${thinking.value}`;
                                    status = () => saved(undefined, next);
                                }
                                break;
                            }
                        }
                        return;
                    }
                    busy = { receipt: saved() };
                    const reopened = await session?.open(request, subject(card), card.scope, true);
                    if (reopened && "kind" in reopened) {
                        editor = undefined;
                        response = reopened;
                        status = () => saved();
                        return;
                    }
                    modelQuery = "";
                    editor = reopened;
                    if (reopened?.members.length)
                        groupBase = reopened;
                    focus = lastEdit = "m";
                    return;
                }
                if (typeof result === "string") {
                    const code = result === "conflict" ||
                        (card.scope === "session" && result === "changed")
                        ? "collision"
                        : result;
                    if (code === "changed" || code === "collision") {
                        dialog = undefined;
                        stale = code;
                    }
                    if (refresh)
                        focus = "s";
                    status = () => code === "unstablePersonal" ? [t.mine, t.unstable] : [t[code]];
                    return;
                }
                if ("edit" in result) {
                    editor = result;
                    if (refresh) {
                        groupBase = result;
                        memberField = refresh.field;
                        focus = lastEdit = result.members.findIndex((m) => m.role === refresh.member);
                    }
                    if (!result.canSave)
                        dialog = undefined;
                    stale = undefined;
                    retryRefresh = undefined;
                    status = refresh ? undefined : () => [t.review];
                    return;
                }
                if (refresh)
                    focus = "s";
                status = () => {
                    const details = warning(result, true);
                    if (!result.role)
                        return details;
                    // On a failed refresh, the role itself can span the whole viewport.
                    return refresh
                        ? [...details, result.role]
                        : [result.role, ...details];
                };
            }
            async function refreshParent(card, target) {
                retryRefresh = target;
                await receive(card, await card.save({ previewOnly: true }), target);
            }
            const defaultIssue = (card) => choice === 0 || choice === 2
                ? card.modelIssues.get(undefined)
                : choice === 3
                    ? card.modelIssues.get("pi")
                    : undefined;
            // A fresh refusal can be longer than either initial restriction. Keep
            // its space on movement, not its authority over other methods.
            let defaultNotice;
            let showUnchanged = false;
            function startSave() {
                // Keep the refusal on the card until the user asks for a fresh summary.
                if (status === shownStatus)
                    status = undefined;
                showUnchanged = false;
                dialog = "save";
            }
            function change(card, key, visible) {
                const moving = direction(key) || key === home || key === end;
                if (dialog === "save") {
                    if (key === enter) {
                        if (!visible || !card.canSave || stale)
                            return;
                        resetView();
                        return card.save().then((result) => receive(card, result));
                    }
                    if (key === esc) {
                        switchTo = undefined;
                        dialog = undefined;
                        resetView();
                    }
                    return;
                }
                switchTo = undefined;
                const previous = dialog;
                if (previous === "member" && key === enter && !visible)
                    return;
                resetView();
                function canEdit() {
                    if (!retryRefresh || card.changed)
                        return true;
                    // Keep the parent clean so retry can load a verified snapshot.
                    dialog = undefined;
                    focus = "s";
                    return false;
                }
                if (previous) {
                    // Clearing a filter changes the cursor, not the picker’s inherited result.
                    const clearSearch = key === esc && previous === "model" && modelQuery;
                    if (key === esc && !clearSearch) {
                        generation++;
                        dialog = undefined;
                        if (previous === "exit" || previous === "switch")
                            focus = lastEdit;
                        return;
                    }
                    if (previous === "model" || previous === "thinking") {
                        const values = options(card, previous);
                        if (previous === "model") {
                            const next = clearSearch || (key === enter && !values.length)
                                ? ""
                                : search(modelQuery, key);
                            if (next !== modelQuery) {
                                modelQuery = next;
                                dialogTop = 0;
                                choice = Math.max(0, options(card, previous).indexOf(card.assignment.model));
                                return predict(card);
                            }
                        }
                        if (moving) {
                            choice = move(key, choice, values.length);
                            return predict(card);
                        }
                        if (key === enter &&
                            (unavailable(card, previous, values[choice]) ||
                                (previous === "model" && pickerIssue(card, values[choice]))))
                            return;
                        if (key === enter && forecast === card) {
                            dialog = undefined;
                            return;
                        }
                        if (key === enter && forecast && canEdit()) {
                            editor = forecast;
                            dialog = undefined;
                            status = undefined;
                        }
                        return;
                    }
                    if (previous === "member") {
                        if (moving) {
                            choice = move(key, choice, card.members.length);
                            return predict(card);
                        }
                        if (key === enter &&
                            forecast &&
                            visible &&
                            !resetDenied(card, choice, forecast) &&
                            canEdit()) {
                            editor = forecast;
                            dialog = undefined;
                            status = undefined;
                        }
                        return;
                    }
                    if (previous === "defaults") {
                        if (moving)
                            forecast = undefined;
                        choice = move(key, choice, 5 + Number(!!card.members.length));
                        if (key !== enter ||
                            (retryRefresh && choice !== 5) ||
                            defaultIssue(forecast ?? card))
                            return;
                        if (choice === 5) {
                            dialog = "member";
                            choice = 0;
                            return predict(card);
                        }
                        const field = choice === 0 || choice === 3 ? "model" : "thinking";
                        return card
                            .edit(choice === 2
                            ? {}
                            : choice > 2
                                ? { field, value: "pi" }
                                : { field })
                            .then((next) => {
                            defaultNotice = defaultIssue(next);
                            if (defaultNotice) {
                                forecast = next;
                                return;
                            }
                            dialog = undefined;
                            editor = next;
                            status = undefined;
                        });
                    }
                    if (previous === "navigate" && typeof focus === "number") {
                        choice = move(key, choice, 3);
                        if (key !== enter || !visible)
                            return;
                        const member = card.members[focus];
                        if (!member || (choice === 1 && (!card.canSave || stale)))
                            return;
                        dialog = undefined;
                        if (choice === 1) {
                            switchTo = member.role;
                            startSave();
                        }
                        if (choice === 2)
                            return open({ role: member.role }, card.scope, true);
                        return;
                    }
                    choice = move(key, choice, previous === "scope" ? scopes.length : 2);
                    if (key !== enter)
                        return;
                    if (previous === "scope") {
                        const scope = scopes[choice] ?? card.scope;
                        dialog = undefined;
                        if (scope === card.scope)
                            return;
                        if (card.changed) {
                            nextScope = scope;
                            dialog = "switch";
                            choice = 0;
                            return;
                        }
                        return open(subject(card), scope);
                    }
                    if (!choice) {
                        dialog = undefined;
                        focus = lastEdit;
                        return;
                    }
                    if (!visible)
                        return;
                    dialog = undefined;
                    if (previous === "exit")
                        return leave();
                    return open(subject(card), nextScope);
                }
                dialogTop = 0;
                const stops = actions(card);
                if (moving) {
                    focus = stops[move(key, stops.indexOf(focus), stops.length)] ?? "m";
                    if (focus !== "s" && focus !== "back")
                        lastEdit = focus;
                    return;
                }
                if (typeof focus === "number" && (key === left || key === right)) {
                    memberField = key === left ? "model" : "thinking";
                    return;
                }
                if (key === esc || (key === enter && focus === "back")) {
                    if (!card.changed)
                        return leave();
                    dialog = "exit";
                    choice = 0;
                    return;
                }
                if (key === "s") {
                    focus = "s";
                    return;
                }
                if (key === "p" || key === "m" || key === "t") {
                    focus = key;
                    lastEdit = focus;
                }
                else if (key === "u" && card.members.length) {
                    focus = lastEdit = "defaults";
                    dialog = "member";
                    choice = 0;
                    return predict(card);
                }
                else if (key === "r") {
                    if (card.modelIssues.has(undefined) || !canEdit())
                        return;
                    return card.edit({}).then((next) => {
                        if (next.modelIssues.has(undefined))
                            return;
                        editor = next;
                        status = undefined;
                        focus = lastEdit = "defaults";
                    });
                }
                else if (key !== enter)
                    return;
                if (focus === "m" || focus === "t")
                    return retryRefresh
                        ? undefined
                        : pick(card, focus === "m" ? "model" : "thinking");
                if (focus === "p") {
                    dialog = "scope";
                    choice = scopes.indexOf(card.scope);
                    return;
                }
                if (focus === "defaults") {
                    dialog = "defaults";
                    defaultNotice = undefined;
                    forecast = undefined;
                    choice = 0;
                    return;
                }
                if (typeof focus === "number") {
                    if (stale === "collision")
                        return;
                    const row = card.members[focus];
                    if (row && card.changed) {
                        dialog = "navigate";
                        choice = 0;
                        return;
                    }
                    if (row)
                        return open({ role: row.role }, card.scope, true);
                    return;
                }
                if (focus.startsWith("reset:")) {
                    const index = Number(focus.slice(6));
                    const member = card.members[index];
                    if (!member || retryRefresh || resetDenied(card, index))
                        return;
                    return card
                        .edit({ member: member.role, undo: removed(member) })
                        .then((next) => {
                        if (resetDenied(card, index, next))
                            return;
                        editor = next;
                        status = undefined;
                    });
                }
                if (focus === "s") {
                    if (retryRefresh)
                        return visible && !stale
                            ? refreshParent(card, retryRefresh)
                            : undefined;
                    if (!stale && card.canSave)
                        startSave();
                }
            }
            function render(width) {
                const H = height?.() ?? 46;
                lastWidth = width;
                lastHeight = H;
                confirmed = false;
                // A pause is not a new layout. Keep the browsed page and focus until resume.
                if (paused(width, H))
                    return pauseFrame(width, H, t.pause, !!theme);
                if (size !== `${width}/${H}`) {
                    size = `${width}/${H}`;
                    presets?.reset();
                    resetView();
                }
                hidden = false;
                listHeight = H;
                const { view, range } = layout(width, H);
                if (range && !busy && (!listStart || "record" in listStart))
                    listStart =
                        range.start || range.hidden
                            ? { record: range.start, keepFocus: !range.hidden }
                            : undefined;
                return paint(view, width, H, !!theme, undefined, layoutText());
            }
            function layoutText() {
                if (settings === "language" || (presets && !settings))
                    return listText;
                return !editor && !details && !settings && response.kind === "list"
                    ? listText
                    : editorText;
            }
            function layout(width, H) {
                const { room: w, wide, limit: h } = geometry(width, H);
                let range;
                const { cells, measure, wrap, wrapNotice, ellipsize, pad, pair } = layoutText();
                function exactRows(...texts) {
                    const rows = texts.flatMap((text) => wrap(text, w, true));
                    const visible = rows
                        .map((row) => pad(ellipsize(row, w), w).trimEnd())
                        .join("");
                    return visible === texts.join("") ? rows : undefined;
                }
                const lines = (...texts) => texts.flatMap((text) => text === t.changed ||
                    text === t.editorBusy ||
                    text === t.sessionHint
                    ? wrapNotice(text, w)
                    : wrap(text, w));
                const cut = (text, suffix = "") => ellipsize(text, w, suffix);
                const prefix = (on) => (on ? "› " : "  ");
                const option = (text, on, checked = false) => prefix(on) + (checked ? "✓ " : "") + text;
                const messages = [];
                if (dialog !== "save") {
                    if (languageNotice)
                        messages.push(["languageNotice", languageNotice]);
                    if (profile && !profile.save)
                        messages.push(["languageRead", t.languageRead]);
                }
                const languageInfo = messages.map(([, text]) => text);
                const feedback = status?.(w) ?? (stale ? [t[stale]] : []);
                for (const text of feedback)
                    messages.push(["status", text]);
                const info = [...languageInfo, ...feedback];
                const disable = singleActive();
                const pairSuffix = disable
                    ? " · " + (disable.thinking ?? t.piDefault)
                    : "";
                if (response.kind === "list" &&
                    !editor &&
                    activePreset &&
                    (!disable || measure(disable.model + pairSuffix) > w))
                    messages.unshift(["notice", permanent(activePreset)]);
                const file = editor ? editor.fileNotice : fileNotice;
                if (file)
                    messages.push(["fileCause", t[file.code]], ["fileAddress", file.address]);
                const diagnostics = messages.map(([, text]) => text);
                const labels = (d, name) => fieldLabels(d, name).map((f) => `${f.label} · ${f.source}`);
                const impact = (card) => `${card.members.filter(differs).length} ${t.of} ${card.members.length}`;
                const marker = (item) => differs(item) ? "→" : "=";
                const tabs = pair(wide ? t.title : agentsLabel(), `Tab ${t.sections}`, w);
                const enlarge = () => [
                    cut(width >= 128 && H >= 46 ? t.limit : t.enlarge),
                ];
                const pager = "PgUp/PgDn";
                const moveHint = wide ? `↑↓ ${t.move}  ` : "↑↓ ";
                const reviewMove = restoring ||
                    (dialog === "member" && editor && editor.members.length > 1)
                    ? moveHint
                    : "";
                const bar = "─".repeat(w);
                function queryBar(value, placeholder) {
                    if (!value)
                        return pair(`⌕ ${ellipsize(placeholder, w - 5)}`, "/", w);
                    let result = "", available = w - 4;
                    if (measure(value) <= available)
                        result = value;
                    else {
                        for (const c of Array.from(graphemes.segment(value)).reverse()) {
                            if (measure(result) + cells(c.segment) >= available)
                                break;
                            result = c.segment + result;
                        }
                        result = "…" + result;
                    }
                    return `⌕ ${result}▏`;
                }
                function footer(body, foot) {
                    const n = Math.max(0, h - foot.length);
                    return [
                        ...body.slice(0, n),
                        ...Array(Math.max(0, n - body.length)).fill(""),
                        ...foot.slice(-h),
                    ];
                }
                function viewport(head, body, index, hint, force = false, memberKeys, focusEnd = index + 1) {
                    const room = Math.max(1, h - head.length - 1 - Number(memberKeys !== undefined));
                    // Keep the previous window until the action or its explanation crosses an edge.
                    const card = editor && !dialog && !settings;
                    const previous = card ? cardTop : dialogTop;
                    const cursor = Math.max(0, Math.min(index, body.length - room, Math.max(previous, focusEnd - room)));
                    if (!page) {
                        if (card)
                            cardTop = cursor;
                        else
                            dialogTop = cursor;
                    }
                    const top = page
                        ? Math.min((page - 1) * room, Math.max(0, body.length - room))
                        : cursor;
                    total =
                        body.length > room || force
                            ? Math.max(1, Math.ceil(body.length / room))
                            : 0;
                    const rows = [
                        ...head,
                        ...body.slice(top, top + room),
                    ];
                    if (total) {
                        const range = `${top + 1}–${Math.min(body.length, top + room)}/${body.length} ${pager}`;
                        if (head.at(-1) === bar)
                            rows[head.length - 1] = line([
                                part(bar.slice(measure(range)), "edge"),
                                part(range, "sub"),
                            ]);
                        else
                            hint = pair(ellipsize(hint, w - measure(pager) - 1), pager, w);
                    }
                    if (page)
                        hint = `Enter ${t.focus}  ${t.back}`;
                    hidden =
                        !!page ||
                            index < top ||
                            index >= top + room ||
                            head.length >= h - 1;
                    return footer(rows, memberKeys !== undefined ? [memberKeys, hint] : [hint]);
                }
                // Only a single complete frame can authorize its action. Detail pages are optional.
                function decision(summary, hint) {
                    if (summary.length >= h ||
                        summary.some((text) => measure(text) > w) ||
                        measure(hint) > w)
                        return enlarge();
                    confirmed = true;
                    return footer(summary, [hint]);
                }
                function review(summary, sections, fits = true, unchanged) {
                    const pages = [];
                    const disclosure = unchanged?.count
                        ? [
                            `F2 ${showUnchanged ? "▾" : "▸"} ${t.unchanged} · ${unchanged.count}`,
                        ]
                        : [];
                    const capacity = h - 1 - disclosure.length;
                    let valid = true, separate = false;
                    for (const [index, section] of sections.entries()) {
                        const { label, value, diagnostic } = section;
                        // An unreadable diagnostic path must not suppress the cause on a blocked frame.
                        const title = exactRows(...label.split("\n")), text = exactRows(value) ??
                            (diagnostic && !fits ? lines(value) : undefined);
                        if (!title || !text || title.length >= capacity) {
                            valid = false;
                            break;
                        }
                        // Validate even folded rows before authorizing a summary.
                        if (unchanged?.count && !showUnchanged && index >= unchanged.start)
                            continue;
                        const step = capacity - title.length;
                        if (text.length > step) {
                            separate = true;
                            for (let i = 0; i < text.length; i += step)
                                pages.push([...title, ...text.slice(i, i + step)]);
                            continue;
                        }
                        const last = pages.at(-1);
                        const block = [...title, ...text];
                        if (!separate &&
                            last &&
                            last.length + block.length <= capacity &&
                            last.length < capacity - 1)
                            last.push(...block);
                        else
                            pages.push(block);
                        separate = false;
                    }
                    total = pages.length;
                    if (!valid || !total)
                        return enlarge();
                    if (page) {
                        page = Math.min(page, total);
                        hidden = true;
                        return footer(pages[page - 1] ?? [], [
                            ...disclosure,
                            `Enter ${t.summary}  ${t.back}  ${pager} ${page}/${total}`.replace(`  ${t.back}  `, w < 40 ? "  " : `  ${t.back}  `),
                        ]);
                    }
                    const intent = restoring || dialog === "member" ? t.select : t.save.split(" ")[0];
                    if (!fits) {
                        if (dialog === "save")
                            shownStatus = status;
                        return footer([...enlarge(), ...summary], [pager]);
                    }
                    const action = `${reviewMove}Enter ${intent}`;
                    const hint = measure(`${action}  ${t.back} ${pager}`) <= w
                        ? `${action}  ${t.back}`
                        : `${action} Esc`;
                    return decision(summary, pair(hint, pager, w));
                }
                function memberData(card, m) {
                    const overrides = fields.flatMap((k) => {
                        const value = m.assignment[k] ?? m.before[k];
                        if (value === undefined)
                            return [];
                        const remove = m.assignment[k] === undefined;
                        const action = card.scope === "project"
                            ? remove
                                ? t.removeProjectOverride
                                : t.projectOverride
                            : remove
                                ? t.resetField
                                : t.inScope;
                        return [
                            {
                                label: `${action} · ${fieldName(k)}`,
                                value: `${action} · ${fieldName(k)}: ${value}`,
                            },
                        ];
                    });
                    const byField = fieldLabels(m.proposed, card.name, m.differences).map(({ key, label, source, mark }) => {
                        const before = fieldLabels(m.current, card.name).find((f) => f.key === key);
                        return [
                            ...(before &&
                                (before.label !== label || before.source !== source)
                                ? [`${t.current} · ${before.label} · ${before.source}`]
                                : []),
                            `${t.forecast} · ${label}${mark} · ${source}`,
                        ];
                    });
                    return { changes: byField.flat(), byField, overrides };
                }
                function saveView(card) {
                    const shared = card.scope === "project";
                    const name = identity(card), scope = scopeName(card.scope), count = card.members.length ? impact(card) : "";
                    const selected = fieldLabels(card.proposed, card.group);
                    const [model, level] = selected;
                    const result = `${model.value} · ${level.value}`;
                    const changes = fields.flatMap((k) => {
                        const value = card.assignment[k], before = card.before[k];
                        if (value === before)
                            return [];
                        return [
                            {
                                label: `${t.inScope} · ${fieldName(k)}`,
                                value: value === undefined
                                    ? `${t.resetField}: ${before}`
                                    : display(value),
                            },
                        ];
                    });
                    const masked = selected.filter((f) => {
                        const k = f.key;
                        return (card.assignment[k] !== card.before[k] &&
                            ((v2 && card.proposed[k].preset !== null) ||
                                (card.scope !== "session" &&
                                    card.proposed[k].scope === "session") ||
                                (shared && card.proposed[k].scope === "personal")));
                    });
                    const effects = [
                        ...sessionMasks(card),
                        ...(masked.some((f) => card.proposed[f.key].scope === "personal" &&
                            !card.proposed[f.key].preset)
                            ? [t.override]
                            : []),
                        ...(card.importsProject ? [t.importsProject] : []),
                    ];
                    const address = shared ? exactRows(sharedFile(card)) : [];
                    if (!address)
                        return enlarge();
                    const consequences = card.scope === "session"
                        ? [scope, t.sessionHint]
                        : shared
                            ? [scope, ...address, ...(session?.git ? [t.publish] : [])]
                            : [`${scope} · ${t.allSessions}`];
                    const heading = exactRows(name, ...(v2 && card.activePreset ? [permanent(card.activePreset)] : []));
                    if (!heading)
                        return enlarge();
                    const header = [
                        ...lines(...info),
                        ...heading,
                        ...lines(...consequences, ...effects),
                    ];
                    if (!v2 && card.activePreset) {
                        const members = card.members.flatMap((m) => fields
                            .filter((k) => m.assignment[k] !== m.before[k])
                            .map((k) => `${m.role} · ${fieldName(k)}: ${display(m.assignment[k])}`));
                        const rows = exactRows(...ordinaryNotice(card), ...changes.map((c) => `${c.label}: ${c.value}`), ...members);
                        return rows
                            ? decision([...header, ...rows, `› ${t.save}`], `Enter ${t.save}  Esc`)
                            : enlarge();
                    }
                    const sections = [
                        { label: card.members.length ? t.group : t.card, value: card.name },
                    ];
                    if (status && lines(...info).length > h - 2) {
                        // The first rows explain the failure. Keep the whole address pageable.
                        for (const value of info)
                            sections.push({ label: t.save, value, diagnostic: true });
                    }
                    for (const change of changes)
                        sections.push({
                            label: `${ellipsize(name, 20)} · ${change.label}`,
                            value: change.value,
                        });
                    for (const f of selected)
                        sections.push({
                            label: `${ellipsize(name, 22)} · ${t.forecast} · ${fieldName(f.key)}`,
                            value: `${f.label} · ${f.source}`,
                        });
                    const changed = [], stable = [];
                    for (const member of card.members) {
                        if (unchangedDetail(member))
                            stable.push(member);
                        else
                            changed.push(member);
                    }
                    const unchanged = { start: 0, count: stable.length };
                    const roster = [...changed, ...stable].map((m, i) => {
                        if (i === changed.length)
                            unchanged.start = sections.length;
                        const id = `${t.card} ${i + 1}/${card.members.length}`;
                        const { byField, overrides } = memberData(card, m);
                        sections.push({ label: id, value: m.role });
                        for (const [i, texts] of byField.entries()) {
                            sections.push({
                                label: `${id} · ${fieldName(i ? "thinking" : "model")}`,
                                value: texts.join(" → "),
                            });
                        }
                        for (const entry of overrides)
                            sections.push({
                                label: `${id} · ${entry.label}`,
                                value: entry.value,
                            });
                        const row = `${marker(m)} ${m.role}`;
                        const exceptions = fieldLabels(m.proposed, card.name).flatMap((f) => {
                            const k = f.key, d = m.proposed[k], base = card.proposed[k];
                            const old = m.before[k], value = m.assignment[k];
                            const removal = old !== undefined && value === undefined;
                            if (d.scope === base.scope &&
                                d.source === base.source &&
                                d.value === base.value &&
                                !old &&
                                !value)
                                return [];
                            const assigned = removal
                                ? `−${fieldName(k)}: ${old}`
                                : value && d.scope !== card.scope
                                    ? `${fieldName(k)}: ${value}`
                                    : "";
                            const areaScope = assigned ? card.scope : d.scope;
                            const area = areaScope ? t[areaScope] : t.unset;
                            return [
                                {
                                    area,
                                    assigned,
                                    label: `${fieldName(k)}: ${f.value}${d.source.endsWith("-pi") ? " · Pi" : ""}`,
                                    source: f.source,
                                },
                            ];
                        });
                        const summary = [
                            row,
                            ...exceptions.map((e) => e.assigned
                                ? `${e.area} · ${e.assigned} · ${e.label} · ${e.source}`
                                : `${e.source} · ${e.label}`),
                        ].join(" · ");
                        const same = exceptions.length &&
                            exceptions.every((e) => e.area === exceptions[0]?.area &&
                                !e.assigned &&
                                e.source.endsWith(t.role));
                        const compact = same
                            ? [
                                row,
                                exceptions[0]?.area,
                                ...exceptions.map((e) => e.label),
                            ].join(" · ")
                            : summary;
                        return { summary, compact };
                    });
                    const members = exactRows(...roster.map((m) => m.summary));
                    if (!members)
                        return enlarge();
                    const command = `› ${t.save}`;
                    const resultRows = exactRows(...(count
                        ? [`${wide ? t.willChange : t.launchImpact} ${count}`]
                        : []), `${t.savedLaunch}: ${result}`, ...selected.map((f) => `${fieldName(f.key)} · ${f.source}`), ...changes.map((c) => `${c.label}: ${c.value}`));
                    if (!resultRows)
                        return enlarge();
                    const full = [...header, ...resultRows, ...members, command];
                    if (full.length < h)
                        return review(full, sections, true, unchanged);
                    const compactHeading = exactRows(`${card.name}${count ? ` · ${wide ? "" : t.launchImpact + " "}${count}` : ""}`, ...(v2 && card.activePreset ? [permanent(card.activePreset)] : []));
                    const compactMembers = exactRows(...roster.map((m) => m.compact));
                    if (!compactHeading || !compactMembers)
                        return enlarge();
                    const core = lines(...info, ...consequences, ...effects);
                    const extras = changes
                        .filter((c) => (v2 && card.activePreset) ||
                        c.value.startsWith(t.resetField) ||
                        c.value === t.follow ||
                        masked.length)
                        .map((c) => `${c.label}: ${c.value}`);
                    const summary = exactRows(selected
                        .map((f) => {
                        const assigned = card.assignment[f.key];
                        return assigned !== undefined &&
                            assigned !== card.before[f.key] &&
                            assigned === f.value
                            ? `→${f.value}`
                            : f.value;
                    })
                        .join(" · "), ...extras, ...selected.flatMap(({ key, source }) => {
                        const before = card.current[key], next = card.proposed[key];
                        const changedOwner = before.value === next.value &&
                            (before.scope !== next.scope || before.source !== next.source);
                        const covered = next.scope === "session" ||
                            (shared && next.scope === "personal");
                        return card.scope === "session" ||
                            !card.members.length ||
                            changedOwner ||
                            covered
                            ? [`${fieldName(key)} · ${source}`]
                            : [];
                    }));
                    if (!summary)
                        return enlarge();
                    const brief = [
                        ...compactHeading,
                        ...summary,
                        ...core,
                        ...compactMembers,
                        command,
                    ];
                    if (brief.length < h)
                        return review(brief, sections, true, unchanged);
                    if (v2 && card.activePreset)
                        return enlarge();
                    const short = [
                        ...core,
                        pair(ellipsize(name, w - measure(count) - 1), count, w),
                        cut(result),
                    ];
                    return review(short, sections, false);
                }
                function memberView(card) {
                    const m = card.members[choice], next = forecast?.members[choice];
                    if (!m)
                        return [];
                    const label = removed(m) ? t.undo : t.resetField;
                    const title = `› ${label} · ${m.role}`;
                    if (retryRefresh)
                        return viewport([cut(title)], lines(...diagnostics), 0, `${reviewMove}${t.back}`);
                    if (!next)
                        return [
                            cut(identity(card)),
                            scopeName(card.scope),
                            ...lines(title),
                        ];
                    if (resetDenied(card, choice, forecast))
                        return viewport([cut(title), scopeName(card.scope), bar], lines(...warning(next.proposed, true), ...labels(next.proposed, card.name)), 0, `${reviewMove}${t.back}`);
                    if (!v2 && card.activePreset) {
                        const rows = exactRows(title, scopeName(card.scope), ...ordinaryNotice(card), ...fields.map((k) => `${fieldName(k)}: ${display(next.assignment[k])}`));
                        return rows
                            ? decision(rows, `${reviewMove}Enter ${t.select}  ${t.back}`)
                            : enlarge();
                    }
                    const after = next.proposed;
                    const id = `${t.card} ${choice + 1}/${card.members.length}`;
                    const sections = [
                        { label: id, value: m.role },
                        ...fieldLabels(after, card.name).map((f) => ({
                            label: `${id} · ${fieldName(f.key)}`,
                            value: f.value,
                        })),
                        ...fieldLabels(after, card.name).map((f) => ({
                            label: `${id} · ${fieldName(f.key)}`,
                            value: f.source,
                        })),
                        ...warning(after, true)
                            .flatMap((x) => x.startsWith(t.supported)
                            ? [t.supported, x.slice(t.supported.length + 2)]
                            : [x])
                            .map((value) => ({ label: id, value })),
                    ];
                    const full = exactRows(title, scopeName(card.scope), ...labels(after, card.name), ...warning(after, true));
                    if (!full)
                        return enlarge();
                    const long = full.length >= h;
                    return review(long
                        ? [
                            cut(title),
                            scopeName(card.scope),
                            ...warning(after, false).map((x) => cut(x)),
                        ]
                        : full, sections, !long);
                }
                function choices(head, items, at, hint, guard = false) {
                    const body = items.map((s, i) => option(s, i === at));
                    if (guard) {
                        return decision(lines(...head, ...body), hint);
                    }
                    // Keep all commands together; oversized diagnostics continue on detail pages.
                    const pinned = head.slice(0, h - body.length - 1);
                    return viewport(pinned, body.concat(head.slice(pinned.length)), at, hint);
                }
                const selectHint = wide
                    ? `${moveHint}Enter ${t.select}  ${t.back}`
                    : t.pick;
                function configureView() {
                    const settingsTitle = t.settings.slice(4);
                    const hint = selectHint;
                    if (settings === "menu") {
                        const scope = editor?.scope ?? presets?.singleScope;
                        if (scope)
                            return viewport([settingsTitle, bar], [
                                option("Language / Язык", setting === 0),
                                option(t.whereTitle, setting === 1),
                                `  ${scopeName(scope)}`,
                            ], setting, hint);
                        const action = (name, i) => line([
                            part(option(name, i === setting), i === setting ? "accent" : "ink", i === setting),
                        ], i === setting ? "focus" : "bg");
                        return [
                            line([part(`${t.sections} · ${settingsTitle}`, "accent", true)]),
                            line([part(bar, "edge")]),
                            action(agentsLabel(), 0),
                            ...(hasLibrary() ? [action(t.presets, 1)] : []),
                            ...(hasLibrary() && v2 ? [action(t.allModel, 2)] : []),
                            line([part(settingsTitle, "accent")]),
                            action("Language / Язык", languageIndex()),
                            ...(retryRules()
                                ? [
                                    action(t.recheckRules, languageIndex() + 1),
                                    line([part(`  ${t.reloadSettings}`, "sub")]),
                                ]
                                : []),
                            ...(busy ? [] : [listKeys(hint)]),
                        ];
                    }
                    const items = modes.map((m) => (profile?.mode === m ? "✓ " : "") + modeName(m));
                    const notice = languageNotice || (!profile?.save ? t.languageRead : "");
                    const next = modes[languageChoice];
                    const head = [
                        settingsTitle,
                        bar,
                        "Language / Язык",
                        ...(profile && next
                            ? [`${modeName(profile.mode)} → ${modeName(next)}`]
                            : []),
                        ...wrapNotice(t.profile, w),
                        ...wrapNotice(notice || t.autoHint, w),
                    ];
                    return choices(head, items, languageChoice, profile?.save ? hint : `↑↓  ${t.back}`, true);
                }
                function pickerView(card, field) {
                    const values = options(card, field);
                    const model = field === "model";
                    const issue = model && values.length > 0 && pickerIssue(card, values[choice]);
                    const title = model ? t.chooseModelTitle : "Thinking";
                    const receipt = [
                        ...(card.activePreset
                            ? v2
                                ? [permanent(card.activePreset)]
                                : [t.presetProtocol, t.ordinary]
                            : []),
                        ...(parent ? lines(...info) : []),
                    ];
                    const head = [
                        `${ellipsize(card.name, w - measure(title) - 3)} · ${title}`,
                        ...(model ? [queryBar(modelQuery, t.searchModel)] : []),
                        scopeName(card.scope),
                        ...(!model
                            ? [cut(`${t.levels} ${card.proposed.model.value ?? t.unknown}`)]
                            : []),
                        ...wrapNotice(audience(card.scope), w),
                    ];
                    const receiptStart = head.length;
                    if (!model && card.proposed.reason === errors.incompatible[0]) {
                        const conflict = fieldLabels(card.proposed, card.group)[1];
                        head.push(...lines(`${conflict.value} · ${conflict.source}`, `${t.supported}: ${card.levels.join(", ")}`));
                    }
                    const disabled = issue || unavailable(card, field, values[choice]);
                    const foot = `${disabled ? "↑↓" : !forecast && values.length ? t.busy : `↑↓ ${wide ? `${t.move}  ` : ""}Enter ${values.length ? t.select : t.clear}`}  ${model && modelQuery ? `Esc ${t.clear}` : t.back}`;
                    const source = inherited?.proposed[field];
                    const inherit = source?.source.startsWith("group") && !card.members.length
                        ? model
                            ? t.groupModel
                            : t.groupThinking
                        : source?.scope === "project" && card.members.length
                            ? model
                                ? t.projectModel
                                : t.projectThinking
                            : model
                                ? t.removeModel
                                : t.removeThinking;
                    const body = [];
                    let index = 0;
                    let focusEnd;
                    let required = 1;
                    values.forEach((v, i) => {
                        const start = body.length;
                        if (i === choice)
                            index = start;
                        const keepVisible = () => {
                            required = Math.max(required, body.length - start);
                            if (i === choice)
                                focusEnd = body.length;
                        };
                        const problem = model ? pickerIssue(card, v, i) : undefined;
                        const missing = i === 0 && unavailable(card, field, v);
                        const placeholder = missing ||
                            (problem &&
                                !modelQuery &&
                                i === 0 &&
                                v === card.assignment[field]);
                        const label = option(placeholder
                            ? t.choiceUnavailable
                            : v === undefined
                                ? inherit
                                : v === "pi"
                                    ? model
                                        ? t.piModel
                                        : t.piThinking
                                    : v, choice === i, card.assignment[field] === v && !placeholder && !problem);
                        if (v === "pi" || v === undefined)
                            body.push(...wrapNotice(label.slice(2), w - 2).map((text, row) => prefix(row === 0 && choice === i) + text));
                        else
                            body.push(...lines(label));
                        if (placeholder && v && v !== "pi")
                            body.push(...lines(`  ${v}`));
                        // Keep the full label in view unless the ID itself needs paging.
                        if (body.length - start <= h - head.length - 2)
                            keepVisible();
                        if (problem) {
                            const message = card.members.length &&
                                (v === undefined || v === "pi") &&
                                problem.restriction?.kind === "modelDenied"
                                ? restrictionLabel(t, problem.restriction, true)
                                : warning(problem, false).join(" ");
                            body.push(...wrapNotice(message, w - 2).map((s) => "  " + s));
                        }
                        if (v === undefined && inherited && (v2 || !card.activePreset)) {
                            const f = fieldLabels(inherited.proposed, card.group)[model ? 0 : 1];
                            body.push(...lines(`  ${f.label} · ${f.source}`));
                        }
                        if (problem || v === undefined)
                            keepVisible();
                        if (missing || problem)
                            return;
                        if (v === "pi" || v === "off")
                            body.push(...wrapNotice(v === "pi" ? t.piHint : t.offHint, w - 2).map((text) => `  ${text}`));
                        if (v === "pi" || v === "off")
                            keepVisible();
                        const outcome = v && pickerOutcomes.get(v);
                        if (outcome &&
                            (v2 || !card.activePreset) &&
                            outcome[field].scope !== card.scope) {
                            const f = fieldLabels(outcome, card.group)[model ? 0 : 1];
                            const result = wrapNotice(`${f.label} · ${f.source}`, w - 2);
                            // Only the selected option, not preceding options or a receipt,
                            // competes with the outcome for space above the keyboard hint.
                            const room = h - head.length - (body.length - start) - 2;
                            if (result.length > room) {
                                const suffix = outcome[field].source.endsWith("-pi")
                                    ? " · Pi"
                                    : "";
                                const owner = f.source.slice(0, f.source.length - suffix.length);
                                if (v === "off")
                                    body.push(`  ${f.label}`);
                                body.push(`  ${ellipsize(owner, w - 2, suffix)}`);
                                keepVisible();
                            }
                            body.push(...result.map((text) => `  ${text}`));
                            if (result.length <= room)
                                keepVisible();
                        }
                    });
                    if (!values.length)
                        body.push(t.noMatch, `› ${t.clearSearch}`);
                    // Use one header size for the whole picker. Move receipts and long
                    // diagnostics to the pageable body before sacrificing search or scope.
                    const overflow = head.splice(h - 3);
                    if (head.length + receipt.length + required + 2 <= h)
                        head.splice(receiptStart, 0, ...receipt);
                    else
                        overflow.push(...receipt);
                    body.unshift(...overflow);
                    index += overflow.length;
                    if (focusEnd !== undefined)
                        focusEnd += overflow.length;
                    return viewport([...head, bar], body, index, foot, false, undefined, focusEnd);
                }
                function cardView(card) {
                    const title = identity(card), scope = scopeName(card.scope);
                    const hint = `↑↓ ${wide ? `${t.move}  ` : ""}Enter ${focus === "m" || focus === "t" ? t.edit : t.select}  ${t.back}`;
                    if (dialog === "scope") {
                        const body = [];
                        let index = 0;
                        for (const [i, target] of scopes.entries()) {
                            const name = scopeName(target);
                            if (choice === i)
                                index = body.length;
                            body.push(pair(option(name, i === choice), name === scope ? "✓" : "", w), ...wrapNotice(target === "session"
                                ? t.sessionHint
                                : target === "project"
                                    ? session?.git
                                        ? t.sharedHint
                                        : t.projectHint
                                    : t.personalHint, w - 2).map((text) => `  ${text}`));
                        }
                        return viewport([t.whereTitle, bar, t.summaryScope], body, index, selectHint);
                    }
                    if (dialog === "navigate") {
                        const role = card.members[Number(focus)]?.role ?? "";
                        const question = t.beforeMember.replace("{agent}", () => role);
                        // Word wrapping can consume spaces inside a launch ID. Check the visible text, not just its width.
                        const prompt = /\s/u.test(role)
                            ? exactRows(question)
                            : wrapNotice(question, w);
                        if (!prompt?.join("").endsWith(`${role}?`))
                            return enlarge();
                        const disabled = !card.canSave || !!stale;
                        const blocked = card.members.find((m) => m.proposed.reason);
                        const reason = blocked?.proposed ?? card.assignmentIssue ?? card.proposed;
                        const items = [t.stay, t.saveSwitch, t.discard];
                        let explanation = stale
                            ? lines(t[stale])
                            : lines(...warning(reason, true));
                        if (blocked && !stale) {
                            const pair = `${blocked.role} · ${blocked.proposed.model.value ?? t.unknown} · ${blocked.proposed.thinking.value ?? t.unknown}`;
                            explanation = [...wrap(pair, w, true), ...explanation];
                        }
                        const blockedChoice = choice === 1 && disabled;
                        let hint = blockedChoice ? `${moveHint}${t.back}` : selectHint;
                        if (disabled &&
                            lines(scope, ...prompt, ...items.map((s) => `  ${s}`)).length +
                                explanation.length >=
                                h) {
                            const capacity = h - 1;
                            total = Math.ceil(explanation.length / capacity);
                            if (page) {
                                hidden = true;
                                const start = (page - 1) * capacity;
                                return footer(explanation.slice(start, start + capacity), [
                                    `Enter ${t.focus}  ${pager} ${page}/${total}`,
                                ]);
                            }
                            explanation = lines(stale ? t[stale] : (warning(reason, false)[0] ?? ""));
                            hint = pair(ellipsize(hint, w - measure(pager) - 1), pager, w);
                        }
                        return choices([scope, ...prompt, ...explanation], items, choice, hint, true);
                    }
                    if (dialog === "exit" || dialog === "switch") {
                        const switching = dialog === "switch";
                        const head = [switching ? t.whereTitle : t.exitQuestion, bar];
                        const message = switching
                            ? t.lost
                                .replace("{from}", scope)
                                .replace("{to}", scopeName(nextScope))
                            : t.exitHint;
                        const notice = wrapNotice(message, w);
                        const view = choices([...head, ...notice], [t.stay, switching ? t.discard : t.exit], choice, selectHint, true);
                        if (switching && confirmed)
                            for (const [i, text] of notice.entries())
                                view[head.length + i] = line([part(text, "warn")]);
                        return view;
                    }
                    if (dialog === "defaults") {
                        const denied = defaultIssue(forecast ?? card);
                        const restriction = (issue) => issue?.restriction
                            ? wrapNotice(restrictionLabel(t, issue.restriction, true), w)
                            : [];
                        const reason = restriction(denied);
                        const items = [
                            `${t.resetField} · ${t.model}`,
                            `${t.resetField} · Thinking`,
                            t.resetBoth,
                            `${t.follow} · ${t.model}`,
                            `${t.follow} · Thinking`,
                            ...(card.members.length ? [t.member] : []),
                        ];
                        const slots = Math.min(h - 3 - items.length, Math.max(restriction(card.modelIssues.get(undefined)).length, restriction(card.modelIssues.get("pi")).length, restriction(defaultNotice).length));
                        while (reason.length < slots)
                            reason.push("");
                        return choices([
                            cut(title),
                            t.defaults,
                            ...reason,
                            ...(retryRefresh ? lines(...diagnostics) : []),
                        ], items, choice, denied || (retryRefresh && choice !== 5) ? t.back : selectHint);
                    }
                    if (dialog === "member")
                        return memberView(card);
                    if (dialog === "save")
                        return saveView(card);
                    if (dialog)
                        return pickerView(card, dialog);
                    const body = [];
                    let at = 0;
                    let focusEnd;
                    const add = (action, text) => {
                        if (focus === action)
                            at = body.length;
                        body.push(...lines(option(text, focus === action)));
                    };
                    let resetBlocked = false;
                    const notices = lines(...ordinaryNotice(card), ...diagnostics);
                    const badge = card.changed
                        ? wide
                            ? `${t.draft}   ${t.settings}`
                            : t.draft
                        : t.settings;
                    const head = [
                        pair(ellipsize(title, w - measure(badge) - 1), badge, w),
                        bar,
                    ];
                    if (measure(t.to + scope) + 3 <= w)
                        add("p", pair(t.to, scope, w - 2));
                    else {
                        add("p", t.to);
                        body.push(`  ${scope}`);
                    }
                    body.push(...wrapNotice(audience(card.scope), w));
                    if (!retryRefresh) {
                        const affected = card.members.length
                            ? card.members
                            : [
                                {
                                    role: card.name,
                                    current: card.current,
                                    proposed: card.proposed,
                                },
                            ];
                        const warnings = [];
                        const remedies = new Set();
                        function warn(label, issue) {
                            const [notice, ...details] = warning(issue, true);
                            warnings.push(`${label} · ${notice}`);
                            if (!card.canSave)
                                for (const detail of details)
                                    remedies.add(detail);
                        }
                        if (card.members.length &&
                            card.proposed.restriction &&
                            !card.assignmentIssue)
                            warn(`${card.changed ? t.draft + " · " : ""}${title}`, card.proposed);
                        for (const row of affected) {
                            const current = row.current.restriction;
                            if (current)
                                warn(`${card.changed ? t.current + " · " : ""}${row.role}`, row.current);
                            const draft = row.proposed.restriction;
                            if (card.changed &&
                                draft &&
                                (card.members.length > 0 || !card.assignmentIssue) &&
                                (!current ||
                                    row.current.model.value !== row.proposed.model.value))
                                warn(`${t.draft} · ${row.role}`, row.proposed);
                        }
                        if (card.assignmentIssue?.restriction) {
                            warnings.push(`${t.draft} · ${card.name} · ${restrictionLabel(t, card.assignmentIssue.restriction, true)}`);
                            remedies.add(t.chooseModel);
                        }
                        for (const text of [...warnings, ...remedies])
                            appendLines(body, wrapNotice(text, w));
                    }
                    // A failed refresh leaves only navigation context, not a verified launch.
                    if (retryRefresh) {
                        add("m", t.model);
                        add("t", "Thinking");
                    }
                    else if (!v2 && card.activePreset) {
                        for (const k of fields)
                            add(k === "model" ? "m" : "t", `${fieldName(k)}: ${card.assignment[k] === undefined ? "—" : display(card.assignment[k])}`);
                    }
                    else {
                        const after = card.changed ? t.forecast : t.selection;
                        const cell = Math.floor((w - 14) / 2);
                        const row = (name, a, b) => pad(name, 14) + pad(a, cell) + b;
                        body.push(wide
                            ? row("", t.current, after)
                            : cut(`  ${t.current} → ${after}`));
                        const before = fieldLabels(card.current, card.group);
                        fieldLabels(card.proposed, card.group).forEach((f, i) => {
                            const key = i ? "t" : "m", a = before[i] ?? before[0];
                            const field = fieldName(f.key);
                            if (wide && measure(a.value) < cell && measure(f.value) <= cell) {
                                if (focus === key)
                                    at = body.length;
                                body.push(row(option(field, focus === key), a.value, f.value));
                                const l = wrap(a.source, cell - 1), r = wrap(f.source, cell);
                                for (let j = 0; j < Math.max(l.length, r.length); j++)
                                    body.push(row("", l[j] ?? "", r[j] ?? ""));
                            }
                            else {
                                const delta = (x, y) => x === y ? y : `${x} → ${y}`;
                                const value = delta(a.value, f.value);
                                add(key, measure(field + value) + 3 <= w
                                    ? pair(field, value, w - 2)
                                    : field);
                                if (measure(field + value) + 3 > w)
                                    body.push(...lines(value));
                                body.push(...lines(`  ${delta(a.source, f.source)}`));
                            }
                            if (card.assignment[f.key] !== card.before[f.key] &&
                                (card.assignment[f.key] === undefined ||
                                    card.proposed[f.key].scope !== card.scope ||
                                    card.assignment[f.key] === "pi"))
                                body.push(...lines(`${t.inScope}: ${display(card.assignment[f.key])}${card.assignment[f.key] === undefined ? " · " + display(card.before[f.key]) : ""}`));
                        });
                    }
                    const problem = card.assignmentIssue ?? card.proposed;
                    const blocked = card.members.find((m) => m.proposed.reason);
                    const reason = blocked?.proposed ?? problem;
                    let explanation = [];
                    let inlineReason;
                    const addIssue = (issue) => {
                        if (issue.restriction) {
                            if (issue === reason) {
                                explanation = wrapNotice(`${card.changed ? t.draft : t.current} · ${restrictionLabel(t, issue.restriction, true)}`, w);
                                if (issue.restriction.kind === "unverifiedModel")
                                    explanation.push(...lines(...warning(issue, true).slice(1)));
                            }
                            return;
                        }
                        if (card.activePreset &&
                            card.scope === "session" &&
                            "model" in issue &&
                            issue.reason === errors.incompatible[0])
                            body.push(...lines(`${issue.model.value} · ${issue.thinking.value}`));
                        const message = lines(...warning(issue, true).flatMap((x) => !wide && x.startsWith(t.supported)
                            ? [t.supported, x.slice(t.supported.length + 2)]
                            : [x]));
                        if (issue === reason) {
                            inlineReason = body.length;
                            explanation = message;
                        }
                        body.push(...message);
                    };
                    if (!retryRefresh)
                        addIssue(problem);
                    if (card.changed)
                        body.push(...sessionMasks(card).flatMap((message) => wrapNotice(message, w)));
                    if (card.changed && (v2 || !card.activePreset))
                        body.push(...lines(card.members.length
                            ? `${wide ? t.groupImpact : t.launchImpact} ${impact(card)}`
                            : `${t.savedLaunch}: ${card.proposed.model.value ?? t.unknown} · ${card.proposed.thinking.value ?? t.unknown}`));
                    card.members.forEach((m, i) => {
                        if (retryRefresh)
                            add(i, m.role);
                        else if (!v2 && card.activePreset) {
                            add(i, m.role);
                            body.push(...lines(...memberData(card, m).overrides.map((x) => x.value)));
                            addIssue(m.proposed);
                        }
                        else {
                            const data = memberData(card, m);
                            add(i, `${m.role} · ${marker(m)}${differs(m) ? "" : " " + t.unchanged}`);
                            body.push(...lines(...data.changes, ...data.overrides.map((x) => x.value)));
                            addIssue(m.proposed);
                        }
                        if (hasOverride(m)) {
                            const label = `${removed(m) ? t.undo : t.removeIndividual} · ${m.role}`;
                            add(`reset:${i}`, retryRefresh ? ellipsize(label, w - 2) : label);
                            const issue = retryRefresh ? undefined : resetDenied(card, i);
                            if (retryRefresh && notices.length <= 2)
                                body.push(...notices);
                            else if (issue)
                                body.push(...wrapNotice(restrictionLabel(t, issue, true), w));
                            if (focus === `reset:${i}` && (issue || retryRefresh)) {
                                resetBlocked = true;
                                focusEnd = body.length;
                            }
                        }
                    });
                    add("defaults", t.defaults);
                    if (retryRefresh && busy) {
                        if (focus === "s")
                            at = body.length;
                    }
                    else
                        add("s", retryRefresh && !stale ? t.retryRead : t.save);
                    if (!card.changed && !retryRefresh) {
                        body.push(t.noChanges);
                        if (focus === "s")
                            focusEnd = body.length;
                    }
                    add("back", t.return);
                    if (card.scope === "project")
                        body.push(...lines(sharedFile(card)));
                    // Keep a refusal next to the actions even when the affected member
                    // is far above the viewport. Full details remain pageable.
                    const disabled = retryRefresh || !card.canSave || stale;
                    const pinned = [];
                    if (disabled &&
                        !retryRefresh &&
                        (stale || reason.reason) &&
                        !page &&
                        body.length +
                            head.length +
                            notices.length +
                            Number(!!card.members.length) >=
                            h) {
                        pinned.push(scope);
                        const proposed = stale
                            ? card.proposed
                            : (blocked?.proposed ?? card.proposed);
                        if (!stale && blocked)
                            pinned.push(cut(blocked.role));
                        pinned.push(cut(proposed.model.value ?? t.unknown, ` · ${proposed.thinking.value ?? t.unknown}`));
                        if (stale)
                            pinned.push(...fields
                                .filter((k) => card.before[k] !== card.assignment[k])
                                .map((k) => cut(`${fieldName(k)}: ${display(card.assignment[k])}`)));
                        else if (!notices.includes(explanation[0] ?? ""))
                            pinned.push(...explanation);
                    }
                    const room = Math.max(0, h - head.length - 4);
                    // A fully pinned refusal replaces its own inline copy for every action.
                    // On detail pages the complete original body is available in order.
                    if (inlineReason !== undefined &&
                        !stale &&
                        pinned.length &&
                        pinned.length <= room) {
                        body.splice(inlineReason, explanation.length);
                        if (at > inlineReason) {
                            at -= explanation.length;
                            if (focusEnd !== undefined)
                                focusEnd -= explanation.length;
                        }
                    }
                    const intro = [...head, ...pinned.slice(0, room)];
                    const count = Math.max(0, room - pinned.length);
                    intro.push(...notices.slice(0, count));
                    if (notices.length > count) {
                        body.unshift(...notices.slice(count));
                        at += notices.length - count;
                        if (focusEnd !== undefined)
                            focusEnd += notices.length - count;
                    }
                    const memberKeys = typeof focus === "number" && !page
                        ? `← →  ${memberField === "model" ? `[${t.model}]  Thinking` : `${t.model}  [Thinking]`}`
                        : card.members.length && !page
                            ? ""
                            : undefined;
                    const view = viewport(intro, body, at, (focus === "s" && disabled) ||
                        resetBlocked ||
                        (stale === "collision" && typeof focus === "number") ||
                        (retryRefresh && (focus === "m" || focus === "t"))
                        ? t.back
                        : hint, pinned.length > 0, memberKeys, focusEnd);
                    if (retryRefresh && !stale && focus === "s" && !busy)
                        confirmed = !hidden && view.includes(option(t.retryRead, true));
                    if (disabled && (!retryRefresh || stale)) {
                        const active = focus === "s";
                        const index = view.indexOf(option(t.save, active));
                        if (index >= 0)
                            view[index] = line([part(prefix(active), "accent", active), part(t.save, "sub")], active ? "focus" : "bg");
                    }
                    return view;
                }
                function detailsView(d, name, team, marks) {
                    const full = fieldLabels(d, team, marks);
                    const groupChoice = `${t.group}: ${team}`;
                    const who = details
                        ? `${t.card}: ${name}`
                        : option(name, !previewGroup);
                    const more = !details && session?.open && team;
                    const hint = details
                        ? t.back
                        : session?.open
                            ? more
                                ? t.singleKeys
                                : t.editKeys
                            : t.close;
                    const warnings = lines(...warning(d, true));
                    const all = lines(who, ...full.flatMap((f) => [f.label + f.mark, `  ${f.source}`]), ...warnings, ...diagnostics, ...(more ? [option(groupChoice, previewGroup)] : []));
                    if (page)
                        return viewport([], all, 0, t.back, true);
                    const body = measure(who) > w * 4 ? [cut(who)] : lines(who);
                    for (const f of full) {
                        if (wide && measure(f.label + f.source) + 1 <= w)
                            body.push(pair(f.label + f.mark, f.source, w));
                        else
                            body.push(ellipsize(f.label, w, f.mark), ellipsize("  " + f.source.replace(/ · Pi$/, ""), w, f.source.endsWith(" · Pi") ? " · Pi" : ""));
                    }
                    body.push(...(details && h > 7 && body.length + warnings.length >= h
                        ? warnings.slice(0, 1)
                        : warnings), ...lines(...diagnostics));
                    if (more)
                        body.push(cut(option(groupChoice, previewGroup)));
                    if (response.kind === "preview" && response.proposed)
                        body.push(...lines(t.forecast, ...labels(response.proposed, team), ...warning(response.proposed, true)));
                    total =
                        all.length > h - 2 || all.some((x) => measure(x) >= w)
                            ? Math.max(1, Math.ceil(all.length / Math.max(1, h - 1)))
                            : 0;
                    if (body.length < h && (h !== 7 || !warnings.length))
                        return footer([
                            ...(body.length + 1 < h && !details
                                ? body.length + 2 < h
                                    ? [tabs, bar]
                                    : [tabs]
                                : []),
                            ...body,
                        ], [hint]);
                    if (h < 7 && warnings.length) {
                        if (more && previewGroup)
                            return footer([cut(option(groupChoice, true)), ...warnings], [hint]);
                        hidden = !!session?.open && h < 4;
                        return footer([cut(warning(d, false)[0] ?? ""), ...body], [h < 4 ? (details ? t.back : t.dismiss) : hint]);
                    }
                    const compact = lines(...(h === 7 &&
                        !details &&
                        !diagnostics.length &&
                        warnings.length > 0 &&
                        warnings.length < 3
                        ? [tabs]
                        : []), ...diagnostics, ...(more && previewGroup
                        ? [cut(option(groupChoice, true))]
                        : [cut(who)]), `${full[0].value} · ${full[1].label}`, ...warnings);
                    if (h <= 2 || !compact.slice(0, h - 1).some((x) => x.startsWith("›")))
                        hidden = true;
                    if (h <= 7)
                        return [...compact.slice(0, h - 1), hint].slice(-h);
                    return footer(compact, [`${pager}  ${hint}`]);
                }
                const linked = "linkedWorktree" in response && response.linkedWorktree;
                const ruleState = "rulesStatus" in response ? response.rulesStatus : undefined;
                const ruleResult = ruleState === "absent"
                    ? t.rulesAbsent
                    : ruleState === "loaded"
                        ? t.rulesLoaded
                        : "";
                const col = Math.floor((w - 2) * 0.36) + 2, levelWidth = Math.floor((w - 2) * 0.35);
                const columns = (id, a, b) => pad(id, col) + pad(a, levelWidth) + b;
                function recoveryView(issues = [], summary = "", denied = []) {
                    const body = [];
                    const add = (text, tone, indent = "") => {
                        for (const row of wrapNotice(text.replace(/\p{Cc}/gu, "?"), w - indent.length))
                            body.push(line([part(indent + row, tone)]));
                    };
                    const onlyPersonal = "personalNotice" in response &&
                        response.personalNotice &&
                        recovery.length === (backup ? 2 : 1)
                        ? response.personalNotice
                        : null;
                    const shared = "fileNotice" in response &&
                        response.fileNotice?.code !== "copyFailed"
                        ? response.fileNotice
                        : undefined;
                    const onlyShared = shared && recovery.length === 1;
                    const restored = onlyShared && status === restoredPersonal;
                    const suspended = new Set("suspendedRoles" in response ? response.suspendedRoles : undefined);
                    const count = agentCount();
                    // With one affected entry, keep both field sources beside the retry even at 38×16.
                    const single = onlyShared && count === 1 && suspended.size === 1;
                    const toast = onlyShared &&
                        lastRetry === "shared" &&
                        shared.code === "invalidShared"
                        ? wrapNotice(t.stillDamaged, w)
                        : [];
                    const rulesFirst = !onlyShared || lastRetry === "rules";
                    if (ruleResult && rulesFirst)
                        add(ruleResult, "accent");
                    let at = 0;
                    for (const [index, issue] of recovery.entries()) {
                        if (!issue)
                            continue;
                        if (issue === "restore") {
                            const selected = index === retryIndex;
                            if (selected)
                                at = body.length;
                            body.push(line([part(option(t.restoreBackup, selected), "accent", selected)], selected ? "focus" : "bg"));
                            continue;
                        }
                        if (index)
                            body.push(line([part(bar, "edge")]));
                        if (onlyPersonal)
                            add(onlyPersonal.code === "changed"
                                ? t.unstable
                                : t[onlyPersonal.code], "warn");
                        else
                            for (const text of recoveryText(t, issue, linked, shared))
                                add(text, "warn");
                        if (onlyShared && count) {
                            const hold = `${t.onHold} ${suspended.size} ${t.of} ${count}.`;
                            add(suspended.size
                                ? hold + (single || toast.length ? "" : " " + t.needsFile)
                                : t.noDependents, "warn");
                        }
                        const selected = index === retryIndex;
                        if (selected)
                            at = body.length;
                        body.push(line([part(option(t.retryFile, selected), "accent", selected)], selected ? "focus" : "bg"));
                        if (issue === shared) {
                            if (restored)
                                add(t.restoredPersonal, "accent");
                            if (!single)
                                add(t.sharedReload, "sub", "  ");
                            if (toast.length && suspended.size && !single)
                                add(t.needsFile, "warn");
                            if (!rulesFirst && !single && ruleResult)
                                add(ruleResult, "accent");
                            if (/:\d+$/u.test(shared.address))
                                add(t[shared.code], "warn");
                        }
                        if ("personalNotice" in response &&
                            issue === response.personalNotice &&
                            !backup)
                            add(t.noBackup, "sub");
                    }
                    const available = new Set();
                    if (onlyShared && response.kind === "list") {
                        for (const { name, roles } of response.groups) {
                            for (const { role, current } of roles) {
                                if (suspended.has(role) ||
                                    current.reason ||
                                    current.restriction)
                                    continue;
                                if (!available.size) {
                                    if (activePreset?.kind === "named")
                                        add(permanent(activePreset), "accent");
                                    add(t.availableWithoutFile, "accent");
                                }
                                available.add(role);
                                const [model, thinking] = fieldLabels(current, name, undefined, true);
                                add(`${role} · ${model.value} · ${thinking.value}`, "sub", "  ");
                                add(`${t.model}: ${model.source} · Thinking: ${thinking.source}`, "sub", "  ");
                            }
                        }
                    }
                    if (suspended.size)
                        add(t.affected + ": " + [...suspended].join(", "), "warn");
                    for (const message of restored ? languageInfo : info)
                        add(message, "warn");
                    if (response.kind === "denied" &&
                        response.reason === errors.catalog[0])
                        for (const text of warning(response, true))
                            add(text, "warn");
                    if ("fileNotice" in response &&
                        response.fileNotice?.code === "copyFailed") {
                        add(t.copyFailed, "warn");
                        add(response.fileNotice.address, "warn");
                    }
                    for (const [, message] of issues)
                        add(message, "warn");
                    if (response.kind === "list") {
                        if (!response.groups.length && !issues.length) {
                            add(t.empty, "accent");
                            add(t.hint, "sub");
                        }
                        else if (response.groups.length) {
                            if (!shared)
                                body.push(line([part(bar, "edge")]));
                            if (summary)
                                add(summary, "warn");
                            for (const reason of denied)
                                add(reason, "warn");
                            for (const group of response.groups) {
                                for (const { role, current } of group.roles) {
                                    if (response.suspendedRoles && !suspended.has(role)) {
                                        if (!shared || available.has(role))
                                            continue;
                                        // Project restrictions already appear above, separately from other refusals.
                                        const reasons = warning(current, false).slice(current.restriction ? 1 : 0);
                                        if (reasons.length)
                                            add(`${role} · ${reasons.join(" · ")}`, "warn");
                                    }
                                    const [model, thinking] = fieldLabels(current, group.name, undefined, true);
                                    if (!response.suspendedRoles) {
                                        add(`${role} · ${model.value} · ${thinking.value}`, "sub");
                                        continue;
                                    }
                                    if (!wide) {
                                        if (count > 1)
                                            add(role, "sub");
                                        add(t.model.padEnd(10) + model.source, "sub");
                                        add("Thinking  " + thinking.source, "sub");
                                        if (current.model.value || current.thinking.value)
                                            add(model.value + " · " + thinking.value, "sub");
                                        continue;
                                    }
                                    add(`${role} · ${model.value}  ${thinking.value}`, "sub");
                                    if (suspended.has(role) &&
                                        !current.model.scope &&
                                        !current.thinking.scope)
                                        continue;
                                    const left = wrapNotice(model.source, levelWidth);
                                    const right = wrapNotice(thinking.source, w - col - levelWidth);
                                    for (let i = 0; i < Math.max(left.length, right.length); i++) {
                                        body.push(line([
                                            part(columns("", left[i] ?? "", right[i] ?? ""), "sub"),
                                        ]));
                                    }
                                }
                            }
                        }
                    }
                    if (single) {
                        add(t.needsFile, "warn");
                        add(t.sharedReload, "sub", "  ");
                        if (ruleResult && !rulesFirst)
                            add(ruleResult, "accent");
                    }
                    if (onlyPersonal) {
                        add(onlyPersonal.address, "sub");
                        add(t.dependentPaused, "sub");
                    }
                    const tab = `Tab ${t.sections}`;
                    const compactTitle = onlyShared && measure(`${t.sharedReadFailed} ${tab}`) > w;
                    const title = compactTitle
                        ? wrapNotice(t.sharedReadFailed, w)
                        : [onlyShared ? pair(t.sharedReadFailed, tab, w) : tabs];
                    const room = h - title.length - toast.length - 2;
                    range = listWindow(Array.from({ length: body.length + 1 }, (_, i) => i), room, at, listStart);
                    const label = body.length > room
                        ? `${pager} ${range.offset + 1}–${range.end}/${body.length}`
                        : "";
                    const hint = range.hidden
                        ? `Enter ${t.focus}`
                        : response.kind === "denied" && recovery[retryIndex] !== "restore"
                            ? t.retryRead
                            : `↑↓ ${wide ? t.move + "  " : ""}Enter ${t.select}`;
                    const badge = compactTitle ? tab + " " : "";
                    return [
                        ...title.map((text) => line([part(text, "accent", true)])),
                        ...toast.map((text) => line([part(text, "warn")])),
                        line([
                            part(badge, "sub"),
                            part(bar.slice(measure(badge + label)), "edge"),
                            part(label, "sub"),
                        ]),
                        ...body.slice(range.offset, range.end),
                        listKeys(`${hint}  Esc ${t.listExit}`),
                    ];
                }
                function listView() {
                    if (restoring && backup) {
                        const { summary, sections } = backupReview(t, backup);
                        return review([
                            ...summary.flatMap((text) => wrapNotice(text, w)),
                            option(t.cancel, !acceptBackup),
                            option(t.restoreBackup, acceptBackup),
                        ], sections);
                    }
                    if (response.kind === "denied") {
                        if (recovery[retryIndex])
                            return recoveryView();
                        const what = response.reason === errors.invalid[0]
                            ? [t.invalid]
                            : response.reason === errors.conflict[0]
                                ? [`${t.conflict}: ${response.role}`]
                                : warning(response, true);
                        const data = lines(...info, ...(activePreset && response.reason === errors.presetProtocol[0]
                            ? [permanent(activePreset), `${t.card}: ${response.role}`]
                            : []), ...what, ...(ruleResult ? wrapNotice(ruleResult, w) : []), ...(affected.length
                            ? [`${t.affected}: ${affected.join(", ")}`]
                            : []), ...(profile && !profile.save ? [t.languageRead] : []));
                        return viewport([], data, 0, response.reason === errors.presetProtocol[0] && session?.open
                            ? t.editKeys
                            : response.reason === errors.invalid[0]
                                ? t.dismiss
                                : `${t.retryRead}  ${t.dismiss}`);
                    }
                    if (response.kind === "preview")
                        return detailsView(response.current, response.role, group);
                    const active = rows[cursor];
                    if (!v2 && !active && activePreset)
                        messages.unshift(["notice", t.presetProtocol]);
                    const issues = [];
                    for (const role of response.conflicts)
                        issues.push([`conflict:${role}`, `${t.conflict}: ${role}`]);
                    for (const path of response.malformed)
                        issues.push([`malformed:${path}`, `${t.malformed}: ${path}`]);
                    // Keep spaces in the fragments: continuation offsets and clipped
                    // previews count the original characters, including label padding.
                    function wrapWords(text, width) {
                        text = text.replace(/\p{Cc}/gu, "?");
                        if (measure(text) <= width)
                            return [text];
                        const rows = [];
                        let row = "";
                        for (const [chunk] of text.matchAll(/[^ ]+| +/g)) {
                            if (measure(row + chunk) <= width) {
                                row += chunk;
                            }
                            else if (chunk[0] !== " " && measure(chunk) <= width) {
                                rows.push(row);
                                row = chunk;
                            }
                            else {
                                const parts = wrap(row + chunk, width);
                                row = parts.pop() ?? "";
                                appendLines(rows, parts);
                            }
                        }
                        return [...rows, row];
                    }
                    // A warning describes a launch, never a group header or the filtered subset.
                    const roster = response.groups.flatMap((g) => g.roles);
                    const denied = roster.flatMap(({ role, current }) => current.restriction
                        ? [`${role} · ${restrictionLabel(t, current.restriction, true)}`]
                        : []);
                    const summary = denied.length
                        ? `${wide ? t.projectRestrictions + " · " : ""}${t.cannotLaunch} ${denied.length} ${t.of} ${roster.length}.`
                        : "";
                    if (recovery[retryIndex])
                        return recoveryView(issues, summary, denied);
                    const failure = typeof ruleState === "object" ? ruleState : undefined;
                    const retryHint = `${disable ? "Home ↑" : "Home"} · ${t.retryFile}`;
                    const policy = failure ? retryHint : summary;
                    if (recovery.length && !failure)
                        messages.unshift(["restrictions", retryHint]);
                    const policyRows = failure
                        ? recoveryText(t, failure, linked).map((text) => wrapNotice(text, w))
                        : denied.map((text) => wrapWords(text, w));
                    const policyLines = policyRows.flat();
                    let errorsList = [...messages, ...issues].flatMap(([section, text]) => continuationLines(section, section === "restrictions"
                        ? wrapNotice(text, w)
                        : section === "status"
                            ? wrapWords(text, w)
                            : lines(text)));
                    const searchLine = searching && !query ? "⌕ ▏" : queryBar(query, t.search);
                    const closeHint = query || searching ? `Esc ${t.clear}` : `Esc ${t.listExit}`;
                    const title = busy ? (wide ? t.title : agentsLabel()) : tabs;
                    const head = [line([part(title, "accent", true)])];
                    if (wide)
                        head.push(line([
                            part(`[ ${agentsLabel()} ]`, "accent", true),
                            ...(hasLibrary() ? [part(`    ${t.presets}`, "sub")] : []),
                            ...(hasLibrary() && v2
                                ? [part("    " + t.allModel, "sub")]
                                : []),
                        ]));
                    const headerStart = head.length;
                    // An active single model already needs three pinned rows above the search.
                    const compactTabs = !wide && v2 && hasLibrary() && (!disable || h >= 16);
                    if (compactTabs)
                        head.push(line([part(`${t.presets} · ${t.allModel}`, "ink")]));
                    if (disable) {
                        const scope = disable.scope === "personal" ? t.permanent : t.listSession;
                        head.push(line([part(scope + " " + t.allModel, "accent", true)]), line([part(ellipsize(disable.model, w, pairSuffix), "ink")]));
                        head.push(line([
                            part((disableFocused ? "› " : "Home · ") +
                                (measure(t.turnOffAll) + 7 > w
                                    ? t.turnOff
                                    : t.turnOffAll), "accent", true),
                        ], disableFocused ? "focus" : "bg"));
                    }
                    if (policy)
                        head.push(line([part(cut(policy), "warn", true)]));
                    const compactWarning = !!policy && h < 19;
                    // Reserve the focused record and its sources. Longer summaries begin the pageable list.
                    const policyFits = policyLines.length <=
                        h - head.length - (active ? (wide ? 10 : 12) : 5);
                    if (policyFits)
                        for (const text of policyLines)
                            head.push(line([part(text, "warn")]));
                    else if (!active) {
                        const details = continuationLines("restrictions", policyLines);
                        for (const row of errorsList)
                            details.push(row);
                        errorsList = details;
                    }
                    const extraHeader = head.length - headerStart;
                    if (active || query)
                        head.push(line([
                            part("⌕ "),
                            ...(query || searching
                                ? [part(searchLine.slice(2), "accent", true)]
                                : [
                                    part(searchLine.slice(2, -1), "sub"),
                                    ...(busy ? [] : [part("/", "accent", true)]),
                                ]),
                        ], "field"));
                    if (!active) {
                        const problems = errorsList.map(({ text }) => line([part(text, "warn")]));
                        const action = (text) => disableFocused
                            ? line([part("  " + text, "sub")])
                            : line([part(`› ${text}`, "accent", true)], "focus");
                        const before = query
                            ? [line([part(t.noResults, "sub")]), action(t.clearSearch)]
                            : [];
                        const after = query
                            ? []
                            : [
                                ...(issues.length
                                    ? []
                                    : [
                                        line([part(t.empty, "accent")]),
                                        ...wrapNotice(t.hint, w).map((text) => line([part(text, "sub")])),
                                    ]),
                                ...(busy ? [] : [action(t.retryRead)]),
                            ];
                        let hint = disableFocused
                            ? "Enter " + t.turnOff + "  " + t.back
                            : query
                                ? `↑↓ ${wide ? `${t.move}  ` : ""}Enter ${t.select}  ${closeHint}`
                                : t.dismiss;
                        // Only diagnostics scroll. The sole command stays visible and active.
                        const room = h - head.length - before.length - after.length - 2;
                        let divider = ruleResult
                            ? measure(ruleResult) <= w
                                ? ruleResult
                                : t.rulesMissing
                            : bar;
                        if (problems.length > room) {
                            const bounds = listWindow(Array.from({ length: problems.length + 1 }, (_, i) => i), room, 0, listStart, errorsList);
                            range = { ...bounds, hidden: false };
                            const label = `${pager} ${bounds.offset + 1}–${bounds.end}/${problems.length}`;
                            if (!busy) {
                                const result = ruleState === "absent" ? t.rulesMissing : ruleResult;
                                divider = bar.slice(measure(label)) + label;
                                if (result && measure(result + label) < w)
                                    divider = pair(result, label, w);
                                else if (result && measure(hint + result) < w)
                                    hint = pair(hint, result, w);
                            }
                        }
                        return [
                            ...head,
                            divider,
                            ...before,
                            ...problems.slice(range?.offset, range?.end),
                            ...after,
                            ...(busy ? [] : [listKeys(hint)]),
                        ];
                    }
                    if (details)
                        return detailsView(active.current, active.role, active.group.name, active.differences);
                    const heading = columns(`  ${t.heading}`, t.model, "Thinking");
                    const table = [];
                    // Title, search, divider and two footer rows (one with a compact warning).
                    const listRoom = h - 5 - extraHeader + Number(compactWarning);
                    const slots = { model: 1, thinking: 1 };
                    // Reserve space from the whole catalog, including hidden members.
                    if (!wide) {
                        function reserveSources(d, group) {
                            for (const f of fieldLabels(d, group, undefined, true)) {
                                if (slots[f.key] < 2 && measure(f.source) + 10 > w)
                                    slots[f.key] = 2;
                            }
                            return slots.model === 2 && slots.thinking === 2;
                        }
                        for (const g of response.groups) {
                            if ((g.header && reserveSources(g.header, g.name)) ||
                                g.roles.some((r) => reserveSources(r.current, g.name)))
                                break;
                        }
                    }
                    // Keep the name, up to two value rows and a denial above the sources.
                    const minimumRecord = 3 + Number(denied.length > 0);
                    const compactSources = !wide && listRoom - minimumRecord < slots.model + slots.thinking;
                    if (compactSources) {
                        slots.model = 1;
                        slots.thinking = 1;
                    }
                    const sourceRows = compactSources ? 1 : 2;
                    const sourceIndent = compactSources ? 9 : 10;
                    // Wide lists have a tab, next-launch explanation and column headings.
                    const bodyRoom = listRoom - (wide ? 3 : slots.model + slots.thinking);
                    const capacity = bodyRoom - Number(errorsList.length > 0);
                    const starts = [0];
                    if (!policyFits)
                        for (const parts of policyRows) {
                            for (const text of parts) {
                                table.push(line([part(text, "warn")]));
                                if (table.length - (starts.at(-1) ?? 0) >=
                                    Math.max(1, capacity))
                                    starts.push(table.length);
                            }
                            if (starts.at(-1) !== table.length)
                                starts.push(table.length);
                        }
                    let focusIndex = 0, maxRecord = 0, maxExtra = 0;
                    let pinned = [];
                    const overflow = [];
                    let detailOwner = "";
                    function markedLines(text, width, suffix) {
                        const parts = wrap(text, width);
                        if (!suffix)
                            return parts;
                        const last = parts.pop() ?? "";
                        if (measure(last + suffix) <= width)
                            parts.push(last + suffix);
                        else {
                            const split = graphemes.segment(last).containing(last.length - 1)?.index ?? 0;
                            if (split)
                                parts.push(last.slice(0, split));
                            const tail = wrap(last.slice(split), width - measure(suffix));
                            tail[tail.length - 1] += suffix;
                            appendLines(parts, tail);
                        }
                        return parts;
                    }
                    function valueParts(text, tone, mark, bold = false) {
                        return mark
                            ? [
                                part(text.slice(0, -mark.length), tone, bold),
                                part(mark, "warn"),
                            ]
                            : [part(text, tone, bold)];
                    }
                    let expandedHeight = table.length;
                    function record(id, d, team, selected, marks, countLabel = "", measureOnly = false) {
                        let extra = 0;
                        function more(section, parts, prefix = 0, mark = "") {
                            extra += parts.length;
                            if (selected)
                                for (const row of continuationLines(section, parts, prefix, mark))
                                    overflow.push(row);
                        }
                        const notices = failure && d?.reason === errors[failure.error][0]
                            ? []
                            : activePreset && !v2
                                ? wide
                                    ? []
                                    : [t.presetProtocol]
                                : d?.restriction
                                    ? countLabel
                                        ? []
                                        : [restrictionLabel(t, d.restriction)]
                                    : d
                                        ? warning(d, false)
                                        : [];
                        let messages = d?.restriction
                            ? notices.flatMap((s) => wrapNotice(s, w))
                            : lines(...notices);
                        if (messages.length &&
                            messages.length > capacity - (d?.restriction ? 2 : 3)) {
                            more("notice", messages);
                            messages = [cut(notices[0] ?? "")];
                        }
                        const recordRoom = capacity - messages.length;
                        const block = [];
                        const group = !!countLabel;
                        const fullTitle = option(group ? id + countLabel : "  " + id, selected);
                        const title = countLabel
                            ? ellipsize(option(id, selected), w, countLabel)
                            : fullTitle;
                        const background = selected ? "focus" : group ? "group" : "bg";
                        const name = (text) => part(text, selected || group ? "accent" : "ink", selected || group);
                        const emit = (...parts) => block.push(line(parts, background));
                        const own = !wide || measure(title) >= col;
                        const labels = d && fieldLabels(d, team, marks, true);
                        // Initial combining marks can join the indent or separator. Measure
                        // the assembled row once, with the minimum one-cell gap.
                        let gap = !wide && labels
                            ? w +
                                1 -
                                measure("  " + labels.map((f) => f.value + f.mark).join(" "))
                            : 0;
                        // With six rows for the group and two roles, drop padding before splitting a pair.
                        const tight = compactTabs && bodyRoom <= 6 && gap <= 0;
                        if (tight && labels)
                            gap =
                                w +
                                    1 -
                                    measure(labels.map((f) => f.value + f.mark.trim()).join(" "));
                        if (own || !d) {
                            const names = wide
                                ? wrap(fullTitle.slice(2), w - 2).map((text, i) => prefix(!i && selected) + text)
                                : lines(fullTitle);
                            // Keep a long group count with its heading when the complete
                            // columns need details. Short columns leave room for the name.
                            let reserve = 0;
                            if (labels) {
                                const [m, l] = labels;
                                reserve = 2;
                                if (wide && title !== fullTitle) {
                                    const height = (left, right, split = wrap) => Math.max(split(left, levelWidth - 1).length, split(right, w - col - levelWidth).length);
                                    reserve =
                                        height(m.value, l.value) +
                                            height(m.source, l.source, wrapWords);
                                }
                                else if (gap > 0)
                                    reserve = 1;
                            }
                            if (names.length > recordRoom - reserve) {
                                emit(name(cut(title)));
                                more("name", lines(id + countLabel));
                            }
                            else
                                for (const row of names)
                                    emit(name(row));
                        }
                        if (labels) {
                            const [m, l] = labels;
                            const value = (text, tone, mark) => valueParts(text, tone, mark, selected);
                            if (wide) {
                                // Use all remaining space for the sources after wrapping both values.
                                let columnRoom = recordRoom - block.length - 1;
                                const column = (section, text, width, label, suffix = "") => {
                                    const split = section === "modelSource" || section === "thinkingSource"
                                        ? wrapWords
                                        : markedLines;
                                    const parts = split(text, width, suffix);
                                    if (parts.length <= columnRoom &&
                                        parts.join("") === text + suffix)
                                        return parts;
                                    more(section, split(label + text, w, suffix), label.length, suffix);
                                    return [ellipsize(text, width, suffix)];
                                };
                                const left = column("model", m.value, levelWidth - 1, t.model + ": ", m.mark), right = column("thinking", l.value, w - col - levelWidth, "Thinking: ", l.mark);
                                for (let i = 0; i < Math.max(left.length, right.length); i++) {
                                    const a = left[i] ?? "";
                                    emit(name(pad(i || own ? "" : title, col)), ...value(a, "ink", i === left.length - 1 ? m.mark : ""), part(" ".repeat(Math.max(0, levelWidth - measure(a)))), ...value(right[i] ?? "", "violet", i === right.length - 1 ? l.mark : ""));
                                }
                                columnRoom = recordRoom - block.length;
                                const from = column("modelSource", m.source, levelWidth - 1, pad(t.model, 10)), to = column("thinkingSource", l.source, w - col - levelWidth, pad("Thinking", 10));
                                for (let i = 0; i < Math.max(from.length, to.length); i++)
                                    emit(part(columns("", from[i] ?? "", to[i] ?? ""), "sub"));
                            }
                            else {
                                const modelMark = tight ? m.mark.trim() : m.mark;
                                const levelMark = tight ? l.mark.trim() : l.mark;
                                if (gap > 0) {
                                    emit(part(tight ? "" : "  "), ...value(m.value + modelMark, "ink", modelMark), part(" ".repeat(gap)), ...value(l.value + levelMark, "violet", levelMark));
                                }
                                else {
                                    for (const f of [m, l]) {
                                        const parts = markedLines(f.value, w - 2, f.mark);
                                        const remaining = recordRoom - block.length - Number(f === m);
                                        const tone = f === m ? "ink" : "violet";
                                        if (parts.length <= remaining &&
                                            parts.every((text) => measure("  " + text) <= w) &&
                                            parts.join("") === f.value + f.mark) {
                                            for (const [i, text] of parts.entries())
                                                emit(...value("  " + text, tone, i === parts.length - 1 ? f.mark : ""));
                                        }
                                        else {
                                            emit(...value(cut("  " + f.value, f.mark), tone, f.mark));
                                            more(f.key, markedLines(f.label, w, f.mark), f.label.length - f.value.length, f.mark);
                                        }
                                    }
                                }
                                const sources = [m, l].map((f) => pad(fieldName(f.key), sourceIndent) + f.source);
                                const wrapped = sources.map((text) => wrapWords(text, w));
                                if (wrapped.some((parts) => parts.length > sourceRows)) {
                                    const full = wrapped.flat();
                                    if (block.length + full.length <= recordRoom) {
                                        for (const text of full)
                                            emit(part(text, "sub"));
                                    }
                                    else {
                                        more("modelSource", wrapped[0] ?? [], sourceIndent);
                                        more("thinkingSource", wrapped[1] ?? [], sourceIndent);
                                    }
                                }
                                if (selected)
                                    pinned = wrapped.map((parts, i) => {
                                        if (parts.length <= sourceRows)
                                            return parts;
                                        const first = parts.slice(0, sourceRows - 1);
                                        const rest = sources[i]?.slice(first.join("").length) ?? "";
                                        return [...first, cut(rest)];
                                    });
                            }
                            for (const message of messages)
                                emit(part(message, "warn"));
                        }
                        if (selected) {
                            focusIndex = starts.length - 1;
                            detailOwner = id;
                        }
                        expandedHeight += block.length;
                        maxRecord = Math.max(maxRecord, block.length);
                        if (extra)
                            maxExtra = Math.max(maxExtra, 1 + extra);
                        if (measureOnly)
                            return;
                        table.push(...block);
                        starts.push(table.length);
                    }
                    for (const [i, row] of rows.entries()) {
                        const { group: g, folded } = row;
                        if (g !== rows[i - 1]?.group) {
                            const n = g.roles.length;
                            const unit = agentUnit(t, n);
                            const count = query ? `${row.found} / ${n}` : `${n} ${unit}`;
                            record(`${folded ? "▸" : "▾"} ${g.name ?? t.ungrouped}`, g.header, g.name, !disableFocused && onHeader && row === active, undefined, ` · ${count}`);
                        }
                        if (!folded)
                            record(row.role, row.current, g.name, !disableFocused && !onHeader && row === active, row.differences ?? undefined);
                        else if (!wide && expandedHeight < bodyRoom) {
                            // Folding hides rows, but must not move the pinned source block.
                            const match = matches(query);
                            for (const member of g.roles) {
                                if (match(member.role))
                                    record(member.role, member.current, g.name, false, member.differences ?? undefined, "", true);
                                if (expandedHeight >= bodyRoom)
                                    break;
                            }
                        }
                    }
                    const foot = [];
                    if (!wide)
                        for (const [i, key] of fields.entries()) {
                            for (let j = 0; j < slots[key]; j++)
                                foot.push(line([
                                    part(pinned[i]?.[j] ??
                                        (j ? "" : pad(fieldName(key), sourceIndent) + "—"), i ? "violet" : "ink"),
                                ], "field"));
                        }
                    if (!compactWarning) {
                        const result = ruleState === "absent" && measure(t.difference + ruleResult) >= w
                            ? t.rulesMissing
                            : ruleResult;
                        const legend = measure(t.difference + result) < w
                            ? t.difference
                            : t.shortDifference;
                        foot.push(line([
                            part("◆ ", "warn"),
                            part(pair(legend.slice(2), result, w - 2), "sub"),
                        ]));
                    }
                    const available = h - foot.length - 1;
                    // Prefer the removal instructions over extra list rows, never over the focused record.
                    const reserve = status && status === maskedReceipt
                        ? maxRecord
                        : Math.max(maxRecord, Math.min(6, table.length));
                    const spare = bodyRoom - reserve;
                    const detailsStart = table.length, detailsEnd = detailsStart + overflow.length;
                    const notices = [];
                    if (!errorsList.length || errorsList.length <= spare) {
                        for (const { text } of errorsList)
                            notices.push(text);
                    }
                    else {
                        const capacity = bodyRoom - maxRecord;
                        if (capacity > Number(!!issues.length))
                            notices.push(cut(diagnostics[0] ?? issues[0]?.[1] ?? ""));
                        const hiddenNotices = issues.length - Number(!diagnostics.length && !!notices.length);
                        if (hiddenNotices > 0 && capacity > 0)
                            notices.push(`${t.hidden}: ${hiddenNotices}`);
                        if (errorsList.length > notices.length || hiddenNotices > 0) {
                            for (const row of errorsList)
                                overflow.push(row);
                            maxExtra += errorsList.length;
                        }
                    }
                    // A single short notice can share the unused divider instead of
                    // pushing a complete record onto another page.
                    const inline = wide &&
                        notices.length === 1 &&
                        table.length + maxExtra === bodyRoom &&
                        measure(notices[0] ?? "") < w - 1
                        ? notices.pop()
                        : undefined;
                    for (const notice of notices)
                        head.push(line([part(notice, "warn")]));
                    const divider = head.length;
                    head.push(inline
                        ? line([
                            part(inline, "warn"),
                            part(" " + bar.slice(measure(inline) + 1), "edge"),
                        ])
                        : line([part(bar, "edge")]));
                    if (wide) {
                        head.push(line([
                            part(activePreset && !v2 ? t.presetProtocol : t.subtitle, "sub"),
                        ]));
                        head.push(line([part(heading, "sub")]));
                    }
                    const room = available - head.length;
                    // A short continuation can share a page with another agent; give it
                    // its own heading. On dedicated pages the divider names the owner.
                    const firstDetail = overflow[0];
                    if (firstDetail &&
                        detailsEnd > detailsStart &&
                        overflow.length < room)
                        overflow.unshift({
                            section: firstDetail.section,
                            offset: firstDetail.offset,
                            mark: "",
                            text: cut(detailOwner),
                        });
                    const length = Math.min(room, expandedHeight + maxExtra);
                    for (let i = 0; i < overflow.length; i += room) {
                        for (const { text, mark } of overflow.slice(i, i + room))
                            table.push(line(valueParts(text, "sub", mark)));
                        starts.push(table.length);
                    }
                    range = listWindow(starts, room, focusIndex, listStart, overflow);
                    const { offset, end, hidden: away } = range;
                    const count = table.length;
                    if (count > room || !wide) {
                        const range = count > room && !busy
                            ? `${pager} ${offset + 1}–${end}/${count}`
                            : "";
                        const label = (!wide && away) || (offset >= detailsStart && offset < detailsEnd)
                            ? detailOwner
                            : wide
                                ? ""
                                : activePreset
                                    ? t.presets
                                    : t.nextLaunch;
                        const context = ellipsize(label, w - measure(range) - 1);
                        head[divider] = line([
                            part(pair(context +
                                " " +
                                "─".repeat(Math.max(0, w - measure(context + range) - 2)), range, w), "sub"),
                        ]);
                    }
                    const visible = table.slice(offset, end);
                    while (visible.length < length)
                        visible.push(line([]));
                    const edit = onHeader && active.group.name && session?.open;
                    const action = disableFocused
                        ? t.turnOff
                        : edit
                            ? t.editGroup
                            : onHeader
                                ? active.folded
                                    ? t.expand
                                    : t.collapse
                                : t.open;
                    const move = edit && !wide ? "" : wide ? `↑↓ ${t.move}  ` : "↑↓ ";
                    const hint = away
                        ? `Enter ${t.focus}  ${closeHint}`
                        : `${move}Enter ${action}  ${closeHint}`;
                    const arrows = wide ? `←→ ${t.group}` : "←→";
                    const keys = measure(hint + arrows) < w ? pair(hint, arrows, w) : cut(hint);
                    if (!busy)
                        foot.push(listKeys(keys));
                    return [...head, ...visible, ...foot];
                }
                if (presets && !settings) {
                    const frame = presets.render(w, h, wide, agentsLabel(), agentCount(), languageNotice);
                    confirmed = !busy && frame.confirmed;
                    return {
                        view: busy ? footer(frame.view.slice(0, -1), [t.busy]) : frame.view,
                        range,
                    };
                }
                if (busy === "rules")
                    return { view: [t.title, ...wrapNotice(t.rulesChecking, w)], range };
                const view = typeof busy === "object"
                    ? lines(...busy.receipt)
                    : settings
                        ? configureView()
                        : editor
                            ? cardView(editor)
                            : listView();
                if (busy) {
                    confirmed = false;
                    const progress = busy === "loading" ? t.loading : t.busy;
                    const message = retryingEditor() ? [progress, t.dismiss] : [progress];
                    return { view: footer(view, message), range };
                }
                return { view, range };
            }
            function retryingEditor() {
                return (response.kind === "denied" && response.reason === errors.editorBusy[0]);
            }
            function followListFocus() {
                if (listStart && ("section" in listStart || !listStart.keepFocus))
                    listStart = undefined;
            }
            function navigate(key) {
                if (singleActive() &&
                    (key === home || (direction(key) < 0 && cursor === 0 && onHeader))) {
                    disableFocused = true;
                    listStart = undefined;
                    return;
                }
                if (disableFocused) {
                    disableFocused = false;
                    if (direction(key) > 0) {
                        cursor = 0;
                        onHeader = true;
                        return;
                    }
                }
                if (!rows.length && !query)
                    return;
                if (key === "/" && !query) {
                    searching = true;
                    return;
                }
                searching = false;
                if (rows.length && (direction(key) || key === home || key === end))
                    followListFocus();
                const row = rows[cursor];
                if (key === home || key === end) {
                    cursor = move(key, cursor, rows.length);
                    onHeader = !!(rows[cursor]?.folded || (key === home && rows[0]));
                    return;
                }
                if ((key === left || key === right) && row) {
                    if (row.folded === (key === left))
                        return;
                    listStart = undefined;
                    if (row.folded)
                        folds().delete(row.group.name);
                    else
                        folds().add(row.group.name);
                    rows = filtered();
                    cursor = rows.findIndex((r) => r.group === row.group);
                    onHeader = true;
                    return;
                }
                if (direction(key) < 0 && row) {
                    if (!onHeader && rows[cursor - 1]?.group !== row.group)
                        onHeader = true;
                    else if (cursor > 0) {
                        cursor--;
                        onHeader = !!rows[cursor]?.folded;
                    }
                    return;
                }
                if (direction(key) > 0 && row) {
                    if (onHeader && !row.folded)
                        onHeader = false;
                    else if (cursor < rows.length - 1) {
                        cursor++;
                        onHeader = rows[cursor]?.group !== row.group;
                    }
                    return;
                }
                searchList(search(query, key));
            }
            function handleInput(data) {
                const rowsNow = height?.() ?? 46;
                if (lastHeight !== rowsNow)
                    confirmed = false;
                if (paused(lastWidth, rowsNow))
                    return;
                const key = decodeKey(data);
                if (!key || disposed || signal?.aborted)
                    return;
                if (busy && !(key === esc && retryingEditor()))
                    return;
                const visible = confirmed;
                const listing = !restoring &&
                    !presets &&
                    !editor &&
                    !details &&
                    !settings &&
                    (response.kind === "list" || !!recovery[retryIndex]);
                // Multiple keys may arrive between Pi redraws. Resolve the same window
                // render would show now, never the offset of a previous frame.
                if (listing &&
                    (key === pgUp ||
                        key === pgDown ||
                        (key === enter && listStart !== undefined))) {
                    // Enter acts on the last rendered or queued page. A size change
                    // alone must not reinterpret Show focus as Open before redraw.
                    const displayHeight = key === enter ? (listHeight ?? lastHeight) : (height?.() ?? 46);
                    const { range } = layout(lastWidth, displayHeight);
                    if (key === pgUp ||
                        key === pgDown ||
                        (key === enter && range?.hidden)) {
                        const next = key === enter
                            ? undefined
                            : key === pgUp
                                ? range?.up
                                : range?.down;
                        if (key === enter || next) {
                            listStart = next;
                            listHeight = displayHeight;
                        }
                        redraw();
                        return;
                    }
                }
                if ((!presets || settings) && (key === pgUp || key === pgDown)) {
                    page = Math.max(0, Math.min(total, page + (key === pgDown ? 1 : -1)));
                    confirmed = false;
                    redraw();
                    return;
                }
                if (key === f2 && (!presets || settings)) {
                    if (dialog === "save" &&
                        page &&
                        editor?.members.some(unchangedDetail)) {
                        showUnchanged = !showUnchanged;
                        confirmed = false;
                        redraw();
                    }
                    return;
                }
                if (dialog === "save" && key !== enter && key !== esc)
                    return;
                if (page && key === enter) {
                    page = 0;
                    hidden = confirmed = false;
                    redraw();
                    return;
                }
                if (hidden &&
                    (key === enter ||
                        (!editor && response.kind === "preview" && key === "g")))
                    return;
                page = 0;
                hidden = false;
                confirmed = false;
                let task;
                let progress = true;
                const prediction = dialog === "model" || dialog === "thinking";
                if (restoring) {
                    if (key === esc || (key === enter && !acceptBackup)) {
                        restoring = acceptBackup = false;
                        resetView();
                    }
                    else if (direction(key))
                        acceptBackup = direction(key) > 0;
                    else if (key === enter && visible)
                        task = applyBackup();
                }
                else if (settings === "menu" &&
                    key === enter &&
                    setting > languageIndex() &&
                    retryRules()) {
                    progress = "rules";
                    task = retryFiles();
                }
                else if (settings)
                    task = configure(key, visible);
                else if (key === "\t" &&
                    !dialog &&
                    profile &&
                    (!presets || presets.listing || presets.singleScope)) {
                    resetView();
                    settings = "menu";
                    setting = presets?.listing ? 1 : 0;
                    languageNotice = "";
                }
                else if (presets)
                    task = presets.input(key, visible);
                else if (editor)
                    task = change(editor, key, visible);
                else if (key === esc) {
                    if (details)
                        details = false;
                    else if (!recovery[retryIndex] &&
                        response.kind === "list" &&
                        (query || searching)) {
                        searching = false;
                        searchList("");
                    }
                    else {
                        dispose();
                        return close();
                    }
                }
                else if (details)
                    return;
                else if (recovery[retryIndex]) {
                    if (key === enter && recovery[retryIndex] === "restore") {
                        restoring = true;
                        acceptBackup = false;
                        listStart = undefined;
                        resetView();
                    }
                    else if (key === enter) {
                        listStart = undefined;
                        progress = "rules";
                        task = retryFiles();
                    }
                    else if (direction(key) || key === home || key === end) {
                        followListFocus();
                        retryIndex = move(key, retryIndex, recovery.length +
                            Number(!!rows.length || !!singleActive() || !!fileNotice));
                        if (!recovery[retryIndex]) {
                            listStart = undefined;
                            if (!rows.length)
                                navigate(home);
                            else if (key === end)
                                navigate(end);
                        }
                    }
                }
                else if (recovery.length &&
                    (singleActive()
                        ? disableFocused && direction(key) < 0
                        : key === home || (direction(key) < 0 && cursor === 0 && onHeader))) {
                    listStart = undefined;
                    disableFocused = false;
                    retryIndex = key === home ? 0 : recovery.length - 1;
                }
                else if (response.kind === "denied") {
                    if (response.reason === errors.invalid[0])
                        return;
                    if (key === enter &&
                        response.reason === errors.presetProtocol[0] &&
                        response.role &&
                        session?.open)
                        task = open({ role: response.role });
                    else if (key === enter) {
                        if (!("role" in input))
                            progress = "loading";
                        task = reload();
                    }
                }
                else if (response.kind === "preview") {
                    if (direction(key) && group && session?.open)
                        previewGroup = direction(key) > 0;
                    if (key === "g" && group && session?.open) {
                        previewGroup = true;
                        task = open({ group });
                    }
                    else if (key === enter) {
                        if (!session?.open)
                            details = true;
                        else
                            task = open(previewGroup && group ? { group } : { role: response.role });
                    }
                }
                else if (disableFocused && singleActive() && key === enter) {
                    task = openPresets(singleActive());
                }
                else {
                    const row = rows[cursor];
                    if (key === enter) {
                        if (!row) {
                            listStart = undefined;
                            if (query)
                                searchList("");
                            else {
                                progress = "loading";
                                task = reload();
                            }
                        }
                        else if (onHeader && (!row.group.name || !session?.open))
                            navigate(row.folded ? right : left);
                        else if (session?.open)
                            task = open(onHeader && row.group.name
                                ? { group: row.group.name }
                                : { role: row.role });
                        else
                            details = true;
                    }
                    else
                        navigate(key);
                }
                if (task) {
                    if (!prediction)
                        busy = progress;
                    redraw();
                    return task
                        .catch(() => {
                        if (presets)
                            presets.failed();
                        else
                            status = () => [
                                progress === "rules" ? t.readFailed : t.writeFailed,
                            ];
                    })
                        .finally(() => {
                        if (!prediction)
                            busy = false;
                        redraw();
                    });
                }
                redraw();
            }
            return {
                render,
                dispose,
                handleInput,
                invalidate() {
                    confirmed = false;
                },
            };
        }
        function component(...args) {
            if (operations.begin && (mounted || disposed))
                throw Error("Editor already mounted or closed");
            mounted = true;
            try {
                return mount(...args);
            }
            catch (error) {
                dispose();
                throw error;
            }
        }
        return { response: initial.response, component, dispose };
    };
}
export function registerMenu(pi, open) {
    let live = createLiveSession();
    pi.on?.("session_start", () => {
        live.shutdown();
        live = createLiveSession();
    });
    pi.on?.("session_shutdown", () => live.shutdown());
    pi.registerCommand("agent-models", {
        async handler(_args, ctx) {
            const generation = live;
            if (generation.signal.aborted)
                return;
            const controller = new AbortController();
            let dispose = () => controller.abort();
            try {
                await ctx.ui.custom((tui, theme, _keys, done) => {
                    // The profile (and thus the locale) is itself part of the initial read.
                    const height = () => Math.max(1, tui.terminal?.rows ?? 46);
                    let panel;
                    let renderedColumns, renderedWidth = 38;
                    let closed = false, failed = false;
                    const redraw = () => {
                        if (!closed)
                            tui.requestRender();
                    };
                    dispose = () => {
                        if (closed)
                            return;
                        closed = true;
                        generation.signal.removeEventListener("abort", close);
                        controller.abort();
                        panel?.dispose();
                    };
                    const close = () => {
                        if (!closed) {
                            dispose();
                            done();
                        }
                    };
                    const fail = () => {
                        failed = true;
                        controller.abort();
                        redraw();
                    };
                    generation.signal.addEventListener("abort", close, { once: true });
                    open(ctx.cwd, controller.signal, generation).then((view) => {
                        if (closed) {
                            view.dispose();
                            return;
                        }
                        try {
                            panel = view.component(redraw, close, height, theme);
                            redraw();
                        }
                        catch {
                            view.dispose();
                            fail();
                        }
                    }, fail);
                    return {
                        dispose,
                        render(width) {
                            renderedColumns = tui.terminal?.columns;
                            renderedWidth = width;
                            if (panel)
                                return panel.render(width);
                            const rows = height();
                            if (paused(width, rows))
                                return pauseFrame(width, rows, en.pause, !!theme);
                            const { room } = geometry(width, rows);
                            return paint([en, ru].flatMap((t) => failed
                                ? wrapNotice(t.readFailed, room)
                                : [t.loading, t.dismiss]), width, rows, !!theme, failed ? "warn" : "sub");
                        },
                        handleInput(data) {
                            const suspended = paused(tui.terminal?.columns ?? renderedWidth, height()) ||
                                paused(renderedWidth, height());
                            if (suspended || renderedColumns !== tui.terminal?.columns)
                                panel?.invalidate();
                            if (suspended)
                                return;
                            if (panel)
                                return panel.handleInput(data);
                            if (decodeKey(data) === "\x1b")
                                close();
                        },
                        invalidate() {
                            panel?.invalidate();
                        },
                    };
                }, {
                    overlay: true,
                    overlayOptions: { width: "100%", maxHeight: "100%" },
                });
            }
            finally {
                dispose();
            }
        },
    });
    return () => live;
}
