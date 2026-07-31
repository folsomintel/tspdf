/** Corpus discovery. Read-only over canopy's existing fixtures — nothing here writes to ../data. */
import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";

export const ROOT = new URL("../..", import.meta.url).pathname.replace(/\/$/, "");
export const DATA = join(ROOT, "data");

export function corpus(dir = DATA): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(d);
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(d, e);
      let st;
      try {
        st = statSync(p);
      } catch {
        continue;
      }
      if (st.isDirectory()) walk(p);
      else if (e.toLowerCase().endsWith(".pdf")) out.push(p);
    }
  };
  walk(dir);
  return out.sort();
}
