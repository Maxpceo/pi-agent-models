import type { Input, Operations, PreviewInput } from "../application/index.js";
export function bindApi(operations: Operations) {
	return {
		preview: (input: PreviewInput) => operations.preview(input),
		resolveLaunch: (input: Input) => operations.resolveLaunch(input),
	};
}
