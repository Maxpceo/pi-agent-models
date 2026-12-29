import type { RestrictionNotice } from "../application/index.js";
import en from "./en.js";
export declare function restrictionLabel(t: typeof en, notice: RestrictionNotice, showModel?: boolean): string;
declare const graphemes: Intl.Segmenter;
declare const editorText: {
    cells: (segment: string) => number;
    measure: (text: string) => number;
    wrap: (line: string, width: number, preserveSpaces?: boolean) => string[];
    wrapNotice: (text: string, width: number) => string[];
    ellipsize: (text: string, width?: number, suffix?: string) => string;
    pad: (text: string, n: number) => string;
    pair: (a: string, b: string, width: number) => string;
};
declare const listText: {
    cells: (segment: string) => number;
    measure: (text: string) => number;
    wrap: (line: string, width: number, preserveSpaces?: boolean) => string[];
    wrapNotice: (text: string, width: number) => string[];
    ellipsize: (text: string, width?: number, suffix?: string) => string;
    pad: (text: string, n: number) => string;
    pair: (a: string, b: string, width: number) => string;
};
declare function appendLines(target: string[], rows: string[]): void;
declare const home = "\u001B[H", end = "\u001B[F", pgUp = "\u001B[5~", pgDown = "\u001B[6~", esc = "\u001B", enter = "\r", left = "\u001B[D", right = "\u001B[C";
declare const direction: (key: string) => 0 | 1 | -1;
declare function search(query: string, key: string): string;
declare function matches(query: string): (name: string) => boolean;
declare function move(key: string, at: number, length: number): number;
declare const palette: {
    bg: string;
    edge: string;
    ink: string;
    sub: string;
    accent: string;
    focus: string;
    group: string;
    warn: string;
    violet: string;
    field: string;
    black: string;
};
type Tone = keyof typeof palette;
type Part = {
    text: string;
    tone: Tone;
    bold: boolean;
};
type ListLine = {
    parts: Part[];
    background: Tone;
};
declare const part: (text: string, tone?: Tone, bold?: boolean) => Part;
declare const line: (parts: Part[], background?: Tone) => ListLine;
export { appendLines, direction, editorText, end, enter, esc, graphemes, home, type ListLine, left, line, listText, matches, move, type Part, palette, part, pgDown, pgUp, right, search, type Tone, };
export declare function listKeys(keys: string): ListLine;
export declare function agentUnit(t: typeof en, n: number): string;
