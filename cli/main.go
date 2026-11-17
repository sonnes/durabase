package main

import (
	"context"
	"errors"
	"fmt"
	"os"
	"os/signal"
	"strings"
)

// version is the version of the npm packages. scripts/build-npm.mjs sets it
// with -ldflags "-X main.version=...".
var version = "0.0.2"

const usage = `durabase writes migrations and types for a durabase project.

Usage:
  durabase init [-root .] [-parts db,auth,mail,files] [-from <address>]
  durabase db diff -f <name> [-dir durabase]
  durabase gen [-dir durabase] [-out durabase/durabase.gen.ts] [-functions <dir>]
  durabase version

The project folder (-dir) holds schema/*.sql and policies.yaml, the desired
state that you edit, and migrations/*.sql, which durabase writes. durabase gen
writes the types, the migrations and the policies into one TypeScript file.
If <dir>/durabase.gen.ts exists, durabase db diff also writes the types.

durabase init writes a new project: the schema, the functions, the policies,
src/index.ts and .dev.vars. It keeps each file that exists, and adds the
bindings to wrangler.jsonc.
`

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt)
	err := run(ctx, os.Args[1:])
	stop()
	if err != nil {
		fmt.Fprintln(os.Stderr, "✗", err)
		os.Exit(1)
	}
}

func run(ctx context.Context, args []string) error {
	isDiff := len(args) >= 2 && args[0] == "db" && args[1] == "diff"
	switch {
	case len(args) >= 1 && args[0] == "init":
		return initProject(ctx, args[1:])
	case isDiff:
		return dbDiff(ctx, args[2:])
	case len(args) >= 1 && args[0] == "gen":
		return genTypes(ctx, args[1:])
	case len(args) >= 1 && args[0] == "version":
		fmt.Println(version)
		return nil
	}

	fmt.Print(usage)
	isHelp := len(args) == 0 || args[0] == "help" || args[0] == "-h" || args[0] == "--help"
	if isHelp {
		return nil
	}
	return errors.New("unknown command: " + strings.Join(args, " "))
}
