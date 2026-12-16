import type {
	ExtensionAPI,
	Theme,
	ThemeColor,
} from "@earendil-works/pi-coding-agent";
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
// Pi is not a runtime dependency. Reserve two cells outside known narrow text.
function cells(segment: string) {
	if (/^[ -~\u00a0-\u04ff›↑↓←→◆…▾▸▴✓⚙─—][\u0300-\u036f]*$/u.test(segment))
		return 1;
	return /^\p{RGI_Emoji}$/v.test(segment) ? 2 : 2 * [...segment].length;
}
function measure(text: string) {
	let used = 0;
	for (const { segment } of graphemes.segment(text)) used += cells(segment);
	return used;
}
function wrap(line: string, width: number) {
	const lines: string[] = [];
	let text = "",
		used = 0;
	for (const { segment } of graphemes.segment(line.replace(/\p{Cc}/gu, "?"))) {
		const size = cells(segment);
		if (used + size > width && text) {
			lines.push(text);
			text = "";
			used = 0;
		}
		text += size > width ? "?" : segment;
		used += size > width ? 1 : size;
	}
	return [...lines, text];
}
function ellipsize(text: string, width?: number, suffix = "") {
	text = text.replace(/\p{Cc}/gu, "?");
	if (width !== undefined && width <= 0) return "";
	if (width === undefined || measure(text + suffix) <= width)
		return text + suffix;
	const room = width - measure(suffix) - 1;
	if (room < 0) return ellipsize(text + suffix, width);
	if (!room) return `…${suffix}`;
	const [prefix] = wrap(text, room);
	return `${prefix}…${suffix}`;
}

type Label = {
	text: string;
	color: ThemeColor;
	bold?: boolean;
	source?: Label;
	mark?: string;
	active?: boolean;
};
type Line = string | Label;
type CardAction = "p" | "m" | "t" | "r" | "u" | "s";
type CardStop = { action?: CardAction; top: number };

// Non-interactive pages bridge gaps between controls without skipping wrapped text.
function cardStops(
	anchors: { action: CardAction; row: number }[],
	length: number,
	room: number,
) {
	const stops: CardStop[] = [];
	const bottom = Math.max(0, length - room);
	function add(action: CardAction, top: number) {
		let start = stops.at(-1)?.top ?? 0;
		if (!stops.length && top > 0) stops.push({ top: 0 });
		while (start + room < top) {
			start += Math.max(1, room - 1);
			stops.push({ top: start });
		}
		stops.push({ action, top });
	}
	for (const { action, row } of anchors) {
		const top = row < room ? 0 : row - Math.floor(room / 2);
		add(action, Math.min(top, bottom));
	}
	add("s", bottom);
	return stops;
}
const muted = (text: string): Label => ({ text, color: "muted" });
const heading = (text: string): Label => ({
	text,
	color: "accent",
	bold: true,
});
const alert = (text: string): Label => ({ text, color: "warning" });
const option = (text: string, active: boolean, selected = false): Label => ({
	text: `${active ? "›" : " "} ${text}`,
	active,
	color: active ? "accent" : selected ? "success" : "text",
	bold: active || selected,
});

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
			theme?: Theme,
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

			function fieldLabels(
				fields: Description,
				name: string | null,
				differences?: (keyof Fields)[] | null,
			) {
				function field(key: keyof Fields) {
					const f = fields[key];
					const group = f.source.startsWith("group");
					const owner = group ? `${t.group}: ${name}` : t.role;
					const area =
						f.scope === "personal"
							? t.shortPersonal
							: f.scope === "session"
								? t.shortSession
								: t.project;
					const source =
						f.scope === null ? t.unset : `${t[f.scope]} · ${owner}`;
					const compact =
						f.scope === null ||
						(group && (name === t.role || name === `${t.role} · Pi`))
							? source
							: `${area} · ${group ? name : t.role}`;
					const inherited = f.source.endsWith("-pi") ? " · Pi" : "";
					const mark = differences?.includes(key) ? " ◆" : "";
					const value = f.value ?? t.unknown;
					const label = `${key === "model" ? t.model : "Thinking"}: ${value}`;
					const color: ThemeColor =
						f.scope === "personal"
							? "success"
							: f.scope === "session"
								? "customMessageLabel"
								: "muted";
					return { key, value, label, mark, source, compact, inherited, color };
				}
				return [field("model"), field("thinking")] as const;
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
			let initialMembers = new Map<string, Description>();
			let focus: CardStop = { action: "m", top: 0 };
			let stops: CardStop[] = [];
			let reviewSize = "",
				reviewed = 0;
			let affected: string[] = [];
			let busy = false,
				offset = 0,
				choice = 0;
			let notice: (() => Label) | undefined;
			const collapsed = new Set<string | null>(),
				filteredCollapsed = new Set<string | null>();
			const folds = () => (query ? filteredCollapsed : collapsed);
			const filtered = () =>
				filter(response.kind === "list" ? response.groups : [], query, folds());
			let rows = filtered(),
				onHeader = false;
			let previewGroup = false;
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
				if (!group) previewGroup = false;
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
						notice = () => alert(warning(result, true).join(" · "));
						return;
					}
					affected = result.affected ?? [];
					response = result;
					editor = undefined;
				} else {
					focus = {
						action: editor && editor.scope !== scope ? "p" : "m",
						top: 0,
					};
					initialMembers = new Map(
						result.members.map((row) => [row.role, row.proposed]),
					);
					editor = result;
				}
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
						requiredHeight = undefined;
						await previewMember(option);
					}
					if (key === "\r" && option?.member && !choiceVisible()) return;
					if (key === "\r" && option) editor = await option.apply();
					if ((key === "\r" && option) || key === "\x1b") {
						requiredHeight = undefined;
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
					requiredHeight = undefined;
					if (dialog === "confirm") offset = Math.max(0, offset + delta);
					else focus = stops[stops.indexOf(focus) + delta] ?? focus;
					return;
				}
				const confirming = dialog === "confirm";
				if (confirming) {
					if (key === "\r" && !choiceVisible()) return;
					requiredHeight = undefined;
					if (key === "\x1b") dialog = undefined;
					if (key !== "\r") return;
					dialog = undefined;
				} else if (!conflict && key === "\r") {
					if (!choiceVisible() || !focus.action) return;
					key = focus.action;
				}
				requiredHeight = undefined;
				choice = offset = 0;
				restore = undefined;
				if (key === "\x1b") {
					editor = undefined;
					await reload();
					return;
				}
				if ((conflict || confirming || key === "s") && card.canSave) {
					if (card.scope === "project" && !confirming && !conflict) {
						requiredHeight = undefined;
						dialog = "confirm";
						reviewSize = "";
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
								alert(
									[
										...(result.role ? [result.role] : []),
										...warning(result, true),
									].join(" · "),
								);
							return;
						}
						// Revalidation returns fresh proposals, not the members’ current values.
						initialMembers.clear();
						editor = result;
						notice = () => alert(t.review);
						return;
					}
					if (result === "saved") {
						notice = () => ({
							text: `${t.saved} · ${scopeName(card.scope)}`,
							color: "success",
						});
						await open(subjectOf(card), card.scope);
					} else
						notice = () => ({
							text: result === "conflict" ? t.collision : t[result],
							color: "error",
						});
					return;
				}
				if (
					key !== "m" &&
					key !== "t" &&
					key !== "p" &&
					key !== "r" &&
					!(key === "u" && card.members.length)
				)
					return;
				focus = { action: key, top: 0 };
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
					const fallback = fieldLabels(reset.proposed, card.group)[
						key === "m" ? 0 : 1
					];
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
							label: `${t.resetField} · ${fallback.label} · ${fallback.source}${fallback.inherited}`,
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

			function render(width: number, limit: number) {
				requiredHeight = undefined;
				if (limit <= 0 || width <= 0) return [];
				const wide = width >= 68;
				const background = (text: string, active: boolean) =>
					active && theme ? theme.bg("selectedBg", text) : text;
				function paint(label: Label, text = label.text) {
					const mark = label.mark ?? "";
					if (!theme) return text + mark;
					return background(
						theme.fg(label.color, label.bold ? theme.bold(text) : text) +
							(mark ? theme.fg("warning", mark) : ""),
						!!label.active,
					);
				}
				const lines = (...labels: Line[]) =>
					labels.flatMap((label) => {
						if (typeof label === "string") return wrap(label, width);
						if (label.source) return [align(label, label.source)];
						return wrap(label.text, width).map((text) => paint(label, text));
					});
				const rule = () =>
					paint({ text: "─".repeat(width), color: "borderMuted" });
				const enlarged = () => lines(alert(t.enlarge)).slice(0, limit);
				const warnings = (
					description: Pick<Description, "reason" | "fix">,
					full: boolean,
				) => warning(description, full).map(alert);
				function values(
					fields: Description,
					name: string | null,
					differences?: (keyof Fields)[] | null,
					compactWidth?: number,
					inline = false,
				) {
					return fieldLabels(fields, name, differences).flatMap(
						({ key, label, source, inherited, mark, color }): Line[] => {
							if (inline)
								return [
									{
										color,
										text: ellipsize(
											`${label}${mark} · ${source}`,
											compactWidth,
											inherited,
										),
									},
								];
							const value: Label = {
								text: ellipsize(label, compactWidth, mark),
								color: key === "thinking" ? "thinkingHigh" : "text",
							};
							const origin = ellipsize(source, undefined, inherited);
							if (wide && measure(value.text) + measure(origin) + 2 <= width)
								return [{ ...value, source: { text: origin, color } }];
							return [
								value,
								{
									text: ellipsize(`  ${source}`, compactWidth, inherited),
									color,
								},
							];
						},
					);
				}
				function visibleChoices(...labels: Line[]) {
					const question = lines(...labels);
					if (question.length > limit) return enlarged();
					if (question.length < limit)
						question.splice(
							question.length - lines(labels.at(-1) ?? "").length,
							0,
							rule(),
						);
					requiredHeight = question.length;
					return question;
				}
				if (settings === "menu")
					return lines(
						heading(`⚙ ${t.settings} ▴`),
						option("Language / Язык", true),
						muted(t.openSettings),
					).slice(0, limit);
				if (settings === "language")
					return visibleChoices(
						heading("Language / Язык"),
						muted(t.profile),
						...(profile?.save
							? [
									...modes.map((mode, i) =>
										option(
											`${mode === profile?.mode ? "✓ " : ""}${modeName(mode)}`,
											i === languageChoice,
											mode === profile?.mode,
										),
									),
									...(languageNotice ? [alert(languageNotice)] : []),
									muted(t.pick),
								]
							: [alert(t.languageRead), muted(t.back)]),
					);
				if (typeof settings === "object") {
					return visibleChoices(
						heading("Language / Язык"),
						muted(t.profile),
						heading(t.which),
						option(
							`${t.alreadySaved}: ${modeName(settings.saved)}`,
							answer === 0,
						),
						option(`${t.myDraft}: ${modeName(settings.draft)}`, answer === 1),
						muted(t.conflictKeys),
					);
				}

				function align(left: Label, right: Label) {
					const gap = Math.max(
						0,
						width - measure(left.text) - measure(right.text),
					);
					return paint(left) + " ".repeat(gap) + paint(right);
				}
				function titleBar() {
					if (!profile || settings === "button")
						return paint(heading(ellipsize(t.title, width)));
					const full = `⚙ ${t.settings} ▾`;
					const button =
						measure(t.title + full) + 1 <= width ? full : "Tab ⚙ ▾";
					if (width <= measure(button) + 1)
						return paint(heading(ellipsize(t.title, width)));
					return align(
						heading(ellipsize(t.title, width - measure(button) - 1)),
						{ text: button, color: "accent" },
					);
				}
				function searchText(query: string, size: number) {
					const prefix = `${t.filter}: `;
					if (!query || measure(prefix + query) <= size)
						return ellipsize(prefix + (query || "…"), size);
					const label = size > measure(prefix) + 2 ? prefix : "";
					let room = size - measure(label) - 1;
					let start = query.length;
					const parts = graphemes.segment(query);
					while (start > 0) {
						const part = parts.containing(start - 1);
						if (!part) break;
						room -= cells(part.segment);
						if (room < 0) break;
						start = part.index;
					}
					return `${label}…${query.slice(start)}`;
				}
				function searchBar(query: string) {
					const reset =
						query && width >= measure(t.reset + t.filter) + 6 ? t.reset : "";
					const field = searchText(
						query,
						width - (reset ? measure(reset) + 2 : 0),
					);
					const label = query ? heading(field) : muted(field);
					return reset ? align(label, muted(reset)) : paint(label);
				}
				const status = notice ? [notice()] : [];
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
						const current = option(t.alreadySaved, choice === 0);
						const mine = option(t.myDraft, choice === 1);
						const question = [
							heading(t.which),
							muted(scopeName(card.scope)),
							`${subject}: ${name} · ${label}`,
							option(`${t.alreadySaved}: ${describe(saved)}`, choice === 0),
							option(`${t.myDraft}: ${describe(draft)}`, choice === 1),
							muted(t.conflictKeys),
						];
						if (lines(...question).length <= limit)
							return visibleChoices(...question);

						// Scroll the three names together, never the selection or action labels.
						const shortHeading = [
							heading(t.which),
							muted(scopeName(card.scope)),
							`${subject} · ${label}`,
						];
						const hints = [muted(t.longModel), muted(t.conflictKeys)];
						const who = lines(name);
						const before = lines(describe(saved));
						const after = lines(describe(draft));
						const progress = (title: Label, value: string[], end: number) => ({
							...title,
							text: `${title.text} ${Math.min(end, value.length)}/${value.length}`,
						});
						const fixed = lines(
							...shortHeading,
							progress(current, before, Infinity),
							progress(mine, after, Infinity),
							...hints,
						);
						const room = Math.floor((limit - fixed.length) / 3);
						if (room < 1) return enlarged();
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
							...shortHeading,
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
								? [heading(t.where)]
								: [
										scopeName(card.scope),
										`→ ${shared ? t.mine : t.shared}`,
										alert(t.lost),
									];
						const choices = options.map(([label, ...help], i) => [
							option(label ?? "", i === choice),
							...help.map(muted),
						]);
						const full = lines(
							heading(ellipsize(title, width)),
							...prompt,
							...choices.flat(),
							muted(t.pick),
						);
						const selected = choices[choice]?.[0] ?? muted("");
						const compact = lines(...prompt, selected);
						if (compact.length > limit) {
							const rows = [paint(selected, ellipsize(selected.text, width))];
							if (dialog === "discard")
								rows.unshift(ellipsize(t.enlarge, width));
							return rows.slice(0, limit);
						}
						// Only a rendered choice with both scopes and the warning can drop a draft.
						if (dialog === "discard" && choice === 1)
							requiredHeight = compact.length;
						if (full.length < limit)
							full.splice(full.length - lines(t.pick).length, 0, rule());
						return full.length <= limit ? full : compact;
					}
					if (picker) {
						const name = models
							? t.chooseModelTitle
							: picker[0]?.member
								? t.chooseMember
								: "Thinking";
						const header = [
							paint(heading(ellipsize(`${name} · ${title}`, width))),
							...lines(
								shared
									? alert(scopeName(card.scope))
									: heading(scopeName(card.scope)),
								muted(audience(card.scope)),
							),
							...(models ? [searchBar(modelQuery)] : []),
						];
						const hints = lines(muted(picker.length ? t.pick : t.back));
						const preview = restore
							? lines(
									...values(restore, card.group),
									...warnings(restore, true),
								)
							: [];
						const choices = picker.map(({ label, selected }, i) =>
							lines(
								option(
									`${label}${selected ? " ✓" : ""}`,
									i === choice,
									selected,
								),
							),
						);
						const focused = choices[choice];
						const space = limit - hints.length - preview.length;
						const nameHintRows = restore
							? wrap(`› ${t.longModel}`, width).length
							: 1;
						if (restore && focused) {
							const minimum = focused.length === 1 ? 1 : 1 + nameHintRows;
							if (space < minimum) {
								// Keep the choice and keys fixed while reading its name and forecast.
								const body = [...focused.slice(1), ...preview];
								const reading = lines(muted(`←→ ${t.forecast}`));
								const room = limit - hints.length - reading.length - 1;
								if (room < 1) return enlarged();
								pickerOffset = Math.min(pickerOffset, body.length - room);
								requiredHeight = limit;
								return [
									...focused.slice(0, 1),
									...body.slice(pickerOffset, pickerOffset + room),
									...reading,
									...hints,
								];
							}
							requiredHeight = limit;
						}
						// Prefer two name lines and the scroll hint to optional picker context.
						const room = Math.max(
							1,
							space - header.length,
							Math.min(3, focused?.length ?? 1, space - 1),
						);
						const before = choices.slice(0, choice).flat().length;
						const start = Math.max(0, before + (focused?.length ?? 0) - room);
						let shown = choices.length
							? choices.flat().slice(start, start + room)
							: lines(alert(t.noMatch));
						if (focused && focused.length > room) {
							const count = Math.max(1, room - nameHintRows);
							pickerOffset = Math.min(pickerOffset, focused.length - count);
							const cursor = pickerOffset ? "› " : "";
							const checked =
								picker[choice]?.selected &&
								pickerOffset + count < focused.length
									? "✓ "
									: "";
							shown = [
								...focused.slice(pickerOffset, pickerOffset + count),
								...lines(muted(`${cursor}${checked}${t.longModel}`)),
							];
						}
						if (shown.length < room) hints.unshift(rule());
						const headerRoom = Math.max(
							0,
							limit - shown.length - hints.length - preview.length,
						);
						if (
							models &&
							modelQuery &&
							headerRoom > 0 &&
							headerRoom < header.length
						)
							header[headerRoom - 1] = searchBar(modelQuery);
						return [
							...header.slice(0, headerRoom),
							...shown,
							...preview,
							...hints,
						].slice(0, limit);
					}
					const personalWins = (fields: Fields) =>
						fields.model.scope === "personal" ||
						fields.thinking.scope === "personal";
					const showAssignment = (value?: string) =>
						value === "pi" ? t.follow : (value ?? t.noValue);
					const model = `${t.model}: ${showAssignment(card.assignment.model)}`;
					const thinking = `Thinking: ${showAssignment(card.assignment.thinking)}`;
					const fileWarnings = lines(
						...(card.fileNotice &&
						errors[card.fileNotice.code][0] !== card.current.reason
							? [alert(t[card.fileNotice.code]), alert(card.fileNotice.address)]
							: []),
					);
					const destination = lines(
						muted(audience(card.scope)),
						...(shared
							? [
									alert(t.git),
									alert(t.publish),
									alert(card.destination),
									...(card.importsProject ? [alert(t.importsProject)] : []),
								]
							: []),
					);
					function comparison(role: string, proposed: Description): Line[] {
						const before = initialMembers.get(role);
						if (!before || !card.changed) return [];
						const changed = (["model", "thinking"] as const).some((field) => {
							const a = before[field],
								b = proposed[field];
							return (
								a.value !== b.value ||
								a.scope !== b.scope ||
								a.source !== b.source
							);
						});
						return changed || before.reason !== proposed.reason
							? [
									muted(t.current),
									...values(before, card.group, null, undefined, true),
									...warnings(before, true),
								]
							: [muted(t.unchanged)];
					}
					const forecast = lines(
						...(card.assignmentIssue &&
						card.assignmentIssue.reason !== card.proposed.reason
							? warnings(card.assignmentIssue, true)
							: []),
						...(card.changed
							? [
									alert(t.unsaved),
									{ ...heading(t.forecast), color: "success" as const },
									...values(card.proposed, card.group),
									...warnings(card.proposed, true),
								]
							: []),
						...(shared &&
						(personalWins(card.proposed) ||
							card.members.some((row) => personalWins(row.proposed)))
							? [alert(t.override)]
							: []),
						...card.members.flatMap(
							({ role, proposed, projectOverride, differences }) => [
								heading(card.changed ? `${t.forecast} · ${role}` : role),
								...values(proposed, card.group, differences, undefined, true),
								...warnings(proposed, true),
								...(shared &&
								(proposed.model.source.startsWith("role") ||
									proposed.thinking.source.startsWith("role"))
									? [alert(t.exception)]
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
								...comparison(role, proposed),
							],
						),
					);
					if (dialog === "confirm") {
						// Keep the complete destination and Git consequences on every page.
						const fixed = lines(alert(scopeName(card.scope))).concat(
							destination,
						);
						const body = [
							...lines(heading(title)),
							...fileWarnings,
							...lines(model, thinking),
							...forecast,
						];
						const hints = lines(heading(t.confirm), muted(t.scroll));
						const room = limit - fixed.length - hints.length;
						const size = `${width}:${limit}`;
						if (reviewSize !== size) {
							reviewSize = size;
							reviewed = offset = 0;
						}
						if (
							room < 1 ||
							wrap(card.destination, width).join("") !== card.destination
						)
							return enlarged();
						offset = Math.min(
							offset,
							reviewed,
							Math.max(0, body.length - room),
						);
						const shown = body.slice(offset, offset + room);
						reviewed = Math.max(reviewed, offset + shown.length);
						if (reviewed < body.length)
							return [
								...fixed,
								...shown,
								...lines(muted(t.readMore), muted(t.back)),
							];
						if (shown.length < room) hints.unshift(rule());
						requiredHeight = fixed.length + shown.length + hints.length;
						return [...fixed, ...shown, ...hints];
					}

					const primary = card.canSave ? t.save : t.disabled;
					const save =
						measure(`› ${primary} · ${t.cancel}`) <= width
							? `${primary} · ${t.cancel}`
							: `${primary} ${t.cancel}`;
					const saveRows = wrap(`  ${save}`, width).length;
					const showSettings = !settings && profile && limit > saveRows + 9;
					const footer = settings ? 1 : saveRows + 1 + Number(!!showSettings);
					if (limit <= footer) return enlarged();
					const messages = lines(...status);
					const header = [...messages, ...lines(heading(title))];
					const pinned =
						header.length === messages.length + 1 &&
						header.length + footer + 1 < limit
							? header
							: messages.length + footer < limit
								? messages
								: [];
					const room = limit - footer - pinned.length;
					const body = [
						...header.slice(pinned.length),
						...fileWarnings,
						...lines(
							heading(t.current),
							...values(card.current, card.group),
							...warnings(card.current, true),
							heading(t.where),
						),
					];
					const anchors: { action: CardAction; row: number; text: string }[] =
						[];
					const control = (action: CardAction, label: string) => {
						const text = `${label} · ${action}`;
						anchors.push({ action, row: body.length, text });
						body.push(...lines(option(text, false)));
					};
					control("p", scopeName(card.scope));
					body.push(...destination);
					// A very long assignment must not put a reading stop between the two fields.
					const long =
						wrap(`  ${model} · m`, width).length > Math.ceil(room / 2);
					control("m", long ? ellipsize(model, width - 6) : model);
					control("t", thinking);
					control("r", t.resetBoth);
					if (card.members.length) control("u", t.member);
					if (long) body.push(...lines(model));
					body.push(...forecast);

					stops = cardStops(anchors, body.length, room);
					focus =
						stops.find(
							(s) =>
								s.action === focus.action && (s.action || s.top === focus.top),
						) ??
						stops.find((s) => !s.action && s.top >= focus.top) ??
						stops.find((s) => s.action === "m") ??
						focus;
					const selected = anchors.find((item) => item.action === focus.action);
					if (selected && !settings) {
						const marked = lines(option(selected.text, true));
						body.splice(selected.row, marked.length, ...marked);
					}
					const shown = body.slice(focus.top, focus.top + room);
					const hints: string[] = [];
					if (shown.length < room) hints.push(rule());
					if (settings)
						hints.push(paint(muted(ellipsize(t.openSettings, width))));
					else {
						const saving = focus.action === "s";
						const button = option(save, saving);
						if (!saving && card.canSave) button.color = "success";
						if (!card.canSave) button.color = "muted";
						let keys = t.openKeys;
						if (!focus.action) keys = `› ${t.scroll}`;
						if (focus.action === "r") keys = t.resetKeys;
						if (saving)
							keys = !card.canSave
								? t.scroll
								: shared
									? t.reviewKeys
									: t.saveKeys;
						hints.push(...lines(button), paint(muted(ellipsize(keys, width))));
						if (showSettings)
							hints.push(paint(muted(ellipsize(t.settings, width))));
					}
					const view = [...pinned, ...shown, ...hints];
					if (!settings && (selected || (focus.action === "s" && card.canSave)))
						requiredHeight = view.length;
					return view;
				}
				function shortPanel(
					labels: string[],
					fields: Description,
					hint: string,
				) {
					const notice = lines(
						...(fileNotice && errors[fileNotice.code][0] === fields.reason
							? []
							: warnings(fields, details)),
						...(fileNotice
							? [alert(t[fileNotice.code]), alert(fileNotice.address)]
							: []),
					).slice(0, limit - 1);
					const footer =
						wrap(hint, width).length === 1 ? hint : ellipsize(t.dismiss, width);
					return [
						...labels.slice(0, limit - 1 - notice.length),
						...notice,
						paint(muted(footer)),
					];
				}
				if (response.kind === "denied") {
					const message =
						response.reason === errors.conflict[0]
							? [`${t.conflict}: ${response.role}`]
							: response.reason === errors.invalid[0]
								? [t.invalid]
								: warning(response, true);
					const content = lines(
						...status,
						...message.map(alert),
						...(affected.length
							? [alert(`${t.affected}: ${affected.join(", ")}`)]
							: []),
						...(settings
							? [muted(t.openSettings)]
							: [
									...(canReload() ? [heading(t.retryRead)] : []),
									muted(t.dismiss),
								]),
					);
					if (content.length < limit) content.unshift(titleBar());
					return content.slice(0, limit);
				}
				const item = response.kind === "preview" ? response : rows[cursor];
				if (item && (details || response.kind === "preview")) {
					const hint = settings
						? t.openSettings
						: details
							? t.back
							: operations.open
								? group
									? previewGroup
										? `↑ ${t.groupKeys}`
										: t.singleKeys
									: t.editKeys
								: t.close;
					const groupOption =
						group && operations.open
							? option(
									ellipsize(`${t.group}: ${group}`, width - 2),
									previewGroup && !settings,
								)
							: undefined;
					const card = (compactWidth?: number) => {
						const body = lines(
							...(details
								? [heading(ellipsize(`${t.card}: ${item.role}`, compactWidth))]
								: [
										option(
											ellipsize(
												item.role,
												compactWidth === undefined
													? undefined
													: compactWidth - 2,
											),
											!settings && !previewGroup,
										),
									]),
							...values(
								item.current,
								"group" in item ? item.group.name : group,
								null,
								compactWidth,
							),
							...warnings(item.current, true),
							...(fileNotice &&
							errors[fileNotice.code][0] !== item.current.reason
								? [alert(t[fileNotice.code]), alert(fileNotice.address)]
								: []),
						);
						if (!details) body.unshift(titleBar());
						if (groupOption) body.push(paint(groupOption));
						const actions = lines(muted(hint));
						if (body.length + actions.length < limit) body.push(rule());
						return [...body, ...actions];
					};
					const full = card();
					if (full.length <= limit) return full;
					const compact = card(width);
					if (compact.length <= limit) return compact;
					// Reserve space for the refusal and navigation before optional labels.
					const name = "group" in item ? item.group.name : group;
					const short = lines(
						ellipsize(
							`${details ? `${t.card}:` : settings || previewGroup ? " " : "›"} ${item.role}`,
							width,
						),
						...values(item.current, name, null, width, details || limit < 7),
					);
					if (previewGroup && groupOption) short.unshift(paint(groupOption));
					return shortPanel(short, item.current, hint);
				}
				if (response.kind !== "list") return [];
				const hasConflict = response.conflicts.length > 0;
				const diagnostics = [
					...(fileNotice ? [t[fileNotice.code], fileNotice.address] : []),
					...response.conflicts.map((id) => `${t.conflict}: ${id}`),
					...response.malformed.map((file) => `${t.malformed}: ${file}`),
				];
				const agentWidth = wide ? Math.floor(width * 0.24) : 0;
				const fieldStart = wide ? agentWidth + 2 : 0;
				const modelWidth = Math.max(
					1,
					Math.floor((width - fieldStart - 2) / 2),
				);
				const thinkingWidth = Math.max(1, width - fieldStart - modelWidth - 2);
				// Column offsets are terminal cells, never styled string lengths.
				function columns(agent: Label, model: Label, thinking: Label) {
					const left = wide
						? paint(agent) + " ".repeat(fieldStart - measure(agent.text))
						: "";
					return (
						left +
						paint(model) +
						" ".repeat(
							modelWidth + 2 - measure(model.text) - measure(model.mark ?? ""),
						) +
						paint(thinking)
					);
				}
				const selected = rows[cursor];
				const hasDifference = rows.some(
					(row) => !row.folded && row.differences?.length,
				);
				function firstDiagnostic(size: number) {
					const hidden = diagnostics.length - 1;
					return alert(
						ellipsize(
							diagnostics[0] ?? "",
							size,
							hidden > 0 ? ` · ${t.hiddenShort}: ${hidden}` : "",
						),
					);
				}
				function introduction(space: number, searchable: boolean) {
					if (space <= 0) return [];
					// Count messages, not wrapped lines. Preserve the active filter and first diagnostic.
					const active = searchable && !!query;
					const table = wide && !!selected;
					const slots = Math.max(
						diagnostics.length ? 1 : 0,
						space - (table ? 1 + Number(active) : 1),
					);
					const hidden =
						diagnostics.length > slots ? diagnostics.length - slots + 1 : 0;
					const notices = diagnostics
						.slice(0, diagnostics.length - hidden)
						.flatMap((label, i) => {
							if (fileNotice && i === 1) {
								const address = lines(alert(label));
								if (diagnostics.length - 1 + address.length <= slots)
									return address;
							}
							return [paint(alert(ellipsize(label, width)))];
						});
					if (hidden && slots === 1 && wide) {
						notices.push(paint(firstDiagnostic(width)));
					} else if (hidden) {
						const label =
							slots === 1 && hasConflict
								? `${t.conflict} · ${t.hidden}`
								: t.hidden;
						notices.push(paint(alert(ellipsize(label, width, `: ${hidden}`))));
					}
					const remaining = space - notices.length;
					const headings = table && remaining > Number(active);
					const room = remaining - Number(headings);
					const intro = room > (active ? 1 : 0) ? [titleBar()] : [];
					if (searchable && intro.length < room) intro.push(searchBar(query));
					if (hasDifference && intro.length < room)
						intro.push(paint(alert(ellipsize(t.difference, width))));
					intro.push(...notices);
					if (headings)
						intro.push(
							columns(muted(t.card), muted(t.model), muted("Thinking")),
						);
					return intro;
				}
				if (!selected) {
					const state = response.groups.length
						? lines(
								alert(t.noMatch),
								muted(settings ? t.openSettings : t.dismiss),
							)
						: lines(
								heading(t.empty),
								muted(t.hint),
								...(settings
									? [muted(t.openSettings)]
									: [heading(t.retryRead), muted(t.dismiss)]),
							);
					return [
						...introduction(limit - state.length, response.groups.length > 0),
						...state,
					].slice(0, limit);
				}
				type Row = (typeof rows)[number];
				function groupTitle(row: Row, compactWidth?: number) {
					const { name, roles } = row.group;
					const count = query ? `${row.found} / ${roles.length}` : roles.length;
					const suffix = ` · ${count}`;
					const fold = name ? (row.folded ? "▸ " : "▾ ") : "";
					const title = `${row === selected && onHeader && !settings ? "› " : ""}${fold}${name ?? t.ungrouped}`;
					return ellipsize(
						title,
						compactWidth,
						compactWidth !== undefined && measure(suffix) + 6 > compactWidth
							? ""
							: suffix,
					);
				}
				function entry(row: Row, compact = false, introSpace = Infinity) {
					const { name, header } = row.group;
					function record(isGroup: boolean, description: Description | null) {
						const focused =
							row === selected && isGroup === onHeader && !settings;
						const max = compact ? (wide ? agentWidth : width) : undefined;
						const title = isGroup
							? groupTitle(row, max)
							: ellipsize(`  ${focused ? "›" : " "} ${row.role}`, max);
						const who =
							isGroup && !focused
								? ({ ...heading(title), color: "mdLink" } satisfies Label)
								: focused
									? heading(title)
									: ({ text: title, color: "text" } satisfies Label);
						// Use spare cells beside a warning or below a name, never replace field values.
						const note =
							isGroup && diagnostics.length && introSpace <= 0
								? firstDiagnostic
								: query &&
										isGroup === row.folded &&
										introSpace <= Number(!!diagnostics.length)
									? (size: number) => heading(searchText(query, size))
									: undefined;
						if (!description)
							return note
								? [align(who, note(width - measure(title) - 2))]
								: lines(who);
						const differences = isGroup ? null : row.differences;
						const [model, thinking] = fieldLabels(
							description,
							name,
							differences,
						);
						function column(field: typeof model, size: number) {
							const level = field.key === "thinking";
							const value = !wide && level ? field.label : field.value;
							const from = wide ? field.source : field.compact;
							const fit = compact && wide ? size : undefined;
							const mark =
								fit !== undefined || measure(value + field.mark) <= size
									? field.mark
									: "";
							const text = mark ? value : value + field.mark;
							const values = wrap(
								ellipsize(
									text,
									fit === undefined ? undefined : size - measure(mark),
								),
								size,
							);
							const sources = wrap(ellipsize(from, fit, field.inherited), size);
							return [
								...values.map(
									(text): Label => ({
										text,
										mark,
										color: level ? "thinkingHigh" : "text",
										bold: isGroup,
									}),
								),
								...sources.map((text) => ({ text, color: field.color })),
							];
						}
						const models = column(model, modelWidth);
						const levels = column(thinking, thinkingWidth);
						const names = wide ? wrap(title, agentWidth) : [];
						const notices = warnings(description, false);
						const warning = notices[0];
						const beside =
							note &&
							warning &&
							measure(warning.text) + agentWidth + 2 <= width;
						const below = note && !beside ? note(agentWidth) : undefined;
						const content = wide ? [] : lines(who);
						if (!wide && (models.length > 2 || levels.length > 2)) {
							content.push(
								...lines(
									...values(
										description,
										name,
										differences,
										compact ? width : undefined,
									),
								),
							);
						} else {
							for (
								let i = 0;
								i < Math.max(names.length, models.length, levels.length);
								i++
							) {
								content.push(
									columns(
										i === 1 && below ? below : { ...who, text: names[i] ?? "" },
										models[i] ?? muted(""),
										levels[i] ?? muted(""),
									),
								);
							}
						}
						return [
							...content.map((text) => background(text, focused)),
							...(beside
								? [align(warning, note(width - measure(warning.text) - 2))]
								: lines(...notices)),
						];
					}
					return {
						headerLines: record(true, header),
						body: row.folded ? [] : record(false, row.current),
					};
				}
				const hint =
					settings === "button"
						? t.openSettings
						: operations.open
							? onHeader
								? t.groupKeys
								: t.editKeys
							: selected.folded
								? t.dismiss
								: t.navigate;
				let { headerLines, body } = entry(selected);
				const reserved = Number(!!query) + Number(!!diagnostics.length);
				let footer = lines(muted(hint));
				if (selected.group.name && !settings) {
					const action = operations.open || selected.folded ? hint : t.close;
					const fold = selected.folded ? t.expand : t.fold;
					const controls = wide
						? lines(muted(`${fold} · ${action}`))
						: lines(muted(fold), muted(action));
					const space = limit - headerLines.length - body.length - reserved;
					if (operations.open || selected.folded || controls.length <= space)
						footer = controls;
				}
				const room = limit - footer.length;
				if (headerLines.length + body.length > room - reserved)
					({ headerLines, body } = entry(selected, true));
				const available = room - headerLines.length - body.length;
				if (wide && available < reserved)
					({ headerLines, body } = entry(selected, true, available));
				if (!wide && available <= 0 && diagnostics.length) {
					const hidden = `${t.hiddenShort}: ${diagnostics.length}`;
					const spare = width - measure(groupTitle(selected, width)) - 2;
					const full = `${t.conflict}  ${hidden}`;
					const status = hasConflict
						? measure(full) <= spare
							? full
							: t.conflict
						: hidden;
					if (spare > 1)
						headerLines[0] += paint(alert(`  ${ellipsize(status, spare)}`));
				}
				if (
					selected.folded &&
					query &&
					!settings &&
					available < reserved &&
					(!wide || (diagnostics.length && available <= 0))
				) {
					const controls = wide ? `${t.expand} · ${hint}` : t.expand;
					const spare = width - measure(controls) - 2;
					if (spare > 1)
						footer[0] = align(
							muted(controls),
							heading(searchText(query, spare)),
						);
				}
				if (
					!wide &&
					query &&
					!selected.folded &&
					available <= Number(!!diagnostics.length)
				) {
					const name = ellipsize(
						`${onHeader || settings ? " " : "›"} ${selected.role}`,
						Math.floor(width / 2),
					);
					body[0] = paint(
						heading(
							ellipsize(
								`${name} · ${searchText(query, width - measure(name) - 3)}`,
								width,
							),
						),
					);
				}
				if (available < 0) {
					if (selected.folded)
						return [
							...headerLines.slice(0, Math.max(1, room)),
							...footer,
						].slice(0, limit);
					if (!fileNotice && body.length + 1 <= room)
						return [
							...headerLines.slice(0, room - body.length),
							...body,
							...footer,
						];
					const short = [
						...headerLines.slice(0, 1),
						...body.slice(0, 1),
						...lines(
							...values(
								selected.current,
								selected.group.name,
								selected.differences,
								width,
								true,
							),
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

				const capacity = limit - footer.length - intro.length;
				const page: string[] = [];
				for (const [i, row] of rows.entries()) {
					const section = i === cursor ? { headerLines, body } : entry(row);
					const showHeader = rows[i - 1]?.group !== row.group;
					if (
						page.length +
							section.body.length +
							(showHeader ? section.headerLines.length : 0) >
						capacity
					) {
						if (i > cursor) break;
						page.length = 0;
					}
					if (!page.length || showHeader) page.push(...section.headerLines);
					page.push(...section.body);
				}
				if (page.length < capacity) footer.unshift(rule());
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
					if (busy)
						return wrap(t.busy, width)
							.slice(0, height?.() ?? Infinity)
							.map((text) => theme?.fg("muted", text) ?? text);
					const limit = height?.() ?? Infinity;
					const top: string[] = [];
					if (settings === "button") {
						const button = ellipsize(`› ${t.settings}`, width);
						top.push(
							" ".repeat(Math.max(0, width - measure(button))) +
								(theme
									? theme.bg("selectedBg", theme.fg("accent", button))
									: button),
						);
						if (languageNotice)
							top.push(
								...wrap(languageNotice, width).map(
									(text) => theme?.fg("success", text) ?? text,
								),
							);
					} else if (
						profile &&
						!profile.save &&
						!settings &&
						!editor &&
						!details
					) {
						top.push(
							...wrap(t.languageRead, width).map(
								(text) => theme?.fg("error", text) ?? text,
							),
						);
					}
					return [...top.slice(0, limit), ...render(width, limit - top.length)];
				},
				handleInput(data: string) {
					if (busy) return;
					const key = decodeKey(data);
					if (key === undefined) return;
					// Pi can deliver a burst of typed characters in one event loop turn.
					if (picker && (key === "\x1b[D" || key === "\x1b[C")) {
						requiredHeight = undefined;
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
						if (response.kind === "preview" && group && direction(key)) {
							previewGroup = direction(key) > 0;
							return redraw();
						}
						if (
							response.kind === "preview" &&
							group &&
							(key === "g" || (key === "\r" && previewGroup))
						)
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
								notice = () => alert(t.writeFailed);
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
					reviewSize = "";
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
			await ctx.ui.custom<void>((tui, theme, _keys, done) => {
				// The profile (and thus the locale) is itself part of the initial read.
				const height = () => Math.max(1, (tui.terminal?.rows ?? Infinity) - 3);
				let panel:
					| ReturnType<Awaited<ReturnType<typeof open>>["component"]>
					| undefined;
				let renderedColumns: number | undefined;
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
						panel = component(redraw, close, height, theme);
						redraw();
					},
					() => {
						failed = true;
						redraw();
					},
				);
				return {
					render(width) {
						renderedColumns = tui.terminal?.columns;
						if (panel) return panel.render(width);
						return [en, ru]
							.flatMap((t) =>
								wrap(failed ? t.readFailed : t.loading, width).map(
									(line) => theme?.fg(failed ? "error" : "muted", line) ?? line,
								),
							)
							.slice(0, height());
					},
					handleInput(data) {
						if (renderedColumns !== tui.terminal?.columns) panel?.invalidate();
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
