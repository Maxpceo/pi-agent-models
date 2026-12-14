import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type {
	Description,
	DiscoveryInput,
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
		};
		function warning({ reason, fix }: Description, card: boolean) {
			if (!reason) return [];
			if (card && reason === errors.incompatible[0] && fix)
				return [
					t.incompatible,
					`${t.supported}: ${fix.slice(errors.incompatible[1].length)}`,
				];
			const message = warnings[reason] ?? [t.unverified, t.verifyChild];
			return card ? message : message.slice(0, 1);
		}
		const { response, group } =
			input && typeof input === "object" && "role" in input
				? await operations.selected(input)
				: { response: await operations.list(input), group: null };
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
			let rows = filter(response.kind === "list" ? response.groups : [], query);
			function render(width: number) {
				const limit = height?.() ?? Infinity;
				if (limit <= 0) return [];
				const lines = (...labels: string[]) =>
					labels.flatMap((label) => wrap(label, width));
				function shortPanel(
					labels: string[],
					fields: Description,
					hint: string,
				) {
					const notice = lines(...warning(fields, details)).slice(0, limit - 1);
					const footer =
						wrap(hint, width).length === 1 ? hint : ellipsize(t.dismiss, width);
					return [
						...labels.slice(0, limit - 1 - notice.length),
						...notice,
						footer,
					];
				}
				if (response.kind === "denied") {
					const messages: Record<string, string> = {
						"Catalog read failed": t.catalogError,
						"Ambiguous launch name": `${t.conflict}: ${response.role}`,
						"Unknown launch name": t.unknownRole,
					};
					const message = warnings[response.reason] ?? [
						messages[response.reason] ?? t.invalid,
					];
					return lines(...message, t.dismiss).slice(0, limit);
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
						.map((label) => ellipsize(label, width));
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
				const footer = lines(t.navigate);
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
					if (selected.current.reason) {
						if (body.length + 1 <= room)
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
				render,
				handleInput(key: string) {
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
		return { response, component };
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
					() => tui.terminal?.rows ?? Infinity,
				),
			);
		},
	});
}
