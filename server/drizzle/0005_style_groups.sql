CREATE TABLE IF NOT EXISTS "style_groups" (
	"id" serial PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"parent_sku" text NOT NULL,
	"lead_product_id" text NOT NULL,
	"colors" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"description" text,
	"bullets" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "products" ADD COLUMN IF NOT EXISTS "style_group_id" integer;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "products_style_group_idx" ON "products" ("style_group_id");
