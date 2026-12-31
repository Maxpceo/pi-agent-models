import type { CatalogEntry } from "../domain/index.js";
export declare function readCatalog(dir: string): Promise<{
    entries: CatalogEntry[];
    malformed: string[];
}>;
