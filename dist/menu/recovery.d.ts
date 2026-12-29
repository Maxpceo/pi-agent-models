import { type List, type RecoveryPlan } from "../application/index.js";
import en from "./en.js";
type Issue = NonNullable<List["personalNotice"] | List["fileNotice"]> | Exclude<List["rulesStatus"], string | undefined>;
export declare function recoveryIssues(notices: Pick<List, "rulesStatus" | "personalNotice" | "fileNotice">): Issue[];
export declare function recoveryText(t: typeof en, issue: Issue, linked: boolean, shared?: List["fileNotice"]): string[];
export declare function backupReview(t: typeof en, { document: doc, time }: RecoveryPlan): {
    summary: string[];
    sections: {
        label: string;
        value: string;
    }[];
};
export {};
