import type {
	DiscoveryInput,
	Input,
	Operations,
	PreviewInput,
} from "../application/index.js";
export function bindApi(operations: Operations) {
	return {
		preview: (
			input: PreviewInput | (DiscoveryInput & Pick<PreviewInput, "draft">),
		) => operations.preview(input),
		resolveLaunch: (input: Input | DiscoveryInput) =>
			operations.resolveLaunch(input),
	};
}
