import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Fields, Input, Operations } from "../application/index.js";
import en from "./en.js";
import ru from "./ru.js";
export function bindMenu(operations: Operations) {
	return async (input: Input, language: "ru" | "en") => {
		const t = language === "ru" ? ru : en;
		const group = input?.catalog?.[input.role];
		const response = await operations.preview(input);
		function field(label: string, f: Fields["model"]) {
			const owner = f.source.startsWith("group") ? group : t.role;
			const source =
				f.scope === null
					? t.unset
					: `${t[f.scope]} · ${owner}${f.source.endsWith("-pi") ? " · Pi" : ""}`;
			return [`${label}: ${f.value ?? t.unknown}`, `  ${source}`];
		}
		function component(redraw: () => void, close: () => void) {
			let details = false;
			return {
				render(width: number) {
					const lines =
						response.kind === "denied"
							? [t.invalid, t.back]
							: [
									details ? `${t.card}: ${response.role}` : t.title,
									...(details ? [] : [`› ${response.role}`]),
									...field(t.model, response.current.model),
									...field("Thinking", response.current.thinking),
									...(response.current.reason ? [t.unverified] : []),
									details ? t.back : t.close,
								];
					return lines.flatMap(
						(line) =>
							line
								.replace(/\p{Cc}/gu, "?")
								.match(new RegExp(`.{1,${Math.max(width, 1)}}`, "gu")) ?? [],
					);
				},
				handleInput(key: string) {
					if (key === "\x1b" && !details) return close();
					if (response.kind === "denied") return;
					if (key === "\r" || key === "\x1b") {
						details = key === "\r";
						redraw();
					}
				},
				invalidate() {},
			};
		}
		return { response, component };
	};
}

export function registerMenu(
	pi: Pick<ExtensionAPI, "registerCommand">,
	open: () => ReturnType<ReturnType<typeof bindMenu>>,
) {
	pi.registerCommand("agent-models", {
		async handler(_args, ctx) {
			const { component } = await open();
			await ctx.ui.custom<void>((tui, _theme, _keys, done) =>
				component(() => tui.requestRender(), done),
			);
		},
	});
}
