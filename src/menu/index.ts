import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
	Conflict,
	Description,
	DiscoveryInput,
	Editor,
	EditScope,
	Fields,
	Group,
	Input,
	ListInput,
	Operations,
} from "../application/index.js";
import { errors, rulePath } from "../application/index.js";
import en from "./en.js";
import ru from "./ru.js";

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });
function wrap(line: string, width: number) {
	const lines: string[] = [];
	let text = "",
		used = 0;
	for (const { segment } of graphemes.segment(line.replace(/\p{Cc}/gu, "?"))) {
		// Pi is not a runtime dependency. Reserve two cells outside known narrow text.
		const cells = /^[ -~\u00a0-\u04ff›↑↓◆…]$/u.test(segment)
			? 1
			: /^\p{RGI_Emoji}$/v.test(segment)
				? 2
				: 2 * [...segment].length;
		if (used + cells > width && text) {
			lines.push(text);
			text = "";
			used = 0;
		}
		text += cells > width ? "?" : segment;
		used += cells;
	}
	return [...lines, text];
}
function ellipsize(text: string, width?: number, suffix = "") {
	text = text.replace(/\p{Cc}/gu, "?");
	if (width === undefined || wrap(text + suffix, width).length === 1)
		return text + suffix;
	const [prefix] = wrap(text, Math.max(1, width - suffix.length - 1));
	return `${prefix}…${suffix}`;
}

function filter(groups: Group[], query: string) {
	const parts = query.toLowerCase().split(/[\s._/-]+/u);
	return groups.flatMap((group) => {
		const found = group.roles.filter(({ role }) =>
			parts.every((part) => role.toLowerCase().includes(part)),
		);
		return found.map((item) => ({ ...item, group, found: found.length }));
	});
}
export function bindMenu(operations: Operations) {
	return async (
		input: Input | DiscoveryInput | ListInput,
		language: "ru" | "en",
	) => {
		const t = language === "ru" ? ru : en;
		const warnings: Record<string, string[]> = {
			[errors.invalidPersonal[0]]: [t.invalidPersonal, t.repairPersonal],
			[errors.personalType[0]]: [t.personalType, t.repairPersonal],
			[errors.personalVersion[0]]: [t.personalVersion, t.repairPersonal],
			[errors.unreadablePersonal[0]]: [t.unreadablePersonal, t.repairPersonal],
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
			[errors.catalog[0]]: [t.catalogError],
			[errors.unknown[0]]: [t.unknownRole],
			[errors.changed[0]]: [t.changed],
		};
		function warning(
			{ reason, fix }: Pick<Description, "reason" | "fix">,
			card: boolean,
		) {
			if (!reason) return [];
			for (const code of [
				"sharedChanged",
				"invalidShared",
				"unreadableShared",
				"sharedVersion",
				"sharedType",
				"copyFailed",
			] as const) {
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
			const message = warnings[reason] ?? [t.unverified, t.verifyChild];
			return card ? message : message.slice(0, 1);
		}
		const load = async () => {
			if (input && typeof input === "object" && "role" in input)
				return operations.selected(input);
			const response = await operations.list(input);
			return {
				response,
				group: null,
				fileNotice: response.kind === "list" ? response.fileNotice : undefined,
			};
		};
		const scopeName = (scope: EditScope) =>
			scope === "project" ? t.shared : t.mine;
		const audience = (scope: EditScope) =>
			scope === "project" ? t.sharedAudience : t.audience;
		const initial = await load();
		function values(
			fields: Description,
			name: string | null,
			header: Fields | null = null,
			compactWidth?: number,
			inline = false,
		) {
			function field(label: string, key: keyof Fields) {
				const f = fields[key];
				const owner = f.source.startsWith("group")
					? `${t.group}: ${name}`
					: t.role;
				const source = f.scope === null ? t.unset : `${t[f.scope]} · ${owner}`;
				const inherited = f.source.endsWith("-pi") ? " · Pi" : "";
				const base = header?.[key].value;
				const mark = base && f.value && f.value !== base ? " ◆" : "";
				const labelValue = `${label}: ${f.value ?? t.unknown}`;
				if (inline)
					return [
						ellipsize(
							`${labelValue}${mark} · ${source}`,
							compactWidth,
							inherited,
						),
					];
				return [
					ellipsize(labelValue, compactWidth, mark),
					ellipsize(`  ${source}`, compactWidth, inherited),
				];
			}
			return [...field(t.model, "model"), ...field("Thinking", "thinking")];
		}
		function component(
			redraw: () => void,
			close: () => void,
			height?: () => number,
		) {
			let details = false,
				query = "",
				cursor = 0;
			let { response, group, fileNotice } = initial;
			let dialog: "scope" | "discard" | "confirm" | Conflict | undefined;
			let requiredHeight: number | undefined;
			const choiceVisible = () =>
				requiredHeight !== undefined &&
				(height?.() ?? Infinity) >= requiredHeight;
			let editor: Editor | undefined;
			let affected: string[] = [];
			let busy = false,
				notice = "",
				offset = 0,
				choice = 0;
			type Option = {
				label: string;
				apply: () => Promise<Editor>;
				member?: string;
			};
			let restore: Description | undefined;
			async function previewMember(option?: Option) {
				restore = option?.member
					? (await option.apply()).members[choice]?.proposed
					: undefined;
			}
			let picker: Option[] | undefined;
			const subjectOf = (card: Editor) =>
				card.members.length ? { group: card.name } : { role: card.name };
			async function open(
				subject: { role: string } | { group: string },
				scope: EditScope = "personal",
			) {
				if (!operations.open) return;
				const { role: _, ...request } = { role: null, ...input };
				const result = await operations.open(request, subject, scope);
				if ("kind" in result) {
					if (editor && editor.scope !== scope) {
						notice = warning(result, true).join(" · ");
						return;
					}
					affected = result.affected ?? [];
					response = result;
					editor = undefined;
				} else editor = result;
			}
			async function change(card: Editor, key: string) {
				const delta = key === "\x1b[A" ? -1 : key === "\x1b[B" ? 1 : 0;
				if (dialog === "scope" || dialog === "discard") {
					if (delta) requiredHeight = undefined;
					choice = Math.max(0, Math.min(choice + delta, 1));
					if (key === "\x1b") dialog = undefined;
					if (key !== "\r") return;
					const discard = dialog === "discard";
					if (discard && choice === 1 && !choiceVisible()) return;
					requiredHeight = undefined;
					dialog = undefined;
					if (discard && choice === 0) return;
					const scope = discard
						? card.scope === "project"
							? "personal"
							: "project"
						: choice
							? "project"
							: "personal";
					if (card.scope === scope) return;
					if (!discard && card.changed) {
						dialog = "discard";
						choice = 0;
						return;
					}
					await open(subjectOf(card), scope);
					return;
				}
				if (picker) {
					choice = Math.max(0, Math.min(choice + delta, picker.length - 1));
					const option = picker[choice];
					if (delta) await previewMember(option);
					if (key === "\r" && option) editor = await option.apply();
					if (key === "\r" || key === "\x1b") picker = undefined;
					return;
				}
				const conflict = typeof dialog === "object" ? dialog : undefined;
				if (conflict) {
					if (delta) requiredHeight = undefined;
					choice = Math.max(0, Math.min(choice + delta, 1));
					if (key === "\x1b") dialog = undefined;
					if (key !== "\r" || !choiceVisible()) return;
					requiredHeight = undefined;
					dialog = undefined;
				}
				const keep = choice ? "draft" : "saved";
				if (delta) {
					offset = Math.max(0, offset + delta);
					return;
				}
				choice = offset = 0;
				restore = undefined;
				const confirming = dialog === "confirm";
				if (confirming) {
					if (key === "\r" && !choiceVisible()) return;
					requiredHeight = undefined;
					if (key === "\x1b") dialog = undefined;
					if (key !== "\r") return;
					dialog = undefined;
				}
				if (key === "\x1b") {
					editor = undefined;
					notice = "";
					({ response, group, fileNotice } = await load());
					rows = filter(response.kind === "list" ? response.groups : [], query);
					cursor = Math.min(cursor, Math.max(0, rows.length - 1));
					return;
				}
				if ((conflict || confirming || key === "s") && card.canSave) {
					if (card.scope === "project" && !confirming && !conflict) {
						requiredHeight = undefined;
						dialog = "confirm";
						return;
					}
					const result = conflict
						? await conflict.resolve(keep)
						: await card.save({ describeSharedChange: true });
					if (typeof result !== "string") {
						if ("resolve" in result) {
							requiredHeight = undefined;
							dialog = result;
							notice = "";
							return;
						}
						if ("kind" in result) {
							notice = [
								...(result.role ? [result.role] : []),
								...warning(result, true),
							].join(" · ");
							return;
						}
						editor = result;
						notice = t.review;
						return;
					}
					notice =
						result === "conflict"
							? t.collision
							: result === "saved"
								? `${t.saved} · ${scopeName(card.scope)}`
								: t[result];
					if (result === "saved") await open(subjectOf(card), card.scope);
					return;
				}
				notice = "";
				if (key === "p") {
					dialog = "scope";
					choice = card.scope === "project" ? 1 : 0;
					return;
				}
				if (key === "r") editor = await card.edit({});
				if (key === "u" && card.members.length) {
					picker = card.members.map(({ role }) => ({
						label: `${t.resetField} · ${role}`,
						member: role,
						apply: () => card.edit({ member: role }),
					}));
					await previewMember(picker[0]);
				}
				if (key === "m" || key === "t") {
					const field = key === "m" ? "model" : "thinking";
					const reset = await card.edit({ field });
					const fallback = values(
						reset.proposed,
						card.group,
						null,
						undefined,
						true,
					)[key === "m" ? 0 : 1];
					picker = [
						...(key === "m" ? card.models : card.levels).map((value) => ({
							label: value,
							apply: () => card.edit({ field, value }),
						})),
						{ label: t.follow, apply: () => card.edit({ field, value: "pi" }) },
						{
							label: `${t.resetField} · ${fallback}`,
							apply: async () => reset,
						},
					];
				}
			}
			let rows = filter(response.kind === "list" ? response.groups : [], query);
			function render(width: number) {
				const limit = height?.() ?? Infinity;
				requiredHeight = undefined;
				if (limit <= 0) return [];
				const lines = (...labels: string[]) =>
					labels.flatMap((label) => wrap(label, width));
				if (editor) {
					const card = editor;
					const title = `${card.members.length ? t.group : t.card}: ${card.name}`;
					const shared = card.scope === "project";
					if (typeof dialog === "object") {
						const { kind, name, field, saved, draft } = dialog;
						const describe = (value: string | undefined) =>
							value === "pi" ? t.follow : (value ?? t.resetField);
						const question = lines(
							t.which,
							scopeName(card.scope),
							`${kind === "groups" ? t.group : t.card}: ${name} · ${field === "model" ? t.model : "Thinking"}`,
							`${choice === 0 ? "›" : " "} ${t.alreadySaved}: ${describe(saved)}`,
							`${choice === 1 ? "›" : " "} ${t.myDraft}: ${describe(draft)}`,
							t.conflictKeys,
						);
						if (question.length > limit)
							return lines(t.enlarge).slice(0, limit);
						if (!busy) requiredHeight = question.length;
						return question;
					}
					if (dialog === "scope" || dialog === "discard") {
						const options =
							dialog === "scope"
								? (["personal", "project"] as const).map((scope) => [
										`${card.scope === scope ? "✓ " : ""}${scopeName(scope)}`,
										audience(scope),
									])
								: [[t.keep], [t.discard]];
						const prompt =
							dialog === "scope"
								? [t.where]
								: [
										scopeName(card.scope),
										`→ ${shared ? t.mine : t.shared}`,
										t.lost,
									];
						const choices = options.map(([label, ...help], i) => [
							`${i === choice ? "›" : " "} ${label}`,
							...help,
						]);
						const full = lines(
							ellipsize(title, width),
							...prompt,
							...choices.flat(),
							t.pick,
						);
						const selected = choices[choice]?.[0] ?? "";
						const compact = lines(...prompt, selected);
						if (compact.length > limit) {
							const rows = [ellipsize(selected, width)];
							if (dialog === "discard")
								rows.unshift(ellipsize(t.enlarge, width));
							return rows.slice(0, limit);
						}
						// Only a rendered choice with both scopes and the warning can drop a draft.
						if (!busy && dialog === "discard" && choice === 1)
							requiredHeight = compact.length;
						return full.length <= limit ? full : compact;
					}
					if (picker) {
						const hints = lines(
							scopeName(card.scope),
							audience(card.scope),
							t.pick,
						);
						const preview = restore
							? lines(...values(restore, card.group), ...warning(restore, true))
							: [];
						const room = Math.max(1, limit - hints.length - 1 - preview.length);
						const choices = picker.map(({ label }, i) =>
							lines(`${i === choice ? "›" : " "} ${label}`),
						);
						const before = choices.slice(0, choice).flat();
						const start = Math.max(
							0,
							before.length + (choices[choice]?.length ?? 0) - room,
						);
						return [
							ellipsize(title, width),
							...choices
								.flat()
								.slice(
									Math.min(start, before.length),
									Math.min(start, before.length) + room,
								),
							...preview,
							...hints,
						].slice(0, limit);
					}
					const personalWins = (fields: Fields) =>
						fields.model.scope === "personal" ||
						fields.thinking.scope === "personal";
					const showAssignment = (value?: string) =>
						value === "pi" ? t.follow : (value ?? t.noValue);
					const assigned = [
						`${t.model}: ${showAssignment(card.assignment.model)}`,
						`Thinking: ${showAssignment(card.assignment.thinking)}`,
					];
					const labels = lines(
						title,
						...(notice ? [notice] : []),
						...(card.fileNotice &&
						errors[card.fileNotice.code][0] !== card.current.reason
							? [t[card.fileNotice.code], card.fileNotice.address]
							: []),
						...(dialog === "confirm"
							? []
							: [
									t.current,
									...values(card.current, card.group),
									...warning(card.current, true),
								]),
						scopeName(card.scope),
						audience(card.scope),
						...(shared
							? [
									t.git,
									t.publish,
									card.destination,
									...(card.importsProject ? [t.importsProject] : []),
									...assigned,
								]
							: []),
						...(card.assignmentIssue &&
						card.assignmentIssue.reason !== card.proposed.reason
							? warning(card.assignmentIssue, true)
							: []),
						t.forecast,
						...values(card.proposed, card.group),
						...warning(card.proposed, true),
						...(shared &&
						(personalWins(card.proposed) ||
							card.members.some((row) => personalWins(row.proposed)))
							? [t.override]
							: []),
						...card.members.flatMap(({ role, proposed, projectOverride }) => [
							role,
							...values(proposed, card.group, card.proposed, undefined, true),
							...warning(proposed, true),
							...(shared &&
							(proposed.model.source.startsWith("role") ||
								proposed.thinking.source.startsWith("role"))
								? [t.exception]
								: []),
							...(projectOverride
								? (["model", "thinking"] as const).flatMap((field) => {
										const { before, after } = projectOverride;
										const value = after[field] ?? before[field];
										if (!value) return [];
										const action = after[field]
											? t.projectOverride
											: t.removeProjectOverride;
										return [
											`${action} · ${field === "model" ? t.model : "Thinking"}: ${showAssignment(value)}`,
										];
									})
								: []),
						]),
						...(!shared ? [t.mine, ...assigned] : []),
					);
					const hints =
						dialog === "confirm"
							? lines(t.confirm, t.scroll)
							: lines(
									t.fields,
									...(card.members.length ? [t.member] : []),
									`${card.canSave ? t.save : t.disabled} · ${t.cancel}`,
									`${t.scopeKey} · ${t.scroll}`,
								);
					if (dialog === "confirm") {
						if (limit <= hints.length) return lines(t.enlarge).slice(0, limit);
						if (!busy) requiredHeight = hints.length + 1;
					}
					const room = Math.max(1, limit - hints.length);
					offset = Math.max(0, Math.min(offset, labels.length - room));
					return [...labels.slice(offset, offset + room), ...hints].slice(
						0,
						limit,
					);
				}
				function shortPanel(
					labels: string[],
					fields: Description,
					hint: string,
				) {
					const notice = lines(
						...(fileNotice && errors[fileNotice.code][0] === fields.reason
							? []
							: warning(fields, details)),
						...(fileNotice ? [t[fileNotice.code], fileNotice.address] : []),
					).slice(0, limit - 1);
					const footer =
						wrap(hint, width).length === 1 ? hint : ellipsize(t.dismiss, width);
					return [
						...labels.slice(0, limit - 1 - notice.length),
						...notice,
						footer,
					];
				}
				if (response.kind === "denied") {
					const message =
						response.reason === errors.conflict[0]
							? [`${t.conflict}: ${response.role}`]
							: response.reason === errors.invalid[0]
								? [t.invalid]
								: warning(response, true);
					return lines(
						...(notice ? [notice] : []),
						...message,
						...(affected.length
							? [`${t.affected}: ${affected.join(", ")}`]
							: []),
						t.dismiss,
					).slice(0, limit);
				}
				const item = response.kind === "preview" ? response : rows[cursor];
				if (item && (details || response.kind === "preview")) {
					const card = (compactWidth?: number) =>
						lines(
							details
								? ellipsize(`${t.card}: ${item.role}`, compactWidth)
								: t.title,
							...(details ? [] : [ellipsize(`› ${item.role}`, compactWidth)]),
							...values(
								item.current,
								"group" in item ? item.group.name : group,
								null,
								compactWidth,
							),
							...warning(item.current, true),
							...(fileNotice &&
							errors[fileNotice.code][0] !== item.current.reason
								? [t[fileNotice.code], fileNotice.address]
								: []),
							details ? t.back : t.close,
						);
					const full = card();
					if (full.length <= limit) return full;
					const compact = card(width);
					if (compact.length <= limit) return compact;
					// Reserve space for the refusal and navigation before optional labels.
					const name = "group" in item ? item.group.name : group;
					const short = lines(
						ellipsize(`${details ? `${t.card}:` : "›"} ${item.role}`, width),
						...values(item.current, name, null, width, details || limit < 7),
					);
					return shortPanel(short, item.current, details ? t.back : t.close);
				}
				if (response.kind !== "list") return [];
				const hasConflict = response.conflicts.length > 0;
				const diagnostics = [
					...(fileNotice ? [t[fileNotice.code], fileNotice.address] : []),
					...response.conflicts.map((id) => `${t.conflict}: ${id}`),
					...response.malformed.map((file) => `${t.malformed}: ${file}`),
				];
				function introduction(space: number, searchable: boolean) {
					if (space <= 0) return [];
					const active = searchable && query !== "";
					const search = [`${t.filter}: ${query}`, t.reset];
					const labels = [t.title];
					if (searchable) {
						if (active) labels.unshift(...search);
						else labels.push(...search);
						labels.push(t.difference);
					}
					// Count messages, not wrapped lines. Keep active search ahead of optional hints.
					const reserved = Math.min(
						space - (diagnostics.length ? 1 : 0),
						active ? search.length : 1,
					);
					const slots = space - reserved;
					const hidden =
						diagnostics.length > slots ? diagnostics.length - slots + 1 : 0;
					const notices = diagnostics
						.slice(0, diagnostics.length - hidden)
						.flatMap((label) => {
							if (label === fileNotice?.address) {
								const address = wrap(label, width);
								if (diagnostics.length - 1 + address.length <= slots)
									return address;
							}
							return [ellipsize(label, width)];
						});
					if (hidden) {
						const label =
							slots === 1 && hasConflict
								? `${t.conflict} · ${t.hidden}`
								: t.hidden;
						notices.push(ellipsize(label, width, `: ${hidden}`));
					}
					return [
						...labels
							.slice(0, space - notices.length)
							.map((label) => ellipsize(label, width)),
						...notices,
					];
				}
				const selected = rows[cursor];
				if (!selected) {
					const state = response.groups.length
						? lines(t.noMatch, t.dismiss)
						: lines(t.empty, t.hint, t.dismiss);
					return [
						...introduction(limit - state.length, response.groups.length > 0),
						...state,
					].slice(0, limit);
				}
				function groupTitle(
					row: (typeof rows)[number],
					compactWidth?: number,
					status = "",
				) {
					const { name, roles } = row.group;
					const count = query ? `${row.found} / ${roles.length}` : roles.length;
					const suffix = ` · ${count}${status ? `  ${status}` : ""}`;
					if (
						status &&
						compactWidth !== undefined &&
						suffix.length + 2 > compactWidth
					)
						return ellipsize(status, compactWidth);
					return ellipsize(name ?? t.ungrouped, compactWidth, suffix);
				}
				function entry(
					row: (typeof rows)[number],
					selected: boolean,
					compactWidth?: number,
				) {
					const { name, header } = row.group;
					return {
						heading: lines(
							groupTitle(row, compactWidth),
							...(header ? values(header, name, null, compactWidth) : []),
							...(header ? warning(header, false) : []),
						),
						body: lines(
							ellipsize(`${selected ? "›" : " "} ${row.role}`, compactWidth),
							...values(row.current, name, header, compactWidth),
							...warning(row.current, false),
						),
					};
				}
				const footer = lines(operations.open ? t.editKeys : t.navigate);
				const room = limit - footer.length;
				let { heading, body } = entry(selected, true);
				// Compact the selection before dropping an active filter or the first notice.
				const reserved = (query ? 2 : 0) + (diagnostics.length ? 1 : 0);
				if (heading.length + body.length > room - reserved)
					({ heading, body } = entry(selected, true, width));
				const available = room - heading.length - body.length;
				if (available <= 0 && diagnostics.length) {
					const hidden = `${t.hiddenShort}: ${diagnostics.length}`;
					heading[0] = groupTitle(
						selected,
						width,
						hasConflict ? `${t.conflict}  ${hidden}` : hidden,
					);
				}
				if (query && available <= (diagnostics.length ? 1 : 0)) {
					const name = ellipsize(`› ${selected.role}`, Math.floor(width / 2));
					body[0] = ellipsize(`${name} · ${t.filter}: ${query}`, width);
				}
				if (available < 0) {
					if (selected.current.reason || fileNotice) {
						if (!fileNotice && body.length + 1 <= room)
							return [
								...heading.slice(0, room - body.length),
								...body,
								...footer,
							];
						const short = [
							...heading.slice(0, 1),
							...body.slice(0, 1),
							...values(
								selected.current,
								selected.group.name,
								selected.group.header,
								width,
								true,
							),
						];
						return shortPanel(short, selected.current, t.navigate);
					}
					const head = heading.slice(
						0,
						Math.min(heading.length, Math.floor(limit / 2)),
					);
					return [...head, ...body].slice(0, limit);
				}
				const intro = introduction(available, true);
				const capacity = room - intro.length;
				const page: string[] = [];
				for (const [i, row] of rows.entries()) {
					const section = i === cursor ? { heading, body } : entry(row, false);
					const showHeader = rows[i - 1]?.group !== row.group;
					if (
						page.length +
							section.body.length +
							(showHeader ? section.heading.length : 0) >
						capacity
					) {
						if (i > cursor) break;
						page.length = 0;
					}
					if (!page.length || showHeader) page.push(...section.heading);
					page.push(...section.body);
				}
				return [...intro, ...page, ...footer];
			}
			return {
				render(width: number) {
					const rows = render(width);
					if (busy && rows.length) rows[0] = ellipsize(t.busy, width);
					return rows;
				},
				handleInput(key: string) {
					if (busy) return;
					const active = response.kind === "preview" ? response : rows[cursor];
					const named = active && "group" in active ? active.group.name : group;
					let pending: Promise<void> | undefined;
					if (editor) pending = change(editor, key);
					else if (operations.open && active && response.kind !== "denied") {
						if (key === "\r") pending = open({ role: active.role });
						else if (key === "\x1b[C" && named)
							pending = open({ group: named });
					}
					if (pending) {
						busy = true;
						redraw();
						return pending
							.catch(() => {
								notice = t.writeFailed;
							})
							.finally(() => {
								busy = false;
								redraw();
							});
					}
					if (key === "\x1b" && !details) return close();
					if (response.kind === "denied") return;
					if (key === "\x1b") details = false;
					else if (
						key === "\r" &&
						(response.kind === "preview" || rows[cursor])
					)
						details = true;
					else if (!details && response.kind === "list") {
						if (key === "\x1b[A") cursor = Math.max(0, cursor - 1);
						else if (key === "\x1b[B")
							cursor = Math.max(0, Math.min(rows.length - 1, cursor + 1));
						else {
							if (key === "\x15") query = "";
							else if (key === "\x7f" || key === "\b")
								query = query.slice(
									0,
									graphemes.segment(query).containing(query.length - 1)?.index,
								);
							else if (!/\p{Cc}/u.test(key)) query += key;
							else return;
							cursor = 0;
							rows = filter(response.groups, query);
						}
					} else return;
					redraw();
				},
				invalidate() {},
			};
		}
		return { response: initial.response, component };
	};
}
export function registerMenu(
	pi: Pick<ExtensionAPI, "registerCommand">,
	open: (cwd: string) => ReturnType<ReturnType<typeof bindMenu>>,
) {
	pi.registerCommand("agent-models", {
		async handler(_args, ctx) {
			const { component } = await open(ctx.cwd);
			await ctx.ui.custom<void>((tui, _theme, _keys, done) =>
				component(
					() => tui.requestRender(),
					done,
					// Pi also renders the status and footer around a custom component.
					() => Math.max(1, (tui.terminal?.rows ?? Infinity) - 3),
				),
			);
		},
	});
}
