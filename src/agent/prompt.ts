import { readFile } from "node:fs/promises";
import path from "node:path";
import { PROMPTS_DIR } from "./state";

/** Replace {{name}} placeholders. Unknown placeholders throw, so typos in prompt files are caught. */
export function renderTemplate(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{\{\s*(\w+)\s*\}\}/g, (_m, key: string) => {
    if (!(key in vars)) throw new Error(`Unknown placeholder {{${key}}} in prompt template`);
    return String(vars[key]);
  });
}

export async function loadPrompt(name: string): Promise<string> {
  return readFile(path.join(PROMPTS_DIR, name), "utf8");
}
