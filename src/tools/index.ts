import { endRun, getScorecardTool, logNote } from "./core";
import { memoryAppend, memoryRead, memoryWrite } from "./memory";
import { ToolRegistry } from "./registry";
import type { ToolDef } from "./types";

export const defaultTools: ToolDef[] = [
  memoryRead, memoryWrite, memoryAppend, getScorecardTool, logNote, endRun,
] as ToolDef[];

export function createDefaultRegistry(): ToolRegistry {
  return new ToolRegistry(defaultTools);
}
