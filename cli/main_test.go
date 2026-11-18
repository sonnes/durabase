package main

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

const schemaSQL = `
create table orders (
  id text primary key,
  state text not null check (state in ('pending', 'paid')),
  notes text,
  seq integer not null default 0
);
create table order_items (
  id integer primary key,
  order_id text not null references orders (id),
  title text not null
);`

func TestDiffThenGen(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "schema"), 0o750))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "schema", "orders.sql"), []byte(schemaSQL), 0o600))

	require.NoError(t, run(ctx, []string{"db", "diff", "-f", "init", "-dir", dir}))
	assert.FileExists(t, filepath.Join(dir, "migrations", "0001_init.sql"))

	// A second diff finds no change and writes no file.
	require.NoError(t, run(ctx, []string{"db", "diff", "-f", "again", "-dir", dir}))
	assert.NoFileExists(t, filepath.Join(dir, "migrations", "0002_again.sql"))

	out := filepath.Join(dir, "worker", "durabase.gen.ts")
	require.NoError(t, run(ctx, []string{
		"gen",
		"-dir", dir,
		"-out", out,
		"-functions", filepath.Join(dir, "functions"),
	}))

	text, err := os.ReadFile(out)
	require.NoError(t, err)
	for _, want := range []string{
		`import type * as functions from "../functions";`,
		`state: "pending" | "paid";`,
		`notes: string | null;`,
		`seq?: number;`,
		`id?: number;`,
		`order_items: "many";`,
		`orders: "one";`,
		`name: "init",`,
	} {
		assert.Contains(t, string(text), want)
	}
}

func TestGenWritesPolicies(t *testing.T) {
	ctx := context.Background()
	dir := t.TempDir()
	require.NoError(t, os.MkdirAll(filepath.Join(dir, "schema"), 0o750))
	require.NoError(t, os.WriteFile(filepath.Join(dir, "schema", "orders.sql"), []byte(schemaSQL), 0o600))
	require.NoError(t, run(ctx, []string{"db", "diff", "-f", "init", "-dir", dir}))

	policy := "db://shop/orders:\n  select: { state: { eq: paid } }\nfiles://media/*:\n  select: true\n"
	require.NoError(t, os.WriteFile(filepath.Join(dir, "policies.yaml"), []byte(policy), 0o600))

	// The policies go out with durabase gen, not in a migration.
	require.NoError(t, run(ctx, []string{"db", "diff", "-f", "policies", "-dir", dir}))
	assert.NoFileExists(t, filepath.Join(dir, "migrations", "0002_policies.sql"))

	out := filepath.Join(dir, "worker", "durabase.gen.ts")
	require.NoError(t, run(ctx, []string{"gen", "-dir", dir, "-out", out}))
	text, err := os.ReadFile(out)
	require.NoError(t, err)
	assert.Contains(t, string(text), `{ uri: "db://shop/orders", action: "select", rule: "{\"state\":{\"eq\":\"paid\"}}" },`)
	assert.Contains(t, string(text), `{ uri: "files://media/*", action: "select", rule: "true" },`)

	// A typo fails in the CLI.
	bad := "db://shop/orders:\n  select: { stat: { eq: paid } }\n"
	require.NoError(t, os.WriteFile(filepath.Join(dir, "policies.yaml"), []byte(bad), 0o600))
	err = run(ctx, []string{"gen", "-dir", dir, "-out", out})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "policies.yaml:2: db://shop/orders select: orders has no column stat")
}

func TestDiffWritesTypes(t *testing.T) {
	tests := []struct {
		name      string
		genExists bool
		wantTypes bool
	}{
		{name: "the gen file exists", genExists: true, wantTypes: true},
		{name: "no gen file", genExists: false, wantTypes: false},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			ctx := context.Background()
			dir := t.TempDir()
			gen := filepath.Join(dir, "durabase.gen.ts")
			require.NoError(t, os.MkdirAll(filepath.Join(dir, "schema"), 0o750))
			require.NoError(t, os.WriteFile(filepath.Join(dir, "schema", "orders.sql"), []byte(schemaSQL), 0o600))
			if tt.genExists {
				require.NoError(t, os.WriteFile(gen, []byte("// old"), 0o600))
			}

			require.NoError(t, run(ctx, []string{"db", "diff", "-f", "init", "-dir", dir}))

			if !tt.wantTypes {
				assert.NoFileExists(t, gen)
				return
			}
			text, err := os.ReadFile(gen)
			require.NoError(t, err)
			assert.Contains(t, string(text), `name: "init",`)
		})
	}
}

func TestDiffRefusesReservedNames(t *testing.T) {
	tests := []struct {
		name    string
		script  string
		wantErr string
	}{
		{
			name:   "plain tables",
			script: schemaSQL,
		},
		{
			name:    "a table named rpc",
			script:  "create table rpc (id text primary key);",
			wantErr: `the table name "rpc" is reserved: the REST routes use /db/<name>/rpc and /db/<name>/batch`,
		},
		{
			name:    "a table named Batch",
			script:  "create table Batch (id text primary key);",
			wantErr: `the table name "Batch" is reserved: the REST routes use /db/<name>/rpc and /db/<name>/batch`,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			ctx := context.Background()
			dir := t.TempDir()
			migration := filepath.Join(dir, "migrations", "0001_init.sql")
			require.NoError(t, os.MkdirAll(filepath.Join(dir, "schema"), 0o750))
			require.NoError(t, os.WriteFile(filepath.Join(dir, "schema", "s.sql"), []byte(tt.script), 0o600))

			err := run(ctx, []string{"db", "diff", "-f", "init", "-dir", dir})

			if tt.wantErr == "" {
				require.NoError(t, err)
				assert.FileExists(t, migration)
				return
			}
			require.EqualError(t, err, tt.wantErr)
			assert.NoFileExists(t, migration)
		})
	}
}

func TestGenFindsFunctions(t *testing.T) {
	tests := []struct {
		name          string
		withFunctions bool
		want          string
	}{
		{name: "functions/index.ts exists", withFunctions: true, want: `import type * as functions from "./functions";`},
		{name: "no functions folder", withFunctions: false, want: ""},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			ctx := context.Background()
			dir := t.TempDir()
			require.NoError(t, os.MkdirAll(filepath.Join(dir, "schema"), 0o750))
			require.NoError(t, os.WriteFile(filepath.Join(dir, "schema", "orders.sql"), []byte(schemaSQL), 0o600))
			if tt.withFunctions {
				require.NoError(t, os.MkdirAll(filepath.Join(dir, "functions"), 0o750))
				require.NoError(t, os.WriteFile(filepath.Join(dir, "functions", "index.ts"), []byte(""), 0o600))
			}
			require.NoError(t, run(ctx, []string{"db", "diff", "-f", "init", "-dir", dir}))

			require.NoError(t, run(ctx, []string{"gen", "-dir", dir}))

			text, err := os.ReadFile(filepath.Join(dir, "durabase.gen.ts"))
			require.NoError(t, err)
			if tt.want == "" {
				assert.NotContains(t, string(text), "import type * as functions")
				return
			}
			assert.Contains(t, string(text), tt.want)
		})
	}
}

func TestInit(t *testing.T) {
	tests := []struct {
		name     string
		files    map[string]string
		twice    bool
		wantErr  string
		wantInWr []string
	}{
		{
			name: "a new project",
			wantInWr: []string{
				`"src/index.ts"`,
				`"class_name": "Database"`,
				`"new_sqlite_classes": ["Database", "Auth", "Mailbox", "Files"]`,
				`"bucket_name": "shop-files"`,
			},
		},
		{
			name: "a wrangler.jsonc with a comment",
			files: map[string]string{
				"wrangler.jsonc": "{\n  // keep me\n  \"name\": \"shop\",\n  \"main\": \"src/worker.ts\"\n}\n",
			},
			wantInWr: []string{
				"// keep me",
				`"src/worker.ts"`,
				`"class_name": "Files"`,
			},
		},
		{
			name:  "a second init",
			twice: true,
			wantInWr: []string{
				`"class_name": "Database"`,
			},
		},
		{
			name:    "a wrangler.toml",
			files:   map[string]string{"wrangler.toml": "name = \"shop\"\n"},
			wantErr: "wrangler.toml",
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			ctx := context.Background()
			root := filepath.Join(t.TempDir(), "shop")
			require.NoError(t, os.MkdirAll(root, 0o750))
			for path, text := range tt.files {
				require.NoError(t, os.WriteFile(filepath.Join(root, path), []byte(text), 0o600))
			}

			args := []string{"init", "-root", root}
			err := run(ctx, args)
			if tt.wantErr != "" {
				require.ErrorContains(t, err, tt.wantErr)
				return
			}
			require.NoError(t, err)
			if tt.twice {
				require.NoError(t, run(ctx, args))
			}

			assert.FileExists(t, filepath.Join(root, "durabase", "migrations", "0001_init.sql"))
			assert.NoFileExists(t, filepath.Join(root, "durabase", "migrations", "0002_init.sql"))
			gen, err := os.ReadFile(filepath.Join(root, "durabase", "durabase.gen.ts"))
			require.NoError(t, err)
			assert.Contains(t, string(gen), `import type * as functions from "./functions";`)
			assert.Contains(t, string(gen), `"db://*/notes"`)

			wr, err := os.ReadFile(filepath.Join(root, "wrangler.jsonc"))
			require.NoError(t, err)
			for _, want := range tt.wantInWr {
				assert.Contains(t, string(wr), want)
			}
		})
	}
}

func TestRun(t *testing.T) {
	tests := []struct {
		name    string
		args    []string
		wantErr string
	}{
		{name: "help", args: []string{"help"}},
		{name: "no args", args: nil},
		{name: "version", args: []string{"version"}},
		{name: "unknown", args: []string{"nope"}, wantErr: "unknown command: nope"},
		{name: "diff with no name", args: []string{"db", "diff"}, wantErr: "give the migration a name"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			err := run(context.Background(), tt.args)
			if tt.wantErr == "" {
				require.NoError(t, err)
				return
			}
			require.ErrorContains(t, err, tt.wantErr)
		})
	}
}
