import type {
	DiscoveryInput,
	Input,
	LaunchResponse,
	Operations,
	PreviewInput,
	PreviewResponse,
} from "../application/index.js";
export function bindApi(operations: Operations) {
	type Request = Input | DiscoveryInput;
	function preview<V extends 1 | 2>(
		input: (PreviewInput | (DiscoveryInput & Pick<PreviewInput, "draft">)) & {
			protocolVersion: V;
		},
	): Promise<
		PreviewResponse<V> | Extract<LaunchResponse<V>, { kind: "denied" }>
	>;
	function preview(input: Request & Pick<PreviewInput, "draft">) {
		return operations.preview(input);
	}
	function resolveLaunch<V extends 1 | 2>(
		input: Request & { protocolVersion: V },
	): Promise<LaunchResponse<V>>;
	function resolveLaunch(input: Request) {
		return operations.resolveLaunch(input);
	}
	return { preview, resolveLaunch };
}
