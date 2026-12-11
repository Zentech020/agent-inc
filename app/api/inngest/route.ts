import { serve } from "inngest/next";
import { inngest } from "@/inngest/client";
import { functions } from "@/inngest/functions";

export const runtime = "nodejs";
/** Each Inngest step is one request: one model call plus its tool batch. */
export const maxDuration = 300;

export const { GET, POST, PUT } = serve({ client: inngest, functions });
