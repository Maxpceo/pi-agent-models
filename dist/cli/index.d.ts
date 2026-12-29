import { type Operations } from "../application/index.js";
export declare function bindCli(operations: Operations): (args: string[], stdin: AsyncIterable<string>, stdout: (line: string) => void, stderr: (line: string) => void) => Promise<0 | 1>;
