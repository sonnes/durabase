-- The schema of the Auth DO. The SDK owns it: `durabase db diff` writes the
-- migrations, and `durabase gen` writes auth.gen.ts. Edit this file, not the
-- migrations.

-- One row for each person who signed in. The row comes on the first verify,
-- so an email that nobody confirmed has no row.
create table users (
  -- A random UUID. The access token carries it as sub.
  id text primary key,
  -- In lower case.
  email text not null unique,
  -- A JSON list of group names. Only the service role writes it.
  groups text not null default '[]',
  created_at integer not null,
  last_sign_in_at integer
);

-- One row for each sign-in email that is open. The email holds a link and a
-- 6-digit code. The DO keeps only their hashes.
create table codes (
  -- SHA-256 of the link token.
  link_hash text primary key,
  -- HMAC of the email and the code.
  code_hash text not null,
  email text not null,
  expires_at integer not null,
  -- The wrong codes so far. After TRIES_PER_CODE, the code stops.
  tries integer not null default 0,
  created_at integer not null
);
create index codes_email on codes (email, created_at);

-- One row for each address that got a wrong code in the last 24 hours. After
-- WRONG_CODES_PER_DAY wrong codes (functions.ts), no code of the address
-- signs in until the 24 hours end.
create table wrong_codes (
  email text primary key,
  -- The time of the first wrong code of the 24 hours.
  since integer not null,
  count integer not null
);

-- One row for each signed-in device. The refresh token holds the id and a
-- counter. Each refresh adds 1 to the counter.
create table sessions (
  id text primary key,
  user_id text not null references users (id) on delete cascade,
  counter integer not null default 0,
  refreshed_at integer not null,
  not_after integer not null,
  revoked_at integer,
  created_at integer not null,
  -- The client of an OAuth session: the URL of its client document, and its
  -- name, such as "Claude". A session of a browser has null.
  client_id text,
  client_name text
);
create index sessions_user on sessions (user_id);

-- One row for each OAuth authorization code that is open. The code works one
-- time, for OAUTH_CODE_MS (functions.ts).
create table oauth_codes (
  -- SHA-256 of the code.
  code_hash text primary key,
  user_id text not null references users (id) on delete cascade,
  client_id text not null,
  client_name text not null,
  redirect_uri text not null,
  -- The S256 PKCE challenge.
  code_challenge text not null,
  -- "access" gives a session of the MCP endpoint. "id" (the scope openid)
  -- gives only an ID token.
  kind text not null check (kind in ('access', 'id')),
  -- The URL of the MCP endpoint, such as https://shop.example/mcp. An "id"
  -- code has null.
  resource text,
  -- The scopes, divided by spaces, such as "openid email".
  scope text not null default '',
  -- The nonce of an OIDC request. The ID token carries it.
  nonce text,
  expires_at integer not null
);

-- One row for each OIDC client that a user allowed. A second sign-in to the
-- same client shows no consent page.
create table oauth_grants (
  user_id text not null references users (id) on delete cascade,
  client_id text not null,
  created_at integer not null,
  primary key (user_id, client_id)
);
