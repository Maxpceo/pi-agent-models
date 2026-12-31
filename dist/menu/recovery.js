import { rulePath, } from "../application/index.js";
import en from "./en.js";
import { targetName } from "./presets.js";
// A retry refreshes all sources. Assignment commands precede the rules command,
// even if the remaining failure after the refresh is a different file.
export function recoveryIssues(notices) {
    const { rulesStatus, personalNotice, fileNotice } = notices;
    const failure = typeof rulesStatus === "object" ? rulesStatus : undefined;
    const issues = [];
    if (personalNotice)
        issues.push(personalNotice);
    if (fileNotice && fileNotice.code !== "copyFailed")
        issues.push(fileNotice);
    if (failure)
        issues.push(failure);
    return issues;
}
export function recoveryText(t, issue, linked, shared) {
    const prefix = linked ? `${t.mainWorktree} · ` : "";
    if ("address" in issue) {
        const reason = issue.code === "changed" ? t.unstable : t[issue.code];
        if (issue !== shared)
            return [reason, issue.address, t.dependentPaused];
        const line = /:(\d+)$/u.exec(issue.address)?.[1];
        const file = prefix + ".pi/agent-models.json";
        return line
            ? [file, t.rulesLine.replace("{line}", line) + " " + t.sharedReadOnly]
            : [file, reason, t.sharedReadOnly];
    }
    const [cause, action] = issue.error === "invalidRules"
        ? [
            issue.line
                ? t.rulesLine.replace("{line}", String(issue.line))
                : t.rulesInvalid,
            t.rulesRepair,
        ]
        : issue.cause === "access"
            ? [t.rulesAccess, t.rulesRestore]
            : issue.cause === "uncertain"
                ? [t.rulesUncertain, t.rulesCheckAccess]
                : [t.rulesUnreadable, t.rulesCheckFile];
    return [
        t.rulesFailed,
        `${prefix}${rulePath} · ${cause} ${t.rulesPaused} ${action}`,
    ];
}
export function backupReview(t, { document: doc, time }) {
    const date = new Intl.DateTimeFormat(t === en ? "en-GB" : "ru-RU", {
        dateStyle: "medium",
        timeStyle: "long",
    }).format(time);
    const choice = doc.version === 2 ? doc.permanent : null;
    const active = choice?.kind === "named" && doc.version === 2
        ? doc.presets[choice.id]
        : undefined;
    const selected = active
        ? targetName(active.name)
        : choice?.kind === "forceAllModel"
            ? choice.model + " · " + (choice.thinking ?? t.piDefault)
            : t.ordinarySelection;
    const presets = doc.version === 2 ? Object.values(doc.presets) : [];
    const counts = (layer) => [
        t.group + ": " + Object.keys(layer.groups).length,
        t.role + ": " + Object.keys(layer.roles).length,
    ].join(" · ");
    const summary = [
        date,
        counts(doc) + " · " + t.presets + ": " + presets.length,
        t.backupSelection + ": " + selected,
    ];
    const sections = [{ label: t.personal, value: counts(doc) }];
    const field = (value) => value === "pi" ? t.piDefault : (value ?? "—");
    const layerToShow = active ?? doc;
    let shown = choice?.kind === "forceAllModel";
    function add(name, layer) {
        for (const key of ["roles", "groups"]) {
            for (const [id, pair] of Object.entries(layer[key])) {
                const label = (key === "roles" ? t.role : t.group) + ": " + targetName(id);
                if (!shown && layerToShow === layer) {
                    summary.push(label + " · " + field(pair.model) + " · " + field(pair.thinking));
                    shown = true;
                }
                sections.push({
                    label: name + " · " + label,
                    value: t.model +
                        ": " +
                        field(pair.model) +
                        " · Thinking: " +
                        field(pair.thinking),
                });
            }
        }
    }
    add(t.personal, doc);
    for (const preset of presets) {
        sections.push({
            label: t.preset + " · " + targetName(preset.name),
            value: counts(preset),
        });
        add(targetName(preset.name), preset);
    }
    summary.push(t.replacePersonal);
    return { summary, sections };
}
