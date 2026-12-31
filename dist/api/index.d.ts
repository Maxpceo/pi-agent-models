import type { DiscoveryInput, Input, LaunchResponse, Operations, PreviewInput, PreviewResponse } from "../application/index.js";
export declare function bindApi(operations: Operations): {
    preview: <V extends 1 | 2>(input: (PreviewInput | (DiscoveryInput & Pick<PreviewInput, "draft">)) & {
        protocolVersion: V;
    }) => Promise<PreviewResponse<V> | Extract<LaunchResponse<V>, {
        kind: "denied";
    }>>;
    resolveLaunch: <V extends 1 | 2>(input: (Input | DiscoveryInput) & {
        protocolVersion: V;
    }) => Promise<LaunchResponse<V>>;
};
