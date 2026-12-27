import { type List, rulePath } from "../application/index.js";
import type en from "./en.js";

type Issue =
	| NonNullable<List["personalNotice"] | List["fileNotice"]>
	| Exclude<List["rulesStatus"], string | undefined>;

// A retry refreshes all sources. Assignment commands precede the rules command,
// even if the remaining failure after the refresh is a different file.
export function recoveryIssues(
	notices: Pick<List, "rulesStatus" | "personalNotice" | "fileNotice">,
	retry: boolean,
) {
	const { rulesStatus, personalNotice, fileNotice } = notices;
	const failure = typeof rulesStatus === "object" ? rulesStatus : undefined;
	const issues: Issue[] = [];
	if (failure || retry) {
		if (personalNotice) issues.push(personalNotice);
		if (fileNotice && fileNotice.code !== "copyFailed") issues.push(fileNotice);
		if (failure) issues.push(failure);
	}
	return issues;
}

export function recoveryText(t: typeof en, issue: Issue, linked: boolean) {
	const prefix = linked ? `${t.mainWorktree} · ` : "";
	if ("address" in issue) {
		const reason = issue.code === "changed" ? t.unstable : t[issue.code];
		const address = issue.address.replace(
			/^.*\/(?=\.pi\/agent-models\.json(?::\d+)?$)/su,
			prefix,
		);
		return [reason, address, t.dependentPaused];
	}
	const [cause, action] =
		issue.error === "invalidRules"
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
