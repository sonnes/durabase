package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/sonnes/durabase/cli/internal/scaffold"
	"github.com/sonnes/durabase/cli/internal/wrangler"
)

// initProject writes the starter files of a project, adds the bindings to
// wrangler.jsonc, and writes the first migration and the types.
func initProject(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("init", flag.ContinueOnError)
	root := fs.String("root", ".", "the folder of the Worker project")
	partList := fs.String("parts", scaffold.AllParts, "the parts of durabase that the project uses")
	from := fs.String("from", "auth@example.com", "the address that sends the sign-in email")
	err := fs.Parse(args)
	if err != nil {
		return err
	}
	parts, err := scaffold.ParseParts(*partList)
	if err != nil {
		return err
	}

	toml := filepath.Join(*root, "wrangler.toml")
	if fileExists(toml) {
		return errors.New("durabase init reads wrangler.jsonc, and this project has wrangler.toml. Convert it to wrangler.jsonc first")
	}

	results, err := scaffold.Write(*root, scaffold.Options{
		Parts: parts,
		From:  *from,
	})
	if err != nil {
		return err
	}
	for _, r := range results {
		if r.Written {
			okf("Wrote %s", r.Path)
			continue
		}
		fmt.Printf("• Kept %s\n", r.Path)
	}

	name := projectName(*root)
	err = mergeWrangler(*root, name, parts)
	if err != nil {
		return err
	}

	err = writeFirstMigration(ctx, filepath.Join(*root, "durabase"))
	if err != nil {
		return err
	}
	printNext(name, parts)
	return nil
}

// mergeWrangler adds the bindings of the parts to wrangler.jsonc, or to
// wrangler.json. If neither file exists, it writes wrangler.jsonc.
func mergeWrangler(root, name string, parts scaffold.Parts) (err error) {
	dir, err := os.OpenRoot(root)
	if err != nil {
		return err
	}
	defer func() { err = errors.Join(err, dir.Close()) }()

	path := "wrangler.jsonc"
	isJSON := !fileExists(filepath.Join(root, path)) && fileExists(filepath.Join(root, "wrangler.json"))
	if isJSON {
		path = "wrangler.json"
	}

	src, err := dir.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		src = newWrangler(name)
		err = nil
	}
	if err != nil {
		return err
	}

	out, added, err := wrangler.Merge(src, bindings(name, parts))
	if err != nil {
		return err
	}
	main := wrangler.Main(out)
	isOtherMain := main != "" && main != "src/index.ts"
	if isOtherMain {
		fmt.Printf("• %s runs %s. Export the classes and call serve() in it, as src/index.ts does\n", path, main)
	}
	if len(added) == 0 {
		fmt.Printf("• Kept %s: it has each binding\n", path)
		return nil
	}
	err = dir.WriteFile(path, out, 0o600)
	if err != nil {
		return err
	}
	okf("Wrote %s (%s)", path, strings.Join(added, ", "))
	return nil
}

func newWrangler(name string) []byte {
	// The installed workerd refuses a date after its own release. A date 30
	// days ago works with a wrangler of the last month.
	date := time.Now().UTC().AddDate(0, 0, -30).Format("2006-01-02")
	text := fmt.Sprintf("{\n\t\"name\": %q,\n\t\"main\": \"src/index.ts\",\n\t\"compatibility_date\": %q,\n}\n", name, date)
	return []byte(text)
}

// bindings returns the bindings that the parts need.
func bindings(name string, parts scaffold.Parts) wrangler.Config {
	c := wrangler.Config{
		DurableObjects: []wrangler.DurableObject{
			{Name: "DB", Class: "Database"},
		},
		RateLimits: []wrangler.RateLimit{
			{Name: "DURABASE_LIMIT", NamespaceID: "1001", Limit: 100, Period: 60},
		},
		Flags: []string{"nodejs_compat"},
	}
	if parts.Auth {
		c.DurableObjects = append(c.DurableObjects, wrangler.DurableObject{Name: "AUTH", Class: "Auth"})
	}
	if parts.Mail {
		c.DurableObjects = append(c.DurableObjects, wrangler.DurableObject{Name: "MAILBOX", Class: "Mailbox"})
		c.Buckets = append(c.Buckets, wrangler.Bucket{Binding: "MAILBOX_FILES", Name: name + "-mailbox-files"})
		c.SendEmail = []string{"EMAIL"}
	}
	if parts.Files {
		c.DurableObjects = append(c.DurableObjects, wrangler.DurableObject{Name: "FILES", Class: "Files"})
		c.Buckets = append(c.Buckets, wrangler.Bucket{Binding: "FILES_BUCKET", Name: name + "-files"})
	}
	return c
}

// writeFirstMigration writes 0001_init.sql if the project has no migration,
// and then writes the types.
func writeFirstMigration(ctx context.Context, dir string) error {
	entries, err := os.ReadDir(filepath.Join(dir, "migrations"))
	if err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	if len(entries) == 0 {
		err = dbDiff(ctx, []string{"-f", "init", "-dir", dir})
		if err != nil {
			return err
		}
	}
	return genTypes(ctx, []string{"-dir", dir})
}

var notNameChar = regexp.MustCompile(`[^a-z0-9-]+`)

// projectName returns the name of the root folder, in the form of an R2
// bucket name.
func projectName(root string) string {
	abs, err := filepath.Abs(root)
	if err != nil {
		abs = root
	}
	name := notNameChar.ReplaceAllString(strings.ToLower(filepath.Base(abs)), "-")
	name = strings.Trim(name, "-")
	if name == "" {
		return "durabase"
	}
	return name
}

func printNext(name string, parts scaffold.Parts) {
	fmt.Println()
	fmt.Println("Next:")
	if parts.Mail {
		fmt.Printf("  npx wrangler r2 bucket create %s-mailbox-files\n", name)
	}
	if parts.Files {
		fmt.Printf("  npx wrangler r2 bucket create %s-files\n", name)
	}
	if parts.Auth {
		fmt.Println("  npx wrangler secret put DURABASE_AUTH_SECRET")
		fmt.Println("  npx wrangler secret put DURABASE_ADMINS")
	}
	fmt.Println("  npx wrangler types")
	fmt.Println("  npx wrangler dev")
}
