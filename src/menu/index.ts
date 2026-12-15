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
	Language,
	LanguageConflict,
	LanguageMode,
	LanguageState,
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

// Normalize legacy, application-cursor, Kitty and modifyOtherKeys sequences
// once. Modified keys and release events must not trigger plain actions.
function decodeKey(data: string) {
	if (data === "\n" || data === "\x1bOM") return "\r";
	if (data === "\x1b" || !data.startsWith("\x1b")) return data;
	const sequence = data.slice(1);
	const arrow = /^(?:O|\[(?:1(?:;(\d+)(?::[12])?)?)?)([ABCD])$/.exec(sequence);
	const kitty = /^\[(\d+)(?::\d*){0,2}(?:;(\d+)(?::[12])?)?u$/.exec(sequence);
	const other = /^\[27;(\d+);(\d+)~$/.exec(sequence);
	if (!arrow && !kitty && !other) return;
	const encoded = Number(arrow?.[1] ?? kitty?.[2] ?? other?.[1] ?? 1);
	if (encoded < 1 || encoded > 256) return;
	// Kitty encodes modifiers plus one; Caps Lock and Num Lock are state.
	const modifiers = (encoded - 1) & ~(64 | 128);
	const n = Number(kitty?.[1] ?? other?.[2]);
	if (modifiers === 4 && n === 117) return "\x15";
	if (modifiers) return;
	if (arrow) return `\x1b[${arrow[2]}`;
	if (n === 57414) return "\r";
	if (n >= 57417 && n <= 57420) return `\x1b[${"DCAB"[n - 57417]}`;
	if (n <= 0x10ffff && !(n >= 0xd800 && n <= 0xf8ff))
		return String.fromCodePoint(n);
}
const direction = (key: string) =>
	key === "\x1b[A" ? -1 : key === "\x1b[B" ? 1 : 0;
function search(query: string, key: string) {
	if (key === "\x15") return "";
	if (key === "\x7f" || key === "\b")
		return query.slice(
			0,
			graphemes.segment(query).containing(query.length - 1)?.index,
		);
	if (!/\p{Cc}/u.test(key)) return query + key;
	return query;
}
function matches(query: string) {
	const parts = query.toLowerCase().split(/[\s._/-]+/u);
	return (name: string) =>
		parts.every((part) => name.toLowerCase().includes(part));
}
function filter(groups: Group[], query: string, collapsed: Set<string | null>) {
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
const modes: LanguageMode[] = ["auto", "en", "ru"];
const languageName = { en: "English", ru: "Русский" };
function translations(state: LanguageState | undefined, fallback?: Language) {
	const language =
		state?.mode === "auto"
			? (fallback ?? state.auto)
			: (state?.mode ?? fallback);
	return language === "ru" ? ru : en;
}
export function bindMenu(operations: Operations) {
	return async (
		input: Input | DiscoveryInput | ListInput,
		language?: Language,
	) => {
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
		const [initial, initialLanguage] = await Promise.all([
			load(),
			operations.language?.(),
		]);
		function component(
			redraw: () => void,
			close: () => void,
			height?: () => number,
		) {
			let t = translations(initialLanguage, language);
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
				const warnings: Record<string, string[]> = {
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
					[errors.changed[0]]: [t.changed],
				};
				const message = warnings[reason] ?? [t.unverified, t.verifyChild];
				return card ? message : message.slice(0, 1);
			}
			const scopeName = (scope: EditScope) =>
				scope === "project" ? t.shared : t.mine;
			const audience = (scope: EditScope) =>
				scope === "project" ? t.sharedAudience : t.audience;

			function values(
				fields: Description,
				name: string | null,
				differences: (keyof Fields)[] | null = null,
				compactWidth?: number,
				inline = false,
			) {
				function field(label: string, key: keyof Fields) {
					const f = fields[key];
					const owner = f.source.startsWith("group")
						? `${t.group}: ${name}`
						: t.role;
					const source =
						f.scope === null ? t.unset : `${t[f.scope]} · ${owner}`;
					const inherited = f.source.endsWith("-pi") ? " · Pi" : "";
					const mark = differences?.includes(key) ? " ◆" : "";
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
			let details = false,
				query = "",
				cursor = 0;
			let { response, group, fileNotice } = initial;
			let dialog: "scope" | "discard" | "confirm" | Conflict | undefined;
			let requiredHeight: number | undefined;
			let conflictOffset = 0;
			const choiceVisible = () =>
				requiredHeight !== undefined &&
				(height?.() ?? Infinity) >= requiredHeight;
			let editor: Editor | undefined;
			let affected: string[] = [];
			let busy = false,
				offset = 0,
				choice = 0;
			let notice: (() => string) | undefined;
			const collapsed = new Set<string | null>(),
				filteredCollapsed = new Set<string | null>();
			const folds = () => (query ? filteredCollapsed : collapsed);
			const filtered = () =>
				filter(response.kind === "list" ? response.groups : [], query, folds());
			let rows = filtered(),
				onHeader = false;
			let modelQuery = "",
				modelCursor = 0,
				modelOffset = 0,
				pickerOffset = 0;
			let profile = initialLanguage;
			let settings:
				| "button"
				| "menu"
				| "language"
				| LanguageConflict
				| undefined;
			let languageChoice = 0,
				answer = 0,
				languageNotice = "";
			const modeName = (mode: LanguageMode) =>
				mode === "auto"
					? `Auto — ${languageName[language ?? profile?.auto ?? "en"]}`
					: languageName[mode];
			function showLanguages(state: LanguageState) {
				profile = state;
				t = translations(profile, language);
				languageChoice = modes.indexOf(profile.mode);
				languageNotice = "";
				requiredHeight = undefined;
				settings = "language";
			}
			function configure(key: string) {
				if (!profile) return;
				const delta = direction(key);
				if (!settings) {
					settings = "button";
					return;
				}
				if (key === "\t" || key === "\x1b") {
					requiredHeight = undefined;
					if (profile.save) profile.discardAnswer();
					languageNotice = "";
					settings =
						typeof settings === "object"
							? "language"
							: settings === "button" || key === "\t"
								? undefined
								: "button";
					return;
				}
				if (settings === "button") {
					if (delta) {
						settings = undefined;
						languageNotice = "";
					}
					if (key === "\r") settings = "menu";
					return;
				}
				if (settings === "menu") {
					if (key !== "\r") return;
					if (!profile.save && operations.language)
						return operations.language().then(showLanguages);
					showLanguages(profile);
					return;
				}
				if (delta) {
					requiredHeight = undefined;
					if (settings === "language") {
						const next = Math.max(
							0,
							Math.min(languageChoice + delta, modes.length - 1),
						);
						if (next !== languageChoice && profile.save) {
							profile.discardAnswer();
							languageNotice = "";
						}
						languageChoice = next;
					} else answer = Math.max(0, Math.min(answer + delta, 1));
					return;
				}
				if (key !== "\r") return;
				if (!profile.save) {
					settings = "menu";
					return;
				}
				if (!choiceVisible()) return;
				requiredHeight = undefined;
				const pending =
					settings === "language"
						? profile.save(modes[languageChoice] ?? "auto")
						: settings.resolve(answer ? "draft" : "saved");
				return pending.then((result) => {
					if (typeof result === "string") {
						languageNotice = result === "locked" ? t.languageLocked : t[result];
						settings = "language";
						return;
					}
					if ("resolve" in result) {
						settings = result;
						answer = 0;
						languageNotice = "";
						return;
					}
					profile = result;
					t = translations(result, language);
					settings = "button";
					languageNotice = `${t.languageSaved}: ${modeName(result.mode)}`;
					offset = 0;
				});
			}
			type Option = {
				selected?: boolean;
				model?: boolean;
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
			let models: Option[] | undefined;
			function filterModels(options: Option[]) {
				const match = matches(modelQuery);
				picker = modelQuery
					? options.filter((item) => item.model && match(item.label))
					: options;
				choice = modelCursor = Math.min(
					modelCursor,
					Math.max(0, picker.length - 1),
				);
			}
			const subjectOf = (card: Editor) =>
				card.members.length ? { group: card.name } : { role: card.name };
			const canReload = () =>
				response.kind === "denied"
					? response.reason !== errors.invalid[0]
					: response.kind === "list" && !response.groups.length;
			async function reload() {
				affected = [];
				notice = undefined;
				({ response, group, fileNotice } = await load());
				rows = filtered();
				cursor = Math.min(cursor, Math.max(0, rows.length - 1));
				const active = rows[cursor];
				onHeader =
					!!active?.folded ||
					!!(
						onHeader &&
						active?.group.name &&
						active.group !== rows[cursor - 1]?.group
					);
			}
			async function open(
				subject: { role: string } | { group: string },
				scope: EditScope = "personal",
			) {
				if (!operations.open) return;
				const { role: _, ...request } = { role: null, ...input };
				const result = await operations.open(request, subject, scope);
				if ("kind" in result) {
					if (editor && editor.scope !== scope) {
						notice = () => warning(result, true).join(" · ");
						return;
					}
					affected = result.affected ?? [];
					response = result;
					editor = undefined;
				} else editor = result;
			}
			async function change(card: Editor, key: string) {
				const delta = direction(key);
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
					if (delta) {
						pickerOffset = 0;
						await previewMember(option);
					}
					if (key === "\r" && option) editor = await option.apply();
					if ((key === "\r" && option) || key === "\x1b") {
						if (models) modelOffset = pickerOffset;
						picker = undefined;
						models = undefined;
					}
					return;
				}
				const conflict = typeof dialog === "object" ? dialog : undefined;
				if (conflict) {
					if (key === "\x1b[D" || key === "\x1b[C") {
						requiredHeight = undefined;
						conflictOffset = Math.max(
							0,
							conflictOffset + (key === "\x1b[D" ? -1 : 1),
						);
						return;
					}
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
					await reload();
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
							conflictOffset = 0;
							notice = undefined;
							return;
						}
						if ("kind" in result) {
							notice = () =>
								[
									...(result.role ? [result.role] : []),
									...warning(result, true),
								].join(" · ");
							return;
						}
						editor = result;
						notice = () => t.review;
						return;
					}
					notice = () =>
						result === "conflict"
							? t.collision
							: result === "saved"
								? `${t.saved} · ${scopeName(card.scope)}`
								: t[result];
					if (result === "saved") await open(subjectOf(card), card.scope);
					return;
				}
				notice = undefined;
				if (key === "p") {
					dialog = "scope";
					choice = card.scope === "project" ? 1 : 0;
					return;
				}
				if (key === "r") editor = await card.edit({});
				if (key === "u" && card.members.length) {
					pickerOffset = 0;
					picker = card.members.map(({ role }) => ({
						label: `${t.resetField} · ${role}`,
						member: role,
						apply: () => card.edit({ member: role }),
					}));
					await previewMember(picker[0]);
				}
				if (key === "m" || key === "t") {
					pickerOffset = key === "m" ? modelOffset : 0;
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
							model: key === "m",
							selected: card.assignment[field] === value,
							apply: () => card.edit({ field, value }),
						})),
						{
							label: t.follow,
							selected: card.assignment[field] === "pi",
							apply: () => card.edit({ field, value: "pi" }),
						},
						{
							label: `${t.resetField} · ${fallback}`,
							selected: card.assignment[field] === undefined,
							apply: async () => reset,
						},
					];
					if (key === "m") {
						models = picker;
						filterModels(models);
					}
				}
			}

			function render(width: number) {
				const limit = height?.() ?? Infinity;
				requiredHeight = undefined;
				if (limit <= 0) return [];
				const lines = (...labels: string[]) =>
					labels.flatMap((label) => wrap(label, width));
				function visibleChoices(...labels: string[]) {
					const question = lines(...labels);
					if (question.length > limit) return lines(t.enlarge).slice(0, limit);
					requiredHeight = question.length;
					return question;
				}
				if (settings === "menu")
					return lines(t.settings, "› Language / Язык", t.openSettings).slice(
						0,
						limit,
					);
				if (settings === "language")
					return visibleChoices(
						"Language / Язык",
						t.profile,
						...(profile?.save
							? [
									...modes.map(
										(mode, i) =>
											`${i === languageChoice ? "›" : " "} ${mode === profile?.mode ? "✓ " : ""}${modeName(mode)}`,
									),
									...(languageNotice ? [languageNotice] : []),
									t.pick,
								]
							: [t.languageRead, t.back]),
					);
				if (typeof settings === "object") {
					return visibleChoices(
						"Language / Язык",
						t.profile,
						t.which,
						`${answer === 0 ? "›" : " "} ${t.alreadySaved}: ${modeName(settings.saved)}`,
						`${answer === 1 ? "›" : " "} ${t.myDraft}: ${modeName(settings.draft)}`,
						t.conflictKeys,
					);
				}
				if (editor) {
					const card = editor;
					const title = `${card.members.length ? t.group : t.card}: ${card.name}`;
					const shared = card.scope === "project";
					if (typeof dialog === "object") {
						const { kind, name, field, saved, draft } = dialog;
						const describe = (value: string | undefined) =>
							value === "pi" ? t.follow : (value ?? t.resetField);
						const subject = kind === "groups" ? t.group : t.card;
						const label = field === "model" ? t.model : "Thinking";
						const current = `${choice === 0 ? "›" : " "} ${t.alreadySaved}`;
						const mine = `${choice === 1 ? "›" : " "} ${t.myDraft}`;
						const question = [
							t.which,
							scopeName(card.scope),
							`${subject}: ${name} · ${label}`,
							`${current}: ${describe(saved)}`,
							`${mine}: ${describe(draft)}`,
							t.conflictKeys,
						];
						if (lines(...question).length <= limit)
							return visibleChoices(...question);

						// Scroll the three names together, never the selection or action labels.
						const heading = [
							t.which,
							scopeName(card.scope),
							`${subject} · ${label}`,
						];
						const hints = [t.longModel, t.conflictKeys];
						const who = lines(name);
						const before = lines(describe(saved));
						const after = lines(describe(draft));
						const progress = (title: string, value: string[], end: number) =>
							`${title} ${Math.min(end, value.length)}/${value.length}`;
						const fixed = lines(
							...heading,
							progress(current, before, Infinity),
							progress(mine, after, Infinity),
							...hints,
						);
						const room = Math.floor((limit - fixed.length) / 3);
						if (room < 1) return lines(t.enlarge).slice(0, limit);
						conflictOffset = Math.min(
							conflictOffset,
							Math.max(room, who.length, before.length, after.length) - room,
						);
						const portion = (part: string[]) => {
							const start = Math.min(
								conflictOffset,
								Math.max(0, part.length - room),
							);
							return part.slice(start, start + room);
						};
						return visibleChoices(
							...heading,
							...portion(who),
							progress(current, before, conflictOffset + room),
							...portion(before),
							progress(mine, after, conflictOffset + room),
							...portion(after),
							...hints,
						);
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
						if (dialog === "discard" && choice === 1)
							requiredHeight = compact.length;
						return full.length <= limit ? full : compact;
					}
					if (picker) {
						const hints = lines(
							...(models
								? [ellipsize(`${t.filter}: ${modelQuery}`, width), t.reset]
								: []),
							scopeName(card.scope),
							audience(card.scope),
							t.pick,
						);
						const preview = restore
							? lines(...values(restore, card.group), ...warning(restore, true))
							: [];
						const room = Math.max(1, limit - hints.length - 1 - preview.length);
						const choices = picker.map(({ label, selected }, i) =>
							lines(
								`${i === choice ? "›" : " "} ${label}${selected ? " ✓" : ""}`,
							),
						);
						const focused = choices[choice];
						if (focused && focused.length > room) {
							const help = lines(t.longModel);
							const count = Math.max(1, room - help.length);
							pickerOffset = Math.min(pickerOffset, focused.length - count);
							return [
								ellipsize(title, width),
								...focused.slice(pickerOffset, pickerOffset + count),
								...help,
								...preview,
								...hints,
							].slice(0, limit);
						}
						const before = choices.slice(0, choice).flat();
						const start = Math.max(
							0,
							before.length + (choices[choice]?.length ?? 0) - room,
						);
						return [
							ellipsize(title, width),
							...(!choices.length
								? lines(t.noMatch)
								: choices
										.flat()
										.slice(
											Math.min(start, before.length),
											Math.min(start, before.length) + room,
										)),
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
						...(notice ? [notice()] : []),
						title,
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
						...card.members.flatMap(
							({ role, proposed, projectOverride, differences }) => [
								role,
								...values(proposed, card.group, differences, undefined, true),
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
							],
						),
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
									...(profile && !settings ? [t.settings] : []),
								);
					if (dialog === "confirm") {
						if (limit <= hints.length) return lines(t.enlarge).slice(0, limit);
						requiredHeight = hints.length + 1;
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
						...(notice ? [notice()] : []),
						...(profile && !settings ? [t.settings] : []),
						...message,
						...(affected.length
							? [`${t.affected}: ${affected.join(", ")}`]
							: []),
						...(canReload() ? [t.retryRead] : []),
						t.dismiss,
					).slice(0, limit);
				}
				const item = response.kind === "preview" ? response : rows[cursor];
				if (item && (details || response.kind === "preview")) {
					const hint = details
						? t.back
						: operations.open
							? group
								? t.singleKeys
								: t.editKeys
							: t.close;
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
							hint,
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
					return shortPanel(short, item.current, hint);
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
					const labels = [
						t.title,
						...(profile && !settings ? [t.settings] : []),
					];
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
						: lines(t.empty, t.hint, t.retryRead, t.dismiss);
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
					return ellipsize(
						`${row === selected && onHeader && !settings ? "› " : ""}${name ?? t.ungrouped}`,
						compactWidth,
						suffix,
					);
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
						body: row.folded
							? []
							: lines(
									ellipsize(
										`${selected && !onHeader && !settings ? "›" : " "} ${row.role}`,
										compactWidth,
									),
									...values(row.current, name, row.differences, compactWidth),
									...warning(row.current, false),
								),
					};
				}
				const hint = operations.open
					? onHeader
						? t.groupKeys
						: t.editKeys
					: selected.folded
						? t.dismiss
						: t.navigate;
				let { heading, body } = entry(selected, true);
				const reserved = (query ? 2 : 0) + (diagnostics.length ? 1 : 0);
				let footer = lines(hint);
				if (selected.group.name) {
					const controls = lines(
						selected.folded ? t.expand : t.fold,
						operations.open || selected.folded ? hint : t.close,
					);
					const space = limit - heading.length - body.length - reserved;
					if (operations.open || selected.folded || controls.length <= space)
						footer = controls;
				}
				const room = limit - footer.length;
				// Compact the selection before dropping an active filter or the first notice.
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
				if (
					query &&
					!selected.folded &&
					available <= (diagnostics.length ? 1 : 0)
				) {
					const name = ellipsize(
						`${onHeader ? " " : "›"} ${selected.role}`,
						Math.floor(width / 2),
					);
					body[0] = ellipsize(`${name} · ${t.filter}: ${query}`, width);
				}
				if (available < 0) {
					if (selected.folded)
						return [...heading.slice(0, Math.max(1, room)), ...footer].slice(
							0,
							limit,
						);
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
							selected.differences,
							width,
							true,
						),
					];
					if (selected.current.reason || fileNotice)
						return shortPanel(short, selected.current, hint);
					if (room === 1 && !onHeader) short.shift();
					return [...short.slice(0, Math.max(0, room)), ...footer].slice(
						0,
						limit,
					);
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
			function navigate(key: string) {
				const active = rows[cursor];
				if (key === "\x1b[D" || key === "\x1b[C") {
					if (!active?.group.name || active.folded === (key === "\x1b[D"))
						return;
					if (key === "\x1b[D") folds().add(active.group.name);
					else folds().delete(active.group.name);
					rows = filtered();
					cursor = rows.findIndex((row) => row.group === active.group);
					onHeader = !!operations.open || key === "\x1b[D";
					return;
				}
				if (key === "\x1b[A") {
					if (
						!onHeader &&
						active?.group.name &&
						operations.open &&
						rows[cursor - 1]?.group !== active.group
					)
						onHeader = true;
					else if (cursor > 0) {
						cursor--;
						onHeader = !!rows[cursor]?.folded;
					}
					return;
				}
				if (key === "\x1b[B") {
					if (onHeader && !active?.folded) onHeader = false;
					else if (cursor < rows.length - 1) {
						cursor++;
						const row = rows[cursor];
						onHeader =
							!!row?.folded ||
							!!(
								operations.open &&
								row?.group.name &&
								row.group !== active?.group
							);
					}
					return;
				}
				const next = search(query, key);
				if (next === query) return;
				query = next;
				filteredCollapsed.clear();
				cursor = 0;
				rows = filtered();
				onHeader = !!rows[0]?.folded;
			}
			return {
				render(width: number) {
					if (busy) return wrap(t.busy, width).slice(0, height?.() ?? Infinity);
					const rows = render(width);
					const top =
						settings === "button"
							? [`› ${t.settings}`, languageNotice].filter(Boolean)
							: [];
					if (profile && !profile.save && !settings && !editor && !details)
						top.push(t.languageRead);

					return [...top.flatMap((label) => wrap(label, width)), ...rows].slice(
						0,
						height?.() ?? Infinity,
					);
				},
				handleInput(data: string) {
					if (busy) return;
					const key = decodeKey(data);
					if (key === undefined) return;
					// Pi can deliver a burst of typed characters in one event loop turn.
					if (picker && (key === "\x1b[D" || key === "\x1b[C")) {
						pickerOffset = Math.max(
							0,
							pickerOffset + (key === "\x1b[D" ? -1 : 1),
						);
						redraw();
						return;
					}
					if (models && picker && key !== "\r" && key !== "\x1b") {
						pickerOffset = 0;
						const next = search(modelQuery, key);
						if (next !== modelQuery) {
							modelQuery = next;
							modelCursor = 0;
							filterModels(models);
						} else {
							const delta = direction(key);
							choice = modelCursor = Math.max(
								0,
								Math.min(choice + delta, picker.length - 1),
							);
						}
						redraw();
						return;
					}
					const active = response.kind === "preview" ? response : rows[cursor];
					let pending: Promise<void> | undefined;
					if (
						profile &&
						(settings || (key === "\t" && !picker && !dialog && !details))
					) {
						pending = configure(key);
						if (!pending) return redraw();
					} else if (editor) pending = change(editor, key);
					else if (key === "\r" && canReload()) pending = reload();
					else if (operations.open && active && response.kind !== "denied") {
						if (response.kind === "preview" && key === "g" && group)
							pending = open({ group });
						else if (key === "\r")
							pending =
								onHeader && "group" in active && active.group.name
									? open({ group: active.group.name })
									: open({ role: active.role });
					}
					if (pending) {
						busy = true;
						redraw();
						return pending
							.catch(() => {
								notice = () => t.writeFailed;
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
						(response.kind === "preview" || (!onHeader && rows[cursor]))
					)
						details = true;
					else if (!details && response.kind === "list") {
						navigate(key);
					} else return;
					redraw();
				},
				invalidate() {
					requiredHeight = undefined;
				},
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
			await ctx.ui.custom<void>((tui, _theme, _keys, done) => {
				// The profile (and thus the locale) is itself part of the initial read.
				const height = () => Math.max(1, (tui.terminal?.rows ?? Infinity) - 3);
				let panel:
					| ReturnType<Awaited<ReturnType<typeof open>>["component"]>
					| undefined;
				let closed = false,
					failed = false;
				const redraw = () => {
					if (!closed) tui.requestRender();
				};
				const close = () => {
					closed = true;
					done();
				};
				open(ctx.cwd).then(
					({ component }) => {
						panel = component(redraw, close, height);
						redraw();
					},
					() => {
						failed = true;
						redraw();
					},
				);
				return {
					render(width) {
						if (panel) return panel.render(width);
						return [en, ru]
							.flatMap((t) => wrap(failed ? t.readFailed : t.loading, width))
							.slice(0, height());
					},
					handleInput(data) {
						if (panel) return panel.handleInput(data);
						if (decodeKey(data) === "\x1b") close();
					},
					invalidate() {
						panel?.invalidate();
					},
				};
			});
		},
	});
}
