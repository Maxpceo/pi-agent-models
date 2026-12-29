import en from "./en.js";
export function restrictionLabel(t, notice, showModel = false) {
    switch (notice.kind) {
        case "providerDenied":
            return `🔒 ${t.blocksProvider} ${notice.provider}`;
        case "modelDenied":
            return `🔒 ${t.blocksModel}` + (showModel ? ` · ${notice.model}` : "");
        case "unverifiedModel":
            return `🔒 ${t.unverifiedModel}`;
    }
}
const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
// Pi is type-only. Unicode East_Asian_Width W/F outside emoji presentation,
// and the spacing marks that Pi counts as cells even within one grapheme.
const wideBmp = /[\u1100-\u115f\u2329-\u232a\u2630-\u2637\u268a-\u268f\u2e80-\u2e99\u2e9b-\u2ef3\u2f00-\u2fd5\u2ff0-\u303e\u3041-\u3096\u3099-\u30ff\u3105-\u312f\u3131-\u318e\u3190-\u31e5\u31ef-\u321e\u3220-\u3247\u3250-\ua48c\ua490-\ua4c6\ua960-\ua97c\uac00-\ud7a3\uf900-\ufaff\ufe10-\ufe19\ufe30-\ufe52\ufe54-\ufe66\ufe68-\ufe6b\uff01-\uff60\uffe0-\uffe6]/u;
const wideSupplement = /[\u{16fe0}-\u{16fe4}\u{16ff0}-\u{16ff6}\u{17000}-\u{18cd5}\u{18cff}-\u{18d1e}\u{18d80}-\u{18df2}\u{1aff0}-\u{1aff3}\u{1aff5}-\u{1affb}\u{1affd}-\u{1affe}\u{1b000}-\u{1b122}\u{1b132}\u{1b150}-\u{1b152}\u{1b155}\u{1b164}-\u{1b167}\u{1b170}-\u{1b2fb}\u{1d300}-\u{1d356}\u{1d360}-\u{1d376}\u{1f200}\u{1f202}\u{1f210}-\u{1f219}\u{1f21b}-\u{1f22e}\u{1f230}-\u{1f231}\u{1f237}\u{1f23b}\u{1f240}-\u{1f248}\u{1f260}-\u{1f265}\u{20000}-\u{2fffd}\u{30000}-\u{3fffd}]/u;
const spacingMark = /[\p{Spacing_Mark}--[\u1734\u302e\u302f]]|[\u065f\u0f7f\u102b\u102c\u1031\u1033-\u1035\u1038\u103a-\u103e]/v;
function listCells(segment) {
    if (/^[ -~]$/.test(segment))
        return 1;
    // Pi recognizes emoji on the original cluster, before stripping a format prefix.
    if (/^\p{RGI_Emoji}$/v.test(segment))
        return 2;
    const base = segment.replace(/^[\p{Mark}\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\p{Cs}]+/u, "");
    if (!base) {
        const points = [...segment];
        return points.every((c) => spacingMark.test(c)) ? points.length : 0;
    }
    let width = 0, afterMark = false;
    for (const char of base) {
        if (spacingMark.test(char))
            width++;
        else if (/\p{Mark}/u.test(char)) {
            afterMark = true;
            continue;
        }
        else if (/[\p{Default_Ignorable_Code_Point}\p{Cf}\p{Cc}\p{Cs}]/u.test(char))
            continue;
        else if (!width || afterMark || /[\uff00-\uffef]/u.test(char)) {
            if (!width && /\p{Regional_Indicator}/u.test(char))
                return 2;
            width +=
                wideBmp.test(char) ||
                    wideSupplement.test(char) ||
                    /\p{Emoji_Presentation}/u.test(char)
                    ? 2
                    : 1;
        }
        else if (/[\u0e33\u0eb3]/u.test(char))
            width++;
        afterMark = false;
    }
    return width;
}
// Keep the editor's conservative wrapping: a lossy review must still refuse Save.
const editorText = typography((segment) => {
    if (/^[ -~\u00a0-\u04ff’“”›↑↓←→◆…▾▸▴✓⚙─—–−╭╮╰╯│▏⌕][\u0300-\u036f]*$/u.test(segment))
        return 1;
    return /^\p{RGI_Emoji}$/v.test(segment) ? 2 : 2 * [...segment].length;
});
const listText = typography(listCells);
// Catalog names and source strings have no length limit. Avoid the JS call
// argument limit when collecting their wrapped lines.
function appendLines(target, rows) {
    for (const row of rows)
        target.push(row);
}
function typography(cells) {
    // Pi strips ANSI before segmenting. Each list row and column follows at
    // least one space (frame inset, indent or gap), which can become the
    // base of a leading cluster. Include that neighbour, not its own cell.
    const inset = cells === listCells ? " " : "";
    function measure(text) {
        let used = -inset.length;
        for (const { segment } of graphemes.segment(inset + text))
            used += cells(segment);
        return used;
    }
    function wrap(line, width, preserveSpaces = false) {
        const lines = [];
        let text = "", used = 0;
        function append(segment, split = false) {
            let size = cells(segment);
            if (used + size > width && text) {
                // A trailing space is indistinguishable from the frame's right padding.
                const row = preserveSpaces ? text.trimEnd() || text : text;
                lines.push(row);
                text = text.slice(row.length);
                used = text ? measure(text) : 0;
            }
            if (!text && inset)
                size = measure(segment);
            // Only split a cluster if it cannot fit even on its own list row.
            if (size > width && inset && !split) {
                for (const point of segment)
                    append(point, true);
                return;
            }
            text += size > width ? "?" : segment;
            used += size > width ? 1 : size;
        }
        for (const { segment } of graphemes.segment(line.replace(/\p{Cc}/gu, "?")))
            append(segment);
        return [...lines, text];
    }
    function wrapNotice(text, width) {
        const result = [];
        for (const word of text.split(" ")) {
            const last = result.at(-1);
            if (last && measure(`${last} ${word}`) <= width)
                result[result.length - 1] = `${last} ${word}`;
            else
                appendLines(result, wrap(word, width));
        }
        return result;
    }
    function ellipsize(text, width, suffix = "") {
        text = text.replace(/\p{Cc}/gu, "?");
        if (width !== undefined && width <= 0)
            return "";
        if (width === undefined || measure(text + suffix) <= width)
            return text + suffix;
        const room = width - measure(suffix) - 1;
        if (room < 0)
            return ellipsize(text + suffix, width);
        if (!room)
            return `…${suffix}`;
        const [prefix] = wrap(text, room);
        return `${prefix}…${suffix}`;
    }
    const pad = (text, n) => text + " ".repeat(Math.max(0, n - measure(text)));
    const pair = (a, b, width) => pad(a, width - measure(b)) + b;
    return { cells, measure, wrap, wrapNotice, ellipsize, pad, pair };
}
const home = "\x1b[H", end = "\x1b[F", pgUp = "\x1b[5~", pgDown = "\x1b[6~", esc = "\x1b", enter = "\r", left = "\x1b[D", right = "\x1b[C";
const direction = (key) => key === "\x1b[A" ? -1 : key === "\x1b[B" ? 1 : 0;
function search(query, key) {
    if (key === "\x15")
        return "";
    if (key === "\x7f" || key === "\b")
        return query.slice(0, graphemes.segment(query).containing(query.length - 1)?.index);
    if (!/\p{Cc}/u.test(key))
        return query + key;
    return query;
}
function matches(query) {
    const parts = query.toLowerCase().split(/[\s._/-]+/u);
    return (name) => parts.every((part) => name.toLowerCase().includes(part));
}
function move(key, at, length) {
    return Math.max(0, Math.min(length - 1, key === home ? 0 : key === end ? length - 1 : at + direction(key)));
}
const palette = {
    bg: "19;23;32",
    edge: "55;65;87",
    ink: "242;244;251",
    sub: "165;175;195",
    accent: "120;234;208",
    focus: "26;59;61",
    group: "32;41;56",
    warn: "255;210;138",
    violet: "197;186;255",
    field: "24;32;45",
    black: "11;14;20",
};
const part = (text, tone = "ink", bold = false) => ({
    text,
    tone,
    bold,
});
const line = (parts, background = "bg") => ({
    parts,
    background,
});
export { appendLines, direction, editorText, end, enter, esc, graphemes, home, left, line, listText, matches, move, palette, part, pgDown, pgUp, right, search, };
export function listKeys(keys) {
    return line(keys
        .split(/(↑↓ |Enter |Esc |←→)/)
        .map((text, i) => part(text, i % 2 ? "accent" : "ink", i % 2 === 1)));
}
export function agentUnit(t, n) {
    const unit = t === en
        ? n === 1
            ? t.agentOne
            : t.agentMany
        : n % 100 >= 11 && n % 100 <= 14
            ? t.agentMany
            : n % 10 === 1
                ? t.agentOne
                : n % 10 >= 2 && n % 10 <= 4
                    ? t.agentFew
                    : t.agentMany;
    return unit;
}
