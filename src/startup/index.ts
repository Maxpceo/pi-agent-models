import { wire } from "./wire.js";

export type {
	DiscoveryInput,
	Input,
	Launch,
	Preview,
	PreviewInput,
} from "../application/index.js";
export const { preview, resolveLaunch } = wire().api;
