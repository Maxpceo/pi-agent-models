import type { Facts } from "../src/application/index.js";
// Only the two synthetic profiles created by the launch test have known facts.
export function fixtureFacts(
	projectDir: string,
	scoped: boolean,
	expectedProject: string,
): Facts {
	return async ({ model, thinking }, context) => {
		if (
			context.cwd !== projectDir ||
			context.project !== expectedProject ||
			context.user !== "demo" ||
			context.session !== "sample" ||
			context.role !== "architect"
		)
			return null;
		const id =
			model.action === "send"
				? model.value
				: scoped
					? "demo/beta"
					: "demo/alpha";
		const level =
			thinking.action === "send"
				? thinking.value
				: scoped && model.action === "omit"
					? "high"
					: "low";
		if (
			!["demo/alpha", "demo/beta"].includes(id) ||
			!["low", "high", "off"].includes(level)
		)
			return null;
		return { model: id, thinking: level };
	};
}
