export type { DiscoveryInput, Input, LaunchResponse as Launch, PreviewInput, PreviewResponse as Preview, } from "../application/index.js";
export declare const preview: <V extends 1 | 2>(input: (import("../application/index.js").PreviewInput | (import("../application/index.js").DiscoveryInput & Pick<import("../application/index.js").PreviewInput, "draft">)) & {
    protocolVersion: V;
}) => Promise<import("../application/index.js").PreviewResponse<V> | Extract<import("../application/index.js").LaunchResponse<V>, {
    kind: "denied";
}>>, resolveLaunch: <V extends 1 | 2>(input: (import("../application/index.js").Input | import("../application/index.js").DiscoveryInput) & {
    protocolVersion: V;
}) => Promise<import("../application/index.js").LaunchResponse<V>>;
