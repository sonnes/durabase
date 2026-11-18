CREATE TABLE "oauth_codes" (
  "code_hash" text primary key,
  "user_id" text not null references "users" ("id") on delete cascade,
  "client_id" text not null,
  "client_name" text not null,
  "redirect_uri" text not null,
  "code_challenge" text not null,
  "resource" text not null,
  "expires_at" integer not null
);

ALTER TABLE "sessions" ADD COLUMN "client_id" text;

ALTER TABLE "sessions" ADD COLUMN "client_name" text;
