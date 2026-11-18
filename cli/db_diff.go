package main

import (
	"context"
	"database/sql"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"

	"github.com/sonnes/durabase/cli/internal/diff"
	"github.com/sonnes/durabase/cli/internal/migrations"
	"github.com/sonnes/durabase/cli/internal/schema"
)

// dbDiff writes the migration that changes the migrations into the schema
// files.
func dbDiff(ctx context.Context, args []string) (err error) {
	fs := flag.NewFlagSet("db diff", flag.ContinueOnError)
	name := fs.String("f", "", "the name of the new migration, such as order_notes")
	dir := fs.String("dir", "durabase", "the project folder")
	err = fs.Parse(args)
	if err != nil {
		return err
	}
	if !migrations.ValidName(*name) {
		return errors.New("give the migration a name with -f, in lower case: a-z, 0-9 and _")
	}

	files, current, err := replay(ctx, *dir)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, current.Close()) }()

	desired, err := schema.Open(ctx)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, desired.Close()) }()

	schemaDir := filepath.Join(*dir, "schema")
	paths, snap, err := loadDesired(ctx, desired, schemaDir)
	if err != nil {
		return err
	}
	okf("Read %s/ (%s, %s)", schemaDir, plural(len(paths), "file"), plural(len(snap.Tables), "table"))
	okf("Replayed %s in memory", plural(len(files), "migration"))

	res, err := diff.Plan(ctx, current, desired)
	if err != nil {
		return err
	}

	if res.Empty() {
		okf("No changes. The schema files and the migrations agree.")
		return nil
	}
	err = writeMigration(*dir, *name, files, res)
	if err != nil {
		return err
	}

	// A project that keeps its types at the default path gets new types
	// with each migration. A project with -out runs durabase gen itself.
	hasDefaultTypes := fileExists(filepath.Join(*dir, "durabase.gen.ts"))
	if !hasDefaultTypes {
		return nil
	}
	return genTypes(ctx, []string{"-dir", *dir})
}

// loadDesired runs the schema files of dir on db and returns their paths and
// the snapshot. It refuses a reserved table name.
func loadDesired(ctx context.Context, db *sql.DB, dir string) ([]string, *schema.Snapshot, error) {
	paths, err := migrations.LoadSchema(ctx, db, dir)
	if err != nil {
		return nil, nil, err
	}
	snap, err := schema.Read(ctx, db)
	if err != nil {
		return nil, nil, err
	}
	err = schema.CheckNames(snap)
	if err != nil {
		return nil, nil, err
	}
	return paths, snap, nil
}

func writeMigration(dir, name string, files []migrations.File, res diff.Result) error {
	for _, s := range res.Statements {
		fmt.Println("+", oneLine(s))
	}
	header := make([]string, 0, len(res.Warnings))
	for _, w := range res.Warnings {
		fmt.Fprintln(os.Stderr, "! "+w)
		header = append(header, "Warning: "+w)
	}

	path, err := migrations.Write(
		filepath.Join(dir, "migrations"),
		migrations.Next(files),
		name,
		header,
		res.Statements,
	)
	if err != nil {
		return err
	}
	okf("Wrote %s", path)
	return nil
}
