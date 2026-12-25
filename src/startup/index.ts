import { wire } from "./wire.js";

export type {
	DiscoveryInput,
	Input,
	LaunchResponse as Launch,
	PreviewInput,
	PreviewResponse as Preview,
} from "../application/index.js";
export const { preview, resolveLaunch } = wire().api;
