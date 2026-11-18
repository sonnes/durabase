CREATE TABLE "oauth_codes" (
  "code_hash" text primary key,
  "user_id" text not null references "users" ("id") on delete cascade,
  "client_id" text not null,
  "client_name" text not null,
  "redirect_uri" text not null,
  "code_challenge" text not null,
  "kind" text not null check ("kind" in ('access', 'id')),
  "resource" text,
  "scope" text not null default '',
  "nonce" text,
  "expires_at" integer not null
);

CREATE TABLE "oauth_grants" (
  "user_id" text not null references "users" ("id") on delete cascade,
  "client_id" text not null,
  "created_at" integer not null,
  primary key ("user_id", "client_id")
);

ALTER TABLE "sessions" ADD COLUMN "client_id" text;

ALTER TABLE "sessions" ADD COLUMN "client_name" text;
