ALTER TABLE "emails" ADD COLUMN "provider_id" text;--> statement-breakpoint
CREATE UNIQUE INDEX "emails_direction_provider_uq" ON "emails" USING btree ("direction","provider_id");