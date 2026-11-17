-- The schema of the Management DO. The SDK owns it: `durabase db diff` writes
-- the migrations, and `durabase gen` writes management.gen.ts. Edit this
-- file, not the migrations.

-- One row for each namespace that create() made, such as drb://tenant-42.
-- Cloudflare cannot list the names of DOs, so the studio lists this table.
create table namespaces (
  uri text primary key,
  scheme text not null check (scheme in ('drb', 'mail', 'auth')),
  -- creating, then ready or failed. deleting, until the data is gone.
  state text not null check (state in ('creating', 'ready', 'failed', 'deleting')),
  -- The message of the last failure.
  error text,
  -- The email of the admin, or null for app code.
  created_by text,
  created_at integer not null,
  updated_at integer not null
);

create index namespaces_scheme on namespaces (scheme, uri);

-- One row for each change that an admin or app code made.
create table audit (
  id integer primary key,
  at integer not null,
  -- The email of the admin, or null for app code.
  actor text,
  -- create or delete.
  action text not null,
  uri text not null,
  -- JSON.
  detail text
);

create index audit_uri on audit (uri, id);
