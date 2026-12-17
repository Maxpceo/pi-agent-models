import type { ExtensionAPI, Theme } from "@earendil-works/pi-coding-agent";
import type {
	Description,
	DiscoveryInput,
	Editor,
	EditorSession,
	EditScope,
	Fields,
	Group,
	Input,
	Language,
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
	if (
		/^[ -~\u00a0-\u04ff›↑↓←→◆…▾▸▴✓⚙─—–−╭╮╰╯│▏⌕][\u0300-\u036f]*$/u.test(segment)
	)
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
function wrapNotice(text: string, width: number) {
	const result: string[] = [];
	for (const word of text.split(" ")) {
		const last = result.at(-1);
		if (last && measure(`${last} ${word}`) <= width)
			result[result.length - 1] = `${last} ${word}`;
		else result.push(...wrap(word, width));
	}
	return result;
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

// Normalize legacy, application-cursor, Kitty and modifyOtherKeys sequences
// once. Modified keys and release events must not trigger plain actions.
function decodeKey(data: string) {
	if (data === "\n" || data === "\x1bOM") return "\r";
	if (data === "\x1b" || !data.startsWith("\x1b")) return data;
	const sequence = data.slice(1);
	const page = /^\[\[?([145678])(?:;(\d+)(?::[12])?)?~$/.exec(sequence);
	const arrow = /^(?:O|\[(?:1(?:;(\d+)(?::[12])?)?)?)([ABCDFH])$/.exec(
		sequence,
	);
	const kitty = /^\[(\d+)(?::\d*){0,2}(?:;(\d+)(?::[12])?)?u$/.exec(sequence);
	const other = /^\[27;(\d+);(\d+)~$/.exec(sequence);
	if (!page && !arrow && !kitty && !other) return;
	const encoded = Number(
		page?.[2] ?? arrow?.[1] ?? kitty?.[2] ?? other?.[1] ?? 1,
	);
	if (encoded < 1 || encoded > 256) return;
	// Kitty encodes modifiers plus one; Caps Lock and Num Lock are state.
	const modifiers = (encoded - 1) & ~(64 | 128);
	const n = Number(kitty?.[1] ?? other?.[2]);
	if (modifiers === 4 && n === 117) return "\x15";
	if (modifiers) return;
	if (page)
		return page[1] === "5"
			? pgUp
			: page[1] === "6"
				? pgDown
				: page[1] === "1" || page[1] === "7"
					? home
					: end;
	if ((n === 13 || n === 57414) && sequence.endsWith(":2u")) return;
	if (n >= 57421 && n <= 57424) return [pgUp, pgDown, home, end][n - 57421];
	if (arrow) return `\x1b[${arrow[2]}`;
	if (n === 57414) return "\r";
	if (n >= 57417 && n <= 57420) return `\x1b[${"DCAB"[n - 57417]}`;
	if (n <= 0x10ffff && !(n >= 0xd800 && n <= 0xf8ff))
		return String.fromCodePoint(n);
}
const home = "\x1b[H",
	end = "\x1b[F",
	pgUp = "\x1b[5~",
	pgDown = "\x1b[6~",
	esc = "\x1b",
	enter = "\r",
	left = "\x1b[D",
	right = "\x1b[C";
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

function move(key: string, at: number, length: number) {
	return Math.max(
		0,
		Math.min(
			length - 1,
			key === home ? 0 : key === end ? length - 1 : at + direction(key),
		),
	);
}
const pad = (text: string, n: number) =>
	text + " ".repeat(Math.max(0, n - measure(text)));
const pair = (a: string, b: string, width: number) =>
	pad(a, width - measure(b)) + b;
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
type Tone = keyof typeof palette;
function paint(
	lines: string[],
	width: number,
	height: number,
	color: boolean,
	messageTone?: Tone,
) {
	if (width <= 0 || height <= 0) return [];
	const { room, inset, box, framed, limit } = geometry(width, height);
	const space = " ".repeat(inset),
		outer = " ".repeat(Math.floor((width - box) / 2));
	const fg = (tone: Tone) => (color ? `\x1b[38;2;${palette[tone]}m` : ""),
		bg = (tone: Tone) => (color ? `\x1b[48;2;${palette[tone]}m` : ""),
		reset = color ? "\x1b[0m" : "";
	function outside(row: string) {
		return (
			bg("black") +
			outer +
			row +
			bg("black") +
			" ".repeat(width - box - outer.length) +
			reset
		);
	}
	function border(a: string, b: string) {
		return outside(bg("bg") + fg("edge") + a + "─".repeat(box - 2) + b);
	}
	// Pi composites only the rows we return, including during loading and errors.
	const content = Array.from({ length: limit }, (_, i) => {
		const raw = lines[i] ?? "";
		const s = ellipsize(raw, room),
			active = s.startsWith("›"),
			group = /^..[▸▾]/.test(s),
			field = s.startsWith("⌕");
		const tone: Tone =
			messageTone ??
			(active
				? "accent"
				: s.startsWith("──")
					? "edge"
					: s.includes("◆") || s.includes("Git") || s.startsWith("!")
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
		const main =
			bg(active ? "focus" : group ? "group" : field ? "field" : "bg") +
			fg(tone) +
			(color && active ? "\x1b[1m" : "") +
			styled +
			reset;
		if (!framed) return main;
		return outside(
			bg("bg") +
				fg("edge") +
				"│" +
				space +
				main +
				bg("bg") +
				space +
				bg("bg") +
				fg("edge") +
				"│",
		);
	});
	const frame = framed
		? [border("╭", "╮"), ...content, border("╰", "╯")]
		: content;
	const extra = Number.isFinite(height) ? height - frame.length : 0;
	const margin = bg("black") + " ".repeat(width) + reset;
	return [
		...(Array(Math.floor(extra / 2)).fill(margin) as string[]),
		...frame,
		...(Array(Math.ceil(extra / 2)).fill(margin) as string[]),
	];
}
function geometry(width: number, height: number) {
	const framed = width >= 32 && height >= 9,
		wide = width >= 66,
		inset = framed ? (wide ? 2 : 1) : 0,
		box = framed ? Math.min(124, width - (width >= 76 ? 4 : 0)) : width;
	return {
		wide,
		box,
		inset,
		framed,
		room: Math.max(1, box - (framed ? 2 : 0) - 2 * inset),
		limit: Math.max(1, Math.min(44, height - (framed ? 2 : 0))),
	};
}
type Field = keyof Fields;
const fields = ["model", "thinking"] as const;
const differs = (item: Editor["members"][number]) =>
	fields.some((key) => {
		const a = item.current[key],
			b = item.proposed[key];
		return a.scope !== b.scope || a.source !== b.source || a.value !== b.value;
	});
const removed = (item: Editor["members"][number]) =>
	fields.some(
		(k) => item.before[k] !== undefined && item.assignment[k] === undefined,
	);
type Action = "p" | "m" | "t" | "defaults" | "s" | "back" | number;
type Section = { label: string; value: string };
export function bindMenu(operations: Operations) {
	return async (
		input: Input | DiscoveryInput | ListInput,
		language?: Language,
		signal?: AbortSignal,
	) => {
		const { role: _, ...request } = { role: null, ...input };
		let session: EditorSession | undefined,
			disposed = false,
			mounted = false;
		function dispose() {
			disposed = true;
			session?.close();
		}
		const load = async () => {
			if (input && typeof input === "object" && "role" in input)
				return (session ?? operations).selected(input);
			const response = await (session ?? operations).list(input);
			return {
				response,
				group: null,
				fileNotice: response.kind === "list" ? response.fileNotice : undefined,
			};
		};
		async function initialize() {
			const result = await operations.begin?.(request, signal);
			if (result && "kind" in result)
				return {
					initial: { response: result, group: null, fileNotice: undefined },
					initialLanguage: undefined,
					locale: await operations.locale?.(),
				};
			session = result;
			if (disposed) session?.close();
			try {
				const [initial, initialLanguage, locale] = await Promise.all([
					load(),
					session?.language?.(),
					session ? undefined : operations.locale?.(),
				]);
				return { initial, initialLanguage, locale };
			} catch (error) {
				session?.close();
				session = undefined;
				throw error;
			}
		}
		const { initial, initialLanguage, locale } = await initialize();
		function mount(
			redraw: () => void,
			close: () => void,
			height?: () => number,
			theme?: Theme,
		) {
			let t = translations(initialLanguage, language ?? locale);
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
					[errors.changed[0]]: card ? [t.mine, t.unstable] : [t.unstable],
					[errors.editorBusy[0]]: [t.editorBusy],
					[errors.unsafeLocation[0]]: [t.unsafeLocation],
					[errors.permission[0]]: [t.permission],
					[errors.locked[0]]: [t.locked],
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
					const source =
						(f.scope === null ? t.unset : `${t[f.scope]} · ${owner}`) +
						(f.source.endsWith("-pi") ? " · Pi" : "");
					const mark = differences?.includes(key) ? " ◆" : "";
					const value = f.value ?? t.unknown;
					return {
						key,
						value,
						mark,
						source,
						label: `${key === "model" ? t.model : "Thinking"}: ${value}`,
					};
				}
				return [field("model"), field("thinking")] as const;
			}
			let { response, group, fileNotice } = initial,
				profile = initialLanguage;
			let details = false,
				previewGroup = false,
				query = "",
				cursor = 0,
				onHeader = false;
			const collapsed = new Set<string | null>(),
				filteredCollapsed = new Set<string | null>();
			const folds = () => (query ? filteredCollapsed : collapsed);
			const filtered = () =>
				filter(response.kind === "list" ? response.groups : [], query, folds());
			let rows = filtered(),
				prior:
					| { role: string; header: boolean; group: string | null }
					| undefined;
			function position() {
				const row = rows[cursor];
				return row
					? { role: row.role, header: onHeader, group: row.group.name }
					: undefined;
			}
			function restore(pos = position()) {
				rows = filtered();
				cursor = Math.max(
					0,
					rows.findIndex((r) =>
						pos?.header ? r.group.name === pos.group : r.role === pos?.role,
					),
				);
				onHeader = !!(
					rows[cursor]?.folded ||
					(pos?.header && pos.group === rows[cursor]?.group.name)
				);
			}
			function searchList(next: string) {
				if (next === query) return;
				if (!query) prior = position();
				query = next;
				filteredCollapsed.clear();
				restore(next ? { role: "", header: false, group: null } : prior);
			}
			let affected: string[] = [];
			let editor: Editor | undefined,
				focus: Action = "m",
				lastEdit: Action = "m",
				memberField: Field = "model",
				parent:
					| {
							card: Editor;
							member: string;
							query: string;
							status: typeof status;
							retryRefresh: boolean;
							stale: typeof stale;
					  }
					| undefined;
			let dialog:
				| "save"
				| "scope"
				| "switch"
				| "exit"
				| "defaults"
				| "member"
				| Field
				| undefined;
			let choice = 0,
				modelQuery = "",
				forecast: Editor | undefined,
				inherited: Description | undefined,
				generation = 0;
			let settings: "menu" | "language" | undefined,
				setting = 0,
				languageChoice = 0,
				stale: "changed" | "collision" | undefined,
				languageNotice = "";
			let status: ((width: number) => string[]) | undefined,
				busy: boolean | "reopening" = false,
				reread = false,
				retryRefresh = false;
			let size = "",
				lastHeight = 0,
				confirmed = false,
				hidden = false,
				page = 0,
				total = 0;
			const reviewed = new Set<number>();
			function resetView() {
				page = total = 0;
				confirmed = false;
				hidden = false;
				reviewed.clear();
			}
			const modeName = (mode: LanguageMode) =>
				mode === "auto"
					? `Auto — ${languageName[language ?? profile?.auto ?? "en"]}`
					: languageName[mode];
			const fieldName = (field: Field) =>
				field === "model" ? t.model : "Thinking";
			const display = (value?: string) =>
				value === "pi" ? t.follow : (value ?? t.resetField);
			const subject = (card: Editor) =>
				card.members.length ? { group: card.name } : { role: card.name };
			const identity = (card: Editor) =>
				`${card.members.length ? t.group : t.card}: ${card.name}`;
			function configure(key: string, visible: boolean) {
				if (!profile) return;
				resetView();
				if (key === "\t" || key === esc) {
					languageNotice = "";
					settings = key === "\t" || settings === "menu" ? undefined : "menu";
					return;
				}
				if (settings === "menu") {
					setting = move(key, setting, 2);
					if (key !== enter) return;
					if (!setting && !editor) {
						settings = undefined;
						return;
					}
					if (setting && editor) {
						settings = undefined;
						dialog = "scope";
						choice = Number(editor.scope === "project");
						return;
					}
					const show = (state: LanguageState) => {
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
				if (!settings) return;
				const next = move(key, languageChoice, 3);
				if (next !== languageChoice) languageNotice = "";
				languageChoice = next;
				if (key !== enter || !visible || !profile.save) return;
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
			async function reload() {
				const pos = position();
				affected = [];
				if (!session && operations.begin) {
					const state = await initialize();
					({ response, group, fileNotice } = state.initial);
					profile = state.initialLanguage;
					t = translations(profile, language ?? state.locale);
				} else ({ response, group, fileNotice } = await load());
				restore(pos);
				reread = false;
				if (!group) previewGroup = false;
			}
			async function open(
				target: { role: string } | { group: string },
				scope: EditScope = "personal",
				nested = false,
			) {
				if (!session?.open) return;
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
				if (nested && editor && "role" in target)
					parent = {
						card: editor,
						member: target.role,
						query: modelQuery,
						status,
						retryRefresh,
						stale,
					};
				focus = editor && !nested ? "p" : "m";
				lastEdit = focus;
				modelQuery = "";
				editor = card;
				stale = undefined;
				status = undefined;
				retryRefresh = false;
				if (nested) await pick(card, memberField);
			}
			function actions(card: Editor): Action[] {
				return [
					"p",
					"m",
					"t",
					"defaults",
					...card.members.map((_, i) => i),
					"s",
					"back",
				];
			}
			function options(card: Editor, field: Field) {
				const assigned = card.assignment[field],
					values = [...new Set(field === "model" ? card.models : card.levels)];
				if (assigned && assigned !== "pi" && !values.includes(assigned))
					values.unshift(assigned);
				return field === "model" && modelQuery
					? values.filter(matches(modelQuery))
					: [undefined, "pi", ...values];
			}
			async function predict(card: Editor) {
				const id = ++generation;
				forecast = undefined;
				if (dialog === "member") {
					const member = card.members[choice];
					if (!member) return;
					const next = await card.edit({
						member: member.role,
						undo: removed(member),
					});
					if (generation === id) forecast = next;
				} else if (dialog === "model" || dialog === "thinking") {
					const values = options(card, dialog);
					if (!values.length) return;
					const value = values[choice];
					const next =
						card.assignment[dialog] === value
							? card
							: await card.edit({
									field: dialog,
									...(value === undefined ? {} : { value }),
								});
					if (generation === id) forecast = next;
				}
			}
			async function pick(card: Editor, field: Field) {
				dialog = field;
				lastEdit = focus = field === "model" ? "m" : "t";
				if (
					field === "model" &&
					!options(card, field).includes(card.assignment[field])
				)
					modelQuery = "";
				choice = options(card, field).indexOf(card.assignment[field]);
				inherited = undefined;
				const pending = predict(card);
				const id = generation;
				const from =
					card.assignment[field] === undefined
						? card
						: await card.edit({ field });
				if (id === generation) inherited = from.proposed;
				await pending;
			}
			async function leave() {
				if (parent) {
					editor = parent.card;
					focus = lastEdit = editor.members.findIndex(
						(m) => m.role === parent?.member,
					);
					modelQuery = parent.query;
					({ status, retryRefresh, stale } = parent);
					parent = undefined;
					return;
				}
				editor = undefined;
				stale = undefined;
				retryRefresh = false;
				status = undefined;
				if (reread) await reload();
			}
			type Result = Awaited<ReturnType<Editor["save"]>>;
			async function receive(card: Editor, result: Result, refresh = false) {
				resetView();
				if (result === "saved" || refresh) dialog = undefined;
				retryRefresh = refresh;
				reread = true;
				if (result === "saved") {
					const saved = (width?: number) => [
						`${t.saved} · ${scopeName(card.scope)} · ${ellipsize(card.name, width)}`,
					];
					if (parent) {
						await leave();
						const outer = editor;
						if (outer) await refreshParent(outer);
						const message = status;
						status = (width) => [...saved(width), ...(message?.(width) ?? [])];
						return;
					}
					status = () => saved();
					if (response.kind === "list") {
						editor = undefined;
						await reload();
						return;
					}
					busy = "reopening";
					const reopened = await session?.open(
						request,
						subject(card),
						card.scope,
						true,
					);
					if (reopened && "kind" in reopened) {
						editor = undefined;
						response = reopened;
						status = () => saved();
						return;
					}
					modelQuery = "";
					editor = reopened;
					focus = lastEdit = "m";
					return;
				}
				if (typeof result === "string") {
					const code = result === "conflict" ? "collision" : result;
					if (code === "changed" || code === "collision") {
						dialog = undefined;
						stale = code;
						retryRefresh = false;
					}
					if (refresh) focus = "s";
					status = () =>
						code === "unstablePersonal" ? [t.mine, t.unstable] : [t[code]];
					return;
				}
				if ("edit" in result) {
					editor = result;
					if (!result.canSave) dialog = undefined;
					stale = undefined;
					retryRefresh = false;
					status = refresh ? undefined : () => [t.review];
					return;
				}
				if (refresh) focus = "s";
				status = () =>
					[result.role, ...warning(result, true)].filter(
						(line): line is string => !!line,
					);
			}
			async function refreshParent(card: Editor) {
				await receive(card, await card.save({ previewOnly: true }), true);
			}
			const prohibited = () => forecast?.assignmentIssue;
			function change(card: Editor, key: string, visible: boolean) {
				const moving = direction(key) || key === home || key === end;
				if (dialog === "save") {
					if (key === enter) {
						if (!visible || !card.canSave || stale) return;
						resetView();
						return card.save().then((result) => receive(card, result));
					}
					dialog = undefined;
					if (key === esc) {
						resetView();
						return;
					}
				}
				const previous = dialog;
				if (previous === "member" && key === enter && !visible) return;
				resetView();
				function canEdit() {
					if (!retryRefresh || card.changed) return true;
					// Keep the parent clean so retry can load a verified snapshot.
					dialog = undefined;
					focus = "s";
					return false;
				}
				if (previous) {
					if (key === esc && previous === "model" && modelQuery) {
						modelQuery = "";
						return pick(card, previous);
					}
					if (key === esc) {
						generation++;
						dialog = undefined;
						if (previous === "exit" || previous === "switch") focus = lastEdit;
						return;
					}
					if (previous === "model" || previous === "thinking") {
						const values = options(card, previous);
						if (previous === "model") {
							const next =
								key === enter && !values.length ? "" : search(modelQuery, key);
							if (next !== modelQuery) {
								modelQuery = next;
								choice = Math.max(
									0,
									options(card, previous).indexOf(card.assignment.model),
								);
								return predict(card);
							}
						}
						if (moving) {
							choice = move(key, choice, values.length);
							return predict(card);
						}
						if (key === enter && forecast && !prohibited() && canEdit()) {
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
						if (key === enter && forecast && visible && canEdit()) {
							editor = forecast;
							dialog = undefined;
							status = undefined;
						}
						return;
					}
					if (previous === "defaults") {
						choice = move(key, choice, 5 + Number(!!card.members.length));
						if (key !== enter) return;
						dialog = undefined;
						if (choice === 5) {
							dialog = "member";
							choice = 0;
							return predict(card);
						}
						if (!canEdit()) return;
						const field = choice === 0 || choice === 3 ? "model" : "thinking";
						return card
							.edit(
								choice === 2
									? {}
									: choice > 2
										? { field, value: "pi" }
										: { field },
							)
							.then((next) => {
								editor = next;
								status = undefined;
							});
					}
					choice = move(key, choice, 2);
					if (key !== enter) return;
					if (previous === "scope") {
						const scope = choice ? "project" : "personal";
						dialog = undefined;
						if (scope === card.scope) return;
						if (card.changed) {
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
					if (!visible) return;
					dialog = undefined;
					if (previous === "exit") return leave();
					return open(
						subject(card),
						card.scope === "personal" ? "project" : "personal",
					);
				}
				const stops = actions(card);
				if (moving) {
					focus = stops[move(key, stops.indexOf(focus), stops.length)] ?? "m";
					if (focus !== "s" && focus !== "back") lastEdit = focus;
					return;
				}
				if (typeof focus === "number" && (key === left || key === right)) {
					memberField = key === left ? "model" : "thinking";
					return;
				}
				if (key === esc || (key === enter && focus === "back")) {
					if (!card.changed) return leave();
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
				} else if (key === "u" && card.members.length) {
					focus = lastEdit = "defaults";
					dialog = "member";
					choice = 0;
					return predict(card);
				} else if (key === "r") {
					if (!canEdit()) return;
					return card.edit({}).then((next) => {
						editor = next;
						status = undefined;
						focus = lastEdit = "defaults";
					});
				} else if (key !== enter) return;
				if (focus === "m" || focus === "t")
					return pick(card, focus === "m" ? "model" : "thinking");
				if (focus === "p") {
					dialog = "scope";
					choice = Number(card.scope === "project");
					return;
				}
				if (focus === "defaults") {
					dialog = "defaults";
					choice = 0;
					return;
				}
				if (typeof focus === "number") {
					const row = card.members[focus];
					if (row) return open({ role: row.role }, card.scope, true);
					return;
				}
				if (focus === "s") {
					if (retryRefresh) return visible ? refreshParent(card) : undefined;
					if (!stale && card.canSave) dialog = "save";
				}
			}
			function render(width: number) {
				const H = height?.() ?? 46;
				const { room: w, wide, limit: h } = geometry(width, H);
				if (size !== `${width}/${H}`) {
					size = `${width}/${H}`;
					resetView();
				}
				lastHeight = H;
				confirmed = hidden = false;
				if (width <= 0 || H <= 0) {
					hidden = true;
					return [];
				}
				const minimum = width >= 38 && H >= 16;
				const lines = (...texts: string[]) =>
					texts.flatMap((text) =>
						text === t.changed || text === t.editorBusy
							? wrapNotice(text, w)
							: wrap(text, w),
					);
				const cut = (text: string, suffix = "") => ellipsize(text, w, suffix);
				const prefix = (on: boolean) => (on ? "› " : "  ");
				const option = (text: string, on: boolean, checked = false) =>
					prefix(on) + (checked ? "✓ " : "") + text;
				const info = [
					...(languageNotice ? [languageNotice] : []),
					...(profile && !profile.save ? [t.languageRead] : []),
					...(status?.(w) ?? (stale ? [t[stale]] : [])),
				];
				const file = editor ? editor.fileNotice : fileNotice;
				const diagnostics = [
					...info,
					...(file ? [t[file.code], file.address] : []),
				];
				const labels = (d: Description, name: string | null) =>
					fieldLabels(d, name).map((f) => `${f.label} · ${f.source}`);
				const marker = (item: Editor["members"][number]) =>
					differs(item) ? "→" : "=";
				const tabs = pair(wide ? t.title : t.agents, `Tab ${t.sections}`, w);
				const enlarge = () => [
					cut(width >= 128 && H >= 46 ? t.limit : t.enlarge),
				];
				const pager = "PgUp/PgDn";
				const bar = "─".repeat(w);
				function queryBar(value: string, placeholder: string) {
					if (!value) return pair(`⌕ ${ellipsize(placeholder, w - 5)}`, "/", w);
					let result = "",
						available = w - 4;
					if (measure(value) <= available) result = value;
					else {
						for (const c of Array.from(graphemes.segment(value)).reverse()) {
							if (measure(result) + cells(c.segment) >= available) break;
							result = c.segment + result;
						}
						result = "…" + result;
					}
					return `⌕ ${result}▏`;
				}
				function footer(body: string[], foot: string[]) {
					const n = Math.max(0, h - foot.length);
					return [
						...body.slice(0, n),
						...(Array(Math.max(0, n - body.length)).fill("") as string[]),
						...foot.slice(-h),
					];
				}
				function viewport(
					head: string[],
					body: string[],
					index: number,
					hint: string,
					force = false,
				) {
					const room = Math.max(1, h - head.length - 1);
					const cursor =
						index < room - 2
							? 0
							: Math.min(
									Math.max(0, index - Math.floor(room / 2)),
									Math.max(0, body.length - room),
								);
					const top = page
						? Math.min((page - 1) * room, Math.max(0, body.length - room))
						: cursor;
					total =
						body.length > room || force
							? Math.max(1, Math.ceil(body.length / room))
							: 0;
					if (total) {
						const range = `${top + 1}–${Math.min(body.length, top + room)}/${body.length} ${pager}`;
						if (head.at(-1) === bar)
							head[head.length - 1] = pair(
								"─".repeat(Math.max(0, w - measure(range))),
								range,
								w,
							);
						else hint = pair(ellipsize(hint, w - measure(pager) - 1), pager, w);
					}
					if (page) hint = `Enter ${t.focus}  ${t.back}`;
					hidden =
						!!page ||
						index < top ||
						index >= top + room ||
						head.length >= h - 1;
					return footer([...head, ...body.slice(top, top + room)], [hint]);
				}
				// Review pages are made from complete labelled blocks. Every continuation
				// repeats the object and field, and earns credit only when actually rendered.
				function review(
					summary: string[],
					sections: Section[],
					required: boolean,
					allowed = minimum,
				) {
					const pages: string[][] = [];
					const capacity = h - 1;
					if (h < 4) return enlarge();
					let valid = true,
						separate = false;
					for (const { label, value } of sections) {
						const title = label.split("\n").flatMap((x) => lines(x)),
							text = lines(value),
							step = capacity - title.length;
						if (
							step < 1 ||
							title.join("") !== label.replaceAll("\n", "") ||
							text.join("") !== value
						) {
							valid = false;
							break;
						}
						if (text.length > step) {
							separate = true;
							for (let i = 0; i < text.length; i += step)
								pages.push([...title, ...text.slice(i, i + step)]);
							continue;
						}
						const last = pages.at(-1);
						const block = [...title, ...text];
						if (
							!separate &&
							last &&
							last.length + block.length <= capacity &&
							last.length < capacity - 1
						)
							last.push(...block);
						else pages.push(block);
						separate = false;
					}
					total = pages.length;
					if (!valid || !total) return enlarge();
					if (page) {
						page = Math.min(page, total);
						if (allowed) reviewed.add(page);
						hidden = true;
						return footer(pages[page - 1] ?? [], [
							(!allowed
								? `Esc  ${pager} ${page}/${total}`
								: `Enter ${t.summary}  ${t.back}  ${pager} ${page}/${total}`
							).replace(`  ${t.back}  `, w < 40 ? "  " : `  ${t.back}  `),
						]);
					}
					const done = !required || reviewed.size === total;
					const intent =
						dialog === "member" || retryRefresh
							? t.select
							: t.save.split(" ")[0];
					const progress = !allowed
						? `${t.enlarge.split(" ")[0]} Esc`
						: required && !done
							? `${t.read} ${reviewed.size}/${total}`
							: `Enter ${intent}`;
					const hint = pair(
						ellipsize(
							measure(`${progress}  ${t.back}`) > w - 10
								? `${progress} Esc`
								: `${progress}  ${t.back}`,
							w - 10,
						),
						pager,
						w,
					);
					if (summary.length >= h || summary.some((line) => measure(line) > w))
						return enlarge();
					confirmed = allowed && done;
					return footer(summary, [hint]);
				}
				function memberData(card: Editor, m: Editor["members"][number]) {
					const overrides = fields.flatMap((k) => {
						const value = m.assignment[k] ?? m.before[k];
						if (value === undefined) return [];
						const remove = m.assignment[k] === undefined;
						const action =
							card.scope === "project"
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
					const byField = fieldLabels(m.proposed, card.name, m.differences).map(
						({ key, label, source, mark }) => {
							const before = fieldLabels(m.current, card.name).find(
								(f) => f.key === key,
							);
							return [
								...(before &&
								(before.label !== label || before.source !== source)
									? [`${t.current} · ${before.label} · ${before.source}`]
									: []),
								`${t.forecast} · ${label}${mark} · ${source}`,
							];
						},
					);
					return { changes: byField.flat(), byField, overrides };
				}
				function saveView(card: Editor) {
					if (!minimum) return enlarge();
					const shared = card.scope === "project";
					const name = identity(card),
						scope = scopeName(card.scope),
						count = card.members.length
							? `${card.members.filter(differs).length}/${card.members.length}`
							: "";
					const selected = fieldLabels(card.proposed, card.group);
					const [model, level] = selected;
					const result = `${model.value} · ${level.value}`;
					const changes = fields.flatMap((k) => {
						const value = card.assignment[k],
							before = card.before[k];
						if (value === before) return [];
						return [
							{
								label: `${t.inScope} · ${fieldName(k)}`,
								value:
									value === undefined
										? `${t.resetField}: ${before}`
										: display(value),
							},
						];
					});
					const masked = selected.filter((f) => {
						const k = f.key;
						return (
							card.assignment[k] !== card.before[k] &&
							(card.proposed[k].scope === "session" ||
								(shared && card.proposed[k].scope === "personal"))
						);
					});
					const overrides = masked.map((f) =>
						card.proposed[f.key].scope === "session" ? t.masked : t.override,
					);
					const effects = [
						...new Set(overrides),
						...(card.importsProject ? [t.importsProject] : []),
					];
					const header = lines(
						...info,
						name,
						scope,
						audience(card.scope),
						...(shared ? [card.destination, t.git, t.publish] : []),
						...effects,
					);
					const sections: Section[] = [
						{ label: card.members.length ? t.group : t.card, value: card.name },
					];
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
					const roster = card.members.map((m, i) => {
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
						const exceptions = fieldLabels(m.proposed, card.name).flatMap(
							(f) => {
								const k = f.key,
									d = m.proposed[k],
									base = card.proposed[k];
								const old = m.before[k],
									value = m.assignment[k];
								const removal = old !== undefined && value === undefined;
								if (
									d.scope === base.scope &&
									d.source === base.source &&
									d.value === base.value &&
									!old &&
									!value
								)
									return [];
								const area = d.scope ? t[d.scope] : t.unset;
								const assigned = removal
									? `−${fieldName(k)}: ${old}`
									: value && d.scope !== card.scope
										? `${fieldName(k)}: ${value}`
										: "";
								return [
									{
										area,
										assigned,
										label: `${fieldName(k)}: ${f.value}${d.source.endsWith("-pi") ? " · Pi" : ""}`,
										source: f.source,
									},
								];
							},
						);
						const summary = [
							row,
							...exceptions.map((e) =>
								e.assigned
									? `${e.area} · ${e.assigned} · ${e.label} · ${e.source}`
									: `${e.source} · ${e.label}`,
							),
						].join(" · ");
						const same =
							exceptions.length &&
							exceptions.every(
								(e) =>
									e.area === exceptions[0]?.area &&
									!e.assigned &&
									e.source.endsWith(t.role),
							);
						const compact = same
							? [
									row,
									exceptions[0]?.area,
									...exceptions.map((e) => e.label),
								].join(" · ")
							: summary;
						return { summary, compact };
					});
					const command = `› ${t.save}`;
					const address = lines(card.destination);
					if (shared && address.join("") !== card.destination) return enlarge();
					const full = [
						...header,
						...lines(
							count ? `${result} · ${count}` : result,
							...selected.map((f) => `${fieldName(f.key)} · ${f.source}`),
							...changes.map((c) => `${c.label}: ${c.value}`),

							...roster.map((m) => m.summary),
						),
						command,
					];
					if (full.length < h) return review(full, sections, false);
					const compactHeading = `${scope} ${card.name}${count ? " " + count : ""}`;
					const compactEffects = shared
						? [...address, t.compactGit, t.publication]
						: [t.audience];
					const core = lines(...info, ...compactEffects, ...effects);
					const extras = changes
						.filter(
							(c) =>
								c.value.startsWith(t.resetField) ||
								c.value === t.follow ||
								masked.length,
						)
						.map((c) => `${c.label}: ${c.value}`);
					const summary = lines(
						compactHeading,
						selected
							.map((f) => {
								const assigned = card.assignment[f.key];
								return assigned !== undefined &&
									assigned !== card.before[f.key] &&
									assigned === f.value
									? `→${f.value}`
									: f.value;
							})
							.join(" · "),
						...extras,
						...(!card.members.length
							? selected.map((f) => `${fieldName(f.key)} · ${f.source}`)
							: []),
					);
					const brief = [
						...summary,
						...core,
						...lines(...roster.map((m) => m.compact)),
						command,
					];
					if (brief.length < h) return review(brief, sections, false);
					const fixed = lines(
						...info,
						scope,
						...(shared
							? [t.sharedAudience, ...address, t.git, t.publish]
							: [t.audience]),
						...effects,
					);
					const head = fixed.length + 3 < h ? fixed : [scope, ...core];
					const short = [
						...head,
						pair(ellipsize(name, w - count.length - 1), count, w),
						cut(result),
						command,
					];
					return review(short, sections, true);
				}
				function memberView(card: Editor) {
					const m = card.members[choice],
						next = forecast?.members[choice];
					if (!m) return [];
					const label = removed(m) ? t.undo : t.resetField;
					const title = `› ${label} · ${m.role}`;
					if (!next)
						return [
							cut(identity(card)),
							scopeName(card.scope),
							...lines(title),
						];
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
							.flatMap((x) =>
								x.startsWith(t.supported)
									? [t.supported, x.slice(t.supported.length + 2)]
									: [x],
							)
							.map((value) => ({ label: id, value })),
					];
					const full = lines(
						title,
						scopeName(card.scope),
						...labels(after, card.name),
						...warning(after, true),
					);
					const long = full.length >= h;
					return review(
						long
							? [
									cut(title),
									scopeName(card.scope),
									...warning(after, false).map((x) => cut(x)),
								]
							: full,
						sections,
						long,
					);
				}
				function choices(
					head: string[],
					items: string[],
					at: number,
					hint: string,
					guard = false,
				) {
					const body = items.map((s, i) => option(s, i === at));
					if (guard) {
						const all = lines(...head, ...body);
						if (all.length >= h) return enlarge();
						confirmed = true;
						return footer(all, [hint]);
					}
					return viewport(head.slice(0, Math.max(0, h - 2)), body, at, hint);
				}
				function configureView() {
					if (settings === "menu")
						return choices(
							[`${t.sections} · ${t.settings.slice(4)}`],
							editor
								? ["Language / Язык", t.where]
								: [t.agents, "Language / Язык"],
							setting,
							`Enter ${t.open}  ${t.back}`,
						);
					if (!minimum || !settings) return enlarge();
					const items = modes.map(
						(m) => (profile?.mode === m ? "✓ " : "") + modeName(m),
					);
					return choices(
						lines(
							"Language / Язык",
							t.profile,
							...(languageNotice
								? [languageNotice]
								: !profile?.save
									? [t.languageRead]
									: []),
						),
						items,
						languageChoice,
						t.pick,
						true,
					);
				}
				function pickerView(card: Editor, field: Field) {
					const values = options(card, field);
					const model = field === "model";
					const issue = prohibited();
					const head = [
						model
							? `${wide ? card.name + " · " : ""}${t.chooseModelTitle}`
							: "Thinking",
						...(model ? [queryBar(modelQuery, t.searchModel)] : []),
						scopeName(card.scope),
						audience(card.scope),
					];
					const foot = `${!forecast && values.length ? t.busy : issue ? "↑↓" : `Enter ${values.length ? t.select : t.clear}`}  ${model && modelQuery ? `Esc ${t.clear}` : t.back}`;
					const body: string[] = [];
					let index = 0;
					values.forEach((v, i) => {
						if (i === choice) index = body.length;
						body.push(
							...lines(
								option(
									v === undefined ? t.inherit : display(v),
									choice === i,
									card.assignment[field] === v,
								),
							),
						);
						if (v === undefined && inherited && h >= 12) {
							const f = fieldLabels(inherited, card.group)[model ? 0 : 1];
							body.push(...lines(`  ${f.label} · ${f.source}`));
						}
					});
					if (!values.length) body.push(t.noMatch, `› ${t.clearSearch}`);
					const warnings = issue
						? lines(`🔒 ${warning(issue, true).join(" · ")}`)
						: [];
					const header = head.slice(0, Math.max(1, h - warnings.length - 3));
					return viewport([...header, ...warnings, bar], body, index, foot);
				}
				function cardView(card: Editor) {
					const title = identity(card),
						scope = scopeName(card.scope);
					const hint = `↑↓ Enter ${t.open}  ${t.back}`;
					if (dialog === "scope")
						return choices(
							[
								t.where,
								...(!wide && h >= 8
									? lines(audience(choice ? "project" : "personal"))
									: []),
							],
							[t.mine, t.shared].map(
								(s, i) =>
									(scope === s ? "✓ " : "") +
									s +
									(wide ? " · " + audience(i ? "project" : "personal") : ""),
							),
							choice,
							t.pick,
						);
					if (dialog === "exit" || dialog === "switch") {
						const warning = lines(
							scope,
							...(dialog === "switch"
								? [
										`→ ${scopeName(card.scope === "project" ? "personal" : "project")}`,
									]
								: []),
							t.lost,
						);
						return choices(
							[cut(title), ...warning],
							[t.stay, dialog === "switch" ? t.discard : t.exit],
							choice,
							t.pick,
							true,
						);
					}
					if (dialog === "defaults")
						return choices(
							[cut(title), t.defaults],
							[
								`${t.resetField} · ${t.model}`,
								`${t.resetField} · Thinking`,
								t.resetBoth,
								`${t.follow} · ${t.model}`,
								`${t.follow} · Thinking`,
								...(card.members.length ? [t.member] : []),
							],
							choice,
							t.pick,
						);
					if (dialog === "member") return memberView(card);
					if (dialog === "save") return saveView(card);

					if (dialog) return pickerView(card, dialog);
					let body: string[] = [];
					let at = 0;
					const add = (action: Action, text: string) => {
						if (focus === action) at = body.length;
						body.push(...lines(option(text, focus === action)));
					};
					const notices = lines(...diagnostics);
					const badge = card.changed ? t.draft : t.settings;
					const head = [
						pair(ellipsize(title, w - measure(badge) - 1), badge, w),
						bar,
					];
					add("p", wide ? `${t.where} ${scope}` : pair(t.to, scope, w - 2));
					body.push(
						...lines(
							audience(card.scope),
							...(card.scope === "project"
								? [t.git, t.publish, card.destination]
								: []),
						),
					);
					const cell = Math.floor((w - 14) / 2);
					const row = (name: string, a: string, b: string) =>
						pad(name, 14) + pad(a, cell) + b;
					body.push(
						wide
							? row("", t.current, t.forecast)
							: cut(`${t.current} → ${t.forecast}`),
					);
					const before = fieldLabels(card.current, card.group);
					fieldLabels(card.proposed, card.group).forEach((f, i) => {
						const key = i ? "t" : "m",
							a = before[i] ?? before[0];
						const field = fieldName(f.key);
						if (wide && measure(a.value) < cell && measure(f.value) <= cell) {
							if (focus === key) at = body.length;
							body.push(row(option(field, focus === key), a.value, f.value));
							const l = wrap(a.source, cell - 1),
								r = wrap(f.source, cell);
							for (let j = 0; j < Math.max(l.length, r.length); j++)
								body.push(row("", l[j] ?? "", r[j] ?? ""));
						} else {
							const delta = (x: string, y: string) =>
								x === y ? y : `${x} → ${y}`;
							const value = delta(a.value, f.value);
							add(
								key,
								measure(field + value) + 3 <= w
									? pair(field, value, w - 2)
									: field,
							);
							if (measure(field + value) + 3 > w) body.push(...lines(value));
							body.push(...lines(`  ${delta(a.source, f.source)}`));
						}
						if (
							card.assignment[f.key] !== card.before[f.key] &&
							(card.assignment[f.key] === undefined ||
								card.proposed[f.key].scope !== card.scope ||
								card.assignment[f.key] === "pi")
						)
							body.push(
								...lines(
									`${t.inScope}: ${display(card.assignment[f.key])}${card.assignment[f.key] === undefined ? " · " + display(card.before[f.key]) : ""}`,
								),
							);
					});
					const problem = card.assignmentIssue ?? card.proposed;
					const blocked = card.members.find((m) => m.proposed.reason);
					const reason = blocked?.proposed ?? problem;
					const inlineRows = new Set<number>();
					let explanation: string[] = [];
					const addIssue = (issue: Pick<Description, "reason" | "fix">) => {
						const message = lines(
							...warning(issue, true).flatMap((x) =>
								!wide && x.startsWith(t.supported)
									? [t.supported, x.slice(t.supported.length + 2)]
									: [x],
							),
						);
						if (issue === reason) explanation = message;
						if (issue.reason && issue.reason === reason.reason)
							for (const i of message.keys()) inlineRows.add(body.length + i);
						body.push(...message);
					};
					addIssue(problem);
					add("defaults", t.defaults);
					card.members.forEach((m, i) => {
						const data = memberData(card, m);
						add(
							i,
							`${m.role} · ←→ ${fieldName(memberField)} · ${marker(m)}${differs(m) ? "" : " " + t.unchanged}`,
						);
						body.push(
							...lines(...data.changes, ...data.overrides.map((x) => x.value)),
						);
						addIssue(m.proposed);
					});
					if (retryRefresh && busy) {
						if (focus === "s") at = body.length;
					} else
						add(
							"s",
							retryRefresh
								? t.retryRead
								: card.canSave && !stale
									? t.save
									: t.disabled,
						);
					if (!card.changed) body.push(t.noChanges);
					add("back", t.return);
					if (typeof focus === "number" && !page && h <= 10) {
						hidden = h < 3;
						const member = card.members[focus];
						if (member) {
							const { changes } = memberData(card, member);
							const description = fieldLabels(member.proposed, card.name);
							const info = member.proposed.reason
								? warning(member.proposed, true).flatMap((x) =>
										x.startsWith(t.supported)
											? [x.slice(t.supported.length + 2)]
											: [x],
									)
								: [
										...(differs(member) ? [] : [t.unchanged]),
										...new Set(
											[
												...fieldLabels(member.current, card.name),
												...description,
											].map((f) => f.source),
										),
									];
							total = Math.ceil(body.length / Math.max(1, h - 3));
							return footer(
								[
									cut(`${member.role} · ${scope}`),
									`› ←→ ${fieldName(memberField)} · ${marker(member)}`,
									...info,
									...changes.map((x) => cut(x)),
								],
								[`${pager}  ${t.back}`],
							);
						}
					}
					// Keep a refusal next to the actions even when the affected member
					// is far above the viewport. Full details remain pageable.
					const disabled = retryRefresh || !card.canSave || stale;
					const pinned: string[] = [];
					if (
						disabled &&
						(focus === "s" || focus === "back") &&
						!page &&
						body.length + head.length + notices.length >= h
					) {
						pinned.push(scope);
						const proposed = stale
							? card.proposed
							: (blocked?.proposed ?? card.proposed);
						if (!stale && blocked) pinned.push(cut(blocked.role));
						pinned.push(
							cut(
								proposed.model.value ?? t.unknown,
								` · ${proposed.thinking.value ?? t.unknown}`,
							),
						);
						if (stale)
							pinned.push(
								...fields
									.filter((k) => card.before[k] !== card.assignment[k])
									.map((k) =>
										cut(`${fieldName(k)}: ${display(card.assignment[k])}`),
									),
							);
						else if (inlineRows.size) {
							// Only the action view moves the warning. Detail pages keep every row.
							body = body.filter((_, i) => !inlineRows.has(i));
							at -= inlineRows.size;
							if (!notices.includes(explanation[0] ?? ""))
								pinned.push(...explanation);
						}
					}
					const room = Math.max(0, h - head.length - 4);
					const intro = [...head, ...pinned.slice(0, room)];
					const count = Math.max(0, room - pinned.length);
					intro.push(...notices.slice(0, count));
					if (notices.length > count) {
						body.unshift(...notices.slice(count));
						at += notices.length - count;
					}
					if (typeof focus === "number" && !page && card.members[focus]) {
						const member = card.members[focus];
						const active = `› ←→ ${fieldName(memberField)} · ${member?.role}`;
						if (measure(body[at] ?? "") >= w) body[at] = cut(active);
					}
					const view = viewport(
						intro,
						body,
						at,
						focus === "s" && disabled ? t.back : hint,
						pinned.length > 0,
					);
					if (retryRefresh && focus === "s" && !busy)
						confirmed =
							!hidden &&
							lines(...info).length <= count &&
							measure(`› ${t.retryRead}`) <= w;
					return view;
				}
				function detailsView(
					d: Description,
					name: string,
					team: string | null,
					marks?: (keyof Fields)[] | null,
				) {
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
					const all = lines(
						who,
						...full.flatMap((f) => [f.label + f.mark, `  ${f.source}`]),
						...warnings,
						...diagnostics,
						...(more ? [option(groupChoice, previewGroup)] : []),
					);
					if (page) return viewport([], all, 0, t.back, true);
					const body = measure(who) > w * 4 ? [cut(who)] : lines(who);
					for (const f of full) {
						if (wide && measure(f.label + f.source) + 1 <= w)
							body.push(pair(f.label + f.mark, f.source, w));
						else
							body.push(
								ellipsize(f.label, w, f.mark),
								ellipsize(
									"  " + f.source.replace(/ · Pi$/, ""),
									w,
									f.source.endsWith(" · Pi") ? " · Pi" : "",
								),
							);
					}
					body.push(
						...(details && h > 7 && body.length + warnings.length >= h
							? warnings.slice(0, 1)
							: warnings),
						...lines(...diagnostics),
					);
					if (more) body.push(cut(option(groupChoice, previewGroup)));
					if (response.kind === "preview" && response.proposed)
						body.push(
							...lines(
								t.forecast,
								...labels(response.proposed, team),
								...warning(response.proposed, true),
							),
						);
					total =
						all.length > h - 2 || all.some((x) => measure(x) >= w)
							? Math.max(1, Math.ceil(all.length / Math.max(1, h - 1)))
							: 0;
					if (body.length < h && (h !== 7 || !warnings.length))
						return footer(
							[
								...(body.length + 1 < h && !details
									? body.length + 2 < h
										? [tabs, bar]
										: [tabs]
									: []),
								...body,
							],
							[hint],
						);
					if (h < 7 && warnings.length) {
						if (more && previewGroup)
							return footer(
								[cut(option(groupChoice, true)), ...warnings],
								[hint],
							);
						hidden = !!session?.open && h < 4;
						return footer(
							[cut(warning(d, false)[0] ?? ""), ...body],
							[h < 4 ? (details ? t.back : t.dismiss) : hint],
						);
					}
					const compact = lines(
						...(h === 7 &&
						!details &&
						!diagnostics.length &&
						warnings.length > 0 &&
						warnings.length < 3
							? [tabs]
							: []),
						...diagnostics,
						...(more && previewGroup
							? [cut(option(groupChoice, true))]
							: [cut(who)]),
						`${full[0].value} · ${full[1].label}`,
						...warnings,
					);
					if (h <= 2 || !compact.slice(0, h - 1).some((x) => x.startsWith("›")))
						hidden = true;
					if (h <= 7) return [...compact.slice(0, h - 1), hint].slice(-h);
					return footer(compact, [`${pager}  ${hint}`]);
				}
				function listView() {
					if (response.kind === "denied") {
						const what =
							response.reason === errors.invalid[0]
								? [t.invalid]
								: response.reason === errors.conflict[0]
									? [`${t.conflict}: ${response.role}`]
									: warning(response, true);
						const data = lines(
							...info,
							...what,
							...(affected.length
								? [`${t.affected}: ${affected.join(", ")}`]
								: []),
							...(profile && !profile.save ? [t.languageRead] : []),
						);
						return viewport(
							[],
							data,
							0,
							response.reason === errors.invalid[0]
								? t.dismiss
								: `${t.retryRead}  ${t.dismiss}`,
						);
					}
					if (response.kind === "preview")
						return detailsView(response.current, response.role, group);
					const active = rows[cursor];
					const errorsList = lines(
						...diagnostics,
						...response.conflicts.map((x) => `${t.conflict}: ${x}`),
						...response.malformed.map((x) => `${t.malformed}: ${x}`),
					);
					const searchLine = queryBar(query, t.search);
					const closeHint = query ? `Esc ${t.clear}` : t.dismiss;
					if (!active)
						return viewport(
							[tabs, searchLine],
							lines(
								...errorsList,
								...(query ? [t.noMatch] : [t.empty, t.hint]),
								...(query ? [`› ${t.clearSearch}`] : busy ? [] : [t.retryRead]),
							),
							0,
							closeHint,
						);
					if (details)
						return detailsView(
							active.current,
							active.role,
							active.group.name,
							active.differences,
						);
					const focused = onHeader ? active.group.header : active.current;
					if (
						!wide &&
						(h <= 9 || (h === 10 && focused?.reason === errors.offline[0])) &&
						focused?.reason &&
						!onHeader
					)
						return detailsView(
							active.current,
							active.role,
							active.group.name,
							active.differences,
						);
					const col = Math.floor((w - 2) * 0.36) + 2,
						levelWidth = Math.floor((w - 2) * 0.35);
					const columns = (id: string, a: string, b: string) =>
						pad(id, col) + pad(a, levelWidth) + b;
					const heading = columns(`  ${t.heading}`, t.model, "Thinking");
					const table: string[] = [];
					let at = 0,
						groupAt = 0;
					function record(
						id: string,
						d: Description | null,
						team: string | null,
						selected: boolean,
						marks?: (keyof Fields)[],
					) {
						if (selected) at = table.length;
						const title = option(id, selected);
						if (!d) {
							table.push(cut(title));
							return;
						}
						const [m, l] = fieldLabels(d, team, marks);
						if (wide) {
							const own = measure(title) >= col;
							if (own) table.push(...lines(title));
							const add = (name: string, a: string, b: string) => {
								const left = wrap(a, levelWidth - 1),
									right = wrap(b, w - col - levelWidth);
								for (let i = 0; i < Math.max(left.length, right.length); i++)
									table.push(
										columns(i ? "" : name, left[i] ?? "", right[i] ?? ""),
									);
							};
							add(own ? "" : title, m.value + m.mark, l.value + l.mark);
							const compact = (s: string) =>
								w < 70 && team && team !== t.role && team !== "Pi"
									? s.replace(`${t.group}: ${team}`, team)
									: s;
							add("", compact(m.source), compact(l.source));
						} else {
							table.push(
								...(measure(title) > w * 4 ? [cut(title)] : lines(title)),
							);
							const model = m.value + m.mark,
								level = l.value + l.mark;
							if (measure(model + level) + 3 <= w)
								table.push(pair(`  ${model}`, level, w));
							else
								table.push(
									cut("  " + m.value, m.mark),
									cut("  " + l.value, l.mark),
								);
						}
						table.push(...lines(...warning(d, false)));
					}
					for (const [i, row] of rows.entries()) {
						const { group: g, folded } = row;
						if (g !== rows[i - 1]?.group) {
							if (g === active.group) groupAt = table.length;
							const n = g.roles.length;
							const unit =
								t === en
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
							const count = query ? `${row.found} / ${n}` : `${n} ${unit}`;
							record(
								ellipsize(
									`${folded ? "▸" : "▾"} ${g.name ?? t.ungrouped}`,
									w - 2,
									` · ${count}`,
								),
								g.header,
								g.name,
								onHeader && row === active,
							);
						}
						if (!folded)
							record(
								"  " + row.role,
								row.current,
								g.name,
								!onHeader && row === active,
								row.differences ?? undefined,
							);
					}
					const hint = session?.open
						? `↑↓ ←→ Enter ${t.open}  ${closeHint}`
						: `↑↓ Enter ${t.open}  ${closeHint}`;
					const sources =
						!wide && focused
							? fieldLabels(focused, active.group.name).flatMap((f) => {
									const text = pad(fieldName(f.key), 10) + f.source;
									const parts = wrap(text, w);
									if (parts.length <= 2) return parts;
									return [
										parts[0] ?? "",
										ellipsize(
											text.slice(parts[0]?.length).replace(/ · Pi$/, ""),
											w,
											f.source.endsWith(" · Pi") ? " · Pi" : "",
										),
									];
								})
							: [];
					const tail = [t.difference, ...(wide ? [] : [bar]), hint];
					const foot =
						h >= 10
							? [...sources, ...(errorsList.length && h < 14 ? [hint] : tail)]
							: [hint];
					const available = h - foot.length;
					const head: string[] = [];
					const reserve = Math.min(
						available,
						Math.max(
							1,
							Math.min(
								wide ? 4 : focused?.reason || table.length < 10 ? 8 : 7,
								table.length,
							),
						),
					);
					const spare = available - reserve;
					const notices =
						errorsList.length <= spare - 2
							? errorsList
							: errorsList.length
								? [cut(errorsList[0] ?? "")]
								: [];
					if (
						h === 8 &&
						wide &&
						query &&
						errorsList.length &&
						table.length <= 7
					) {
						return footer(
							[
								searchLine,
								`${errorsList[0]} · ${t.hiddenShort}: ${response.malformed.length + response.conflicts.length - 1}`,
								heading,
								...table.filter((x) => !x.startsWith(" ".repeat(col))),
							],
							[hint],
						);
					}
					if (h < 9) {
						const small = [
							...(query ? [searchLine] : []),
							...(errorsList.length ? errorsList : []),
						];
						const row = table[at] ?? "";
						if (h <= 3) return [row, ...small, hint].slice(0, h);
						if (
							wide &&
							query &&
							errorsList.length &&
							h >= 7 &&
							table.length <= 7
						) {
							const compact = table.filter(
								(x) => x.trim() && !x.startsWith(" ".repeat(col)),
							);
							return footer(
								[searchLine, errorsList[0] ?? "", ...compact],
								[hint],
							);
						}
						if (wide) small.unshift(heading);
						if (small.length >= h - 1 && file) {
							hidden = true;
							return footer(small, [hint]);
						}
						return footer(
							[...small.slice(0, h - 2), row, ...table.slice(at + 1)],
							[hint],
						);
					}
					if (
						spare >
						notices.length +
							Number(!!query) +
							Number(wide) +
							Number(errorsList.length > notices.length)
					)
						head.push(tabs);
					head.push(...notices);
					if (
						errorsList.length > notices.length &&
						response.malformed.length > 1
					)
						head.push(
							`${w < 25 ? t.hiddenShort : t.hidden}: ${response.malformed.length + response.conflicts.length - 1}`,
						);
					if (query || spare > head.length + Number(wide))
						head.push(searchLine);
					if (spare > head.length + Number(wide)) head.push(bar);
					if (wide) {
						if (spare > head.length + 1) head.push(t.subtitle);
						head.push(heading);
					}
					const room = Math.max(1, available - head.length);
					const top = Math.max(
						0,
						Math.min(groupAt, table.length - room),
						at - room + Math.min(room, 2),
					);
					const all = [
						...errorsList,
						...table,
						...(focused ? lines(...labels(focused, active.group.name)) : []),
					];
					total = Math.ceil(all.length / Math.max(1, h - 1));
					if (page) return viewport([], all, 0, t.back, true);
					if (errorsList.length > notices.length || table.length > room) {
						const i = head.indexOf(bar);
						if (i >= 0)
							head[i] = pair("─".repeat(Math.max(0, w - 10)), pager, w);
						else if (foot.at(-2) === bar || foot.at(-2) === t.difference)
							foot[foot.length - 2] = pair(
								foot.at(-2) === bar
									? "─".repeat(Math.max(0, w - 10))
									: ellipsize(t.difference, w - 11),
								pager,
								w,
							);
					}
					const visible = table.slice(top, top + room);
					if (top > groupAt && !onHeader && at > top && room > 2)
						visible[0] = table[groupAt] ?? "";
					hidden = !visible.some((s) => s.startsWith("›"));
					return footer([...head, ...visible], foot);
				}
				const view =
					busy === "reopening"
						? lines(...info)
						: settings
							? configureView()
							: editor
								? cardView(editor)
								: listView();
				if (busy) {
					confirmed = false;
					const message = retryingEditor() ? [t.busy, t.dismiss] : [t.busy];
					return paint(footer(view, message), width, H, !!theme);
				}
				return paint(view, width, H, !!theme);
			}
			function retryingEditor() {
				return (
					response.kind === "denied" && response.reason === errors.editorBusy[0]
				);
			}
			function navigate(key: string) {
				const row = rows[cursor];
				if (key === home || key === end) {
					cursor = move(key, cursor, rows.length);
					onHeader = !!(rows[cursor]?.folded || (key === home && rows[0]));
					return;
				}
				if ((key === left || key === right) && row) {
					if (row.folded === (key === left)) return;
					if (row.folded) folds().delete(row.group.name);
					else folds().add(row.group.name);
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
					if (onHeader && !row.folded) onHeader = false;
					else if (cursor < rows.length - 1) {
						cursor++;
						onHeader = rows[cursor]?.group !== row.group;
					}
					return;
				}
				searchList(search(query, key));
			}
			function handleInput(data: string) {
				const key = decodeKey(data);
				if (!key || disposed || signal?.aborted) return;
				if (busy && !(key === esc && retryingEditor())) return;
				const visible = confirmed && lastHeight === (height?.() ?? 46);
				if (key === pgUp || key === pgDown) {
					page = Math.max(0, Math.min(total, page + (key === pgDown ? 1 : -1)));
					confirmed = false;
					redraw();
					return;
				}
				if (
					dialog === "save" &&
					!settings &&
					!direction(key) &&
					![home, end, enter, esc, "s", "m", "t", "p", "r"].includes(key) &&
					!(key === "u" && editor?.members.length) &&
					!(key === "\t" && profile)
				)
					return;
				if (page && key === enter) {
					page = 0;
					hidden = confirmed = false;
					redraw();
					return;
				}
				if (
					hidden &&
					(key === enter ||
						(!editor && response.kind === "preview" && key === "g"))
				)
					return;
				page = 0;
				hidden = false;
				confirmed = false;
				let task: Promise<void> | undefined;
				const prediction = dialog === "model" || dialog === "thinking";
				if (settings) task = configure(key, visible);
				else if (key === "\t" && (!dialog || dialog === "save") && profile) {
					resetView();
					settings = "menu";
					setting = 0;
					languageNotice = "";
				} else if (editor) task = change(editor, key, visible);
				else if (key === esc) {
					if (details) details = false;
					else if (response.kind === "list" && query) searchList("");
					else {
						dispose();
						return close();
					}
				} else if (details) return;
				else if (response.kind === "denied") {
					if (response.reason === errors.invalid[0]) return;
					if (key === enter) task = reload();
				} else if (response.kind === "preview") {
					if (direction(key) && group && session?.open)
						previewGroup = direction(key) > 0;
					if (key === "g" && group && session?.open) {
						if ((height?.() ?? 46) < 4) return;
						previewGroup = true;
						task = open({ group });
					} else if (key === enter) {
						if (!session?.open) details = true;
						else
							task = open(
								previewGroup && group ? { group } : { role: response.role },
							);
					}
				} else {
					const row = rows[cursor];
					if (key === enter) {
						if (!row) {
							if (query) searchList("");
							else task = reload();
						} else if (onHeader && (!row.group.name || !session?.open))
							navigate(row.folded ? right : left);
						else if (session?.open)
							task = open(
								onHeader && row.group.name
									? { group: row.group.name }
									: { role: row.role },
							);
						else details = true;
					} else navigate(key);
				}
				if (task) {
					if (!prediction) busy = true;
					redraw();
					return task
						.catch(() => {
							status = () => [t.writeFailed];
						})
						.finally(() => {
							if (!prediction) busy = false;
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
					resetView();
				},
			};
		}
		function component(...args: Parameters<typeof mount>) {
			if (operations.begin && (mounted || disposed))
				throw Error("Editor already mounted or closed");
			mounted = true;
			try {
				return mount(...args);
			} catch (error) {
				dispose();
				throw error;
			}
		}
		return { response: initial.response, component, dispose };
	};
}
export function registerMenu(
	pi: Pick<ExtensionAPI, "registerCommand">,
	open: (
		cwd: string,
		signal: AbortSignal,
	) => ReturnType<ReturnType<typeof bindMenu>>,
) {
	pi.registerCommand("agent-models", {
		async handler(_args, ctx) {
			const controller = new AbortController();
			let dispose = () => controller.abort();
			try {
				await ctx.ui.custom<void>(
					(tui, theme, _keys, done) => {
						// The profile (and thus the locale) is itself part of the initial read.
						const height = () => Math.max(1, tui.terminal?.rows ?? 46);
						let panel:
							| ReturnType<Awaited<ReturnType<typeof open>>["component"]>
							| undefined;
						let renderedColumns: number | undefined;
						let closed = false,
							failed = false;
						const redraw = () => {
							if (!closed) tui.requestRender();
						};
						dispose = () => {
							if (closed) return;
							closed = true;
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
						open(ctx.cwd, controller.signal).then((view) => {
							if (closed) {
								view.dispose();
								return;
							}
							try {
								panel = view.component(redraw, close, height, theme);
								redraw();
							} catch {
								view.dispose();
								fail();
							}
						}, fail);
						return {
							dispose,
							render(width) {
								renderedColumns = tui.terminal?.columns;
								if (panel) return panel.render(width);
								const rows = height();
								const { room } = geometry(width, rows);
								return paint(
									[en, ru].flatMap((t) =>
										wrap(failed ? t.readFailed : t.loading, room),
									),
									width,
									rows,
									!!theme,
									failed ? "warn" : "sub",
								);
							},
							handleInput(data) {
								if (renderedColumns !== tui.terminal?.columns)
									panel?.invalidate();
								if (panel) return panel.handleInput(data);
								if (decodeKey(data) === "\x1b") close();
							},
							invalidate() {
								panel?.invalidate();
							},
						};
					},
					{
						overlay: true,
						overlayOptions: { width: "100%", maxHeight: "100%" },
					},
				);
			} finally {
				dispose();
			}
		},
	});
}
