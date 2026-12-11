import { endRun, getScorecardTool, logNote } from "./core";
import { emailList, emailRead, emailSend } from "./email";
import { memoryAppend, memoryRead, memoryWrite } from "./memory";
import { draftPost, setReminder } from "./misc";
import { refundTool, requestSpendTool } from "./money";
import { productArchive, productCreate, productUpdate } from "./products";
import { ToolRegistry } from "./registry";
import { shopUpdatePage } from "./shop";
import type { ToolDef } from "./types";
import { fetchUrl, webSearch } from "./web";

export const defaultTools: ToolDef[] = [
  memoryRead, memoryWrite, memoryAppend,
  getScorecardTool,
  webSearch, fetchUrl,
  shopUpdatePage,
  productCreate, productUpdate, productArchive,
  emailList, emailRead, emailSend,
  requestSpendTool, refundTool,
  setReminder, draftPost,
  logNote, endRun,
] as ToolDef[];

export function createDefaultRegistry(): ToolRegistry {
  return new ToolRegistry(defaultTools);
}
