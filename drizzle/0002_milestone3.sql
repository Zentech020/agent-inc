CREATE TABLE "agent_locks" (
	"agent_id" text PRIMARY KEY NOT NULL,
	"owner" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "prefix" jsonb;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "end_requested" boolean DEFAULT false NOT NULL;