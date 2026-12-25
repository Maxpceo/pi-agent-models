import { type Operations, parseMessage } from "../application/index.js";
export function bindCli(operations: Operations) {
	return async (
		args: string[],
		stdin: AsyncIterable<string>,
		stdout: (line: string) => void,
		stderr: (line: string) => void,
	) => {
		let data: unknown = null;
		if (
			args.length === 1 &&
			(args[0] === "preview" || args[0] === "resolve-launch")
		) {
			try {
				let raw = "";
				for await (const chunk of stdin) raw += chunk;
				data = parseMessage(raw);
			} catch {
				data = null;
			}
		}
		const result = await (args[0] === "preview"
			? operations.preview(data)
			: operations.resolveLaunch(data));
		stdout(`${JSON.stringify(result)}\n`);
		if (result.kind === "denied") {
			stderr(`${result.reason}. ${result.fix}\n`);
			return 1;
		}
		return 0;
	};
}
