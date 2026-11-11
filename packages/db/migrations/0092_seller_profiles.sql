-- The workspace's own legal details printed on its quotes and invoices.
CREATE TABLE IF NOT EXISTS "seller_profiles" (
	"workspace_id" text PRIMARY KEY NOT NULL REFERENCES "workspaces"("id") ON DELETE cascade,
	"legal_name" text NOT NULL,
	"tax_id" text,
	"kpp" text,
	"ogrn" text,
	"address" text,
	"bank_name" text,
	"bik" text,
	"account" text,
	"correspondent_account" text,
	"signer" text,
	"vat_note" text,
	"updated_at" timestamp with time zone NOT NULL
);
