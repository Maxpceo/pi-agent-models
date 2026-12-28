import manifest from "../../package.json" with { type: "json" };
import { registerMenu, wire } from "./wire.js";

export const version = manifest.version;
export function activate(
	pi: Parameters<typeof registerMenu>[0],
	catalog?: { projectRoot: string; catalogDir: string },
) {
	registerMenu(pi, (cwd, signal, live) => {
		const input = {
			protocolVersion: 2,
			discovery: true,
			cwd,
			user: "local",
			session: "current",
			assignments: {},
		} as const;
		return wire(undefined, undefined, live).menu(
			catalog ? { ...input, ...catalog } : input,
			undefined,
			signal,
		);
	});
}
