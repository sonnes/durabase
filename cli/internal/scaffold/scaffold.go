package scaffold

import (
	"bytes"
	"crypto/rand"
	"embed"
	"encoding/base64"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"text/template"
)

//go:embed all:templates
var templates embed.FS

// Parts are the parts of durabase that a project uses. Each project has a
// database. Auth needs Mail, because a Mailbox sends the sign-in email.
type Parts struct {
	Auth  bool
	Mail  bool
	Files bool
}

// AllParts is the value of the -parts flag that selects each part.
const AllParts = "db,auth,mail,files"

// ParseParts reads a list such as "db,auth,files".
func ParseParts(list string) (Parts, error) {
	var p Parts
	hasDB := false
	for _, part := range strings.Split(list, ",") {
		switch strings.TrimSpace(part) {
		case "db":
			hasDB = true
		case "auth":
			p.Auth = true
			p.Mail = true
		case "mail":
			p.Mail = true
		case "files":
			p.Files = true
		default:
			return Parts{}, fmt.Errorf("unknown part %s: use %s", strings.TrimSpace(part), AllParts)
		}
	}
	if !hasDB {
		return Parts{}, errors.New("the parts need db")
	}
	return p, nil
}

// Options are the values of the templates.
type Options struct {
	Parts Parts
	// From is the address of the Mailbox that sends the email.
	From string
}

// Result tells what Write did with one file.
type Result struct {
	// Path is relative to the root, with slashes.
	Path string
	// Written is false if the file existed. Write keeps such a file.
	Written bool
}

// data is the input of each template.
type data struct {
	Parts
	From    string
	Imports string
	Create  string
	Secret  string
}

// Write writes each template into root. It keeps each file that exists.
func Write(root string, opts Options) ([]Result, error) {
	d, err := newData(opts)
	if err != nil {
		return nil, err
	}

	var results []Result
	err = fs.WalkDir(templates, "templates", func(path string, entry fs.DirEntry, err error) error {
		if err != nil || entry.IsDir() {
			return err
		}
		rel := strings.TrimSuffix(strings.TrimPrefix(path, "templates/"), ".tmpl")
		if !wanted(rel, opts.Parts) {
			return nil
		}
		written, err := writeOne(root, rel, path, d)
		if err != nil {
			return err
		}
		results = append(results, Result{
			Path:    rel,
			Written: written,
		})
		return nil
	})
	return results, err
}

// wanted reports whether the parts need the file at rel.
func wanted(rel string, parts Parts) bool {
	if rel == ".dev.vars" {
		return parts.Auth
	}
	return true
}

func writeOne(root, rel, path string, d data) (bool, error) {
	full := filepath.Join(root, filepath.FromSlash(rel))
	_, err := os.Stat(full)
	if err == nil {
		return false, nil
	}

	text, err := templates.ReadFile(path)
	if err != nil {
		return false, err
	}
	tmpl, err := template.New(rel).Parse(string(text))
	if err != nil {
		return false, err
	}
	var out bytes.Buffer
	err = tmpl.Execute(&out, d)
	if err != nil {
		return false, err
	}

	err = os.MkdirAll(filepath.Dir(full), 0o750)
	if err != nil {
		return false, err
	}
	return true, os.WriteFile(full, out.Bytes(), 0o600)
}

func newData(opts Options) (data, error) {
	secret := make([]byte, 32)
	_, err := rand.Read(secret)
	if err != nil {
		return data{}, err
	}

	imports := []string{"database", "serve"}
	create := []string{`"db://main"`}
	if opts.Parts.Auth {
		imports = append(imports, "auth", "studio")
		create = append(create, `"auth://main"`)
	}
	if opts.Parts.Mail {
		imports = append(imports, "mailbox")
		create = append(create, "`mail://${SENDER}`")
	}
	if opts.Parts.Files {
		imports = append(imports, "files")
	}
	slices.Sort(imports)

	return data{
		Parts:   opts.Parts,
		From:    opts.From,
		Imports: strings.Join(imports, ", "),
		Create:  strings.Join(create, ", "),
		Secret:  base64.RawURLEncoding.EncodeToString(secret),
	}, nil
}
