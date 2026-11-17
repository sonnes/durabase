CREATE TABLE "audit" (
  "id" integer primary key,
  "at" integer not null,
  "actor" text,
  "action" text not null,
  "uri" text not null,
  "detail" text
);

CREATE TABLE "namespaces" (
  "uri" text primary key,
  "scheme" text not null check ("scheme" in ('drb', 'mail', 'auth')),
  "state" text not null check ("state" in ('creating', 'ready', 'failed', 'deleting')),
  "error" text,
  "created_by" text,
  "created_at" integer not null,
  "updated_at" integer not null
);

CREATE INDEX "audit_uri" on "audit" ("uri", "id");

CREATE INDEX "namespaces_scheme" on "namespaces" ("scheme", "uri");
