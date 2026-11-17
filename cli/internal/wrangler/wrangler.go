package wrangler

import (
	"encoding/json"
	"fmt"
	"slices"
	"strconv"

	"github.com/tailscale/hujson"
)

// DurableObject is one Durable Object binding with SQLite storage.
type DurableObject struct {
	Name  string
	Class string
}

// Bucket is one R2 bucket binding.
type Bucket struct {
	Binding string
	Name    string
}

// RateLimit is one Rate Limiting binding.
type RateLimit struct {
	Name        string
	NamespaceID string
	Limit       int
	Period      int
}

// Config is the set of bindings that [Merge] adds.
type Config struct {
	DurableObjects []DurableObject
	Buckets        []Bucket
	SendEmail      []string
	RateLimits     []RateLimit
	Flags          []string
}

// current is the part of wrangler.jsonc that Merge reads.
type current struct {
	Main               string   `json:"main"`
	CompatibilityFlags []string `json:"compatibility_flags"`
	DurableObjects     *struct {
		Bindings []struct {
			Name string `json:"name"`
		} `json:"bindings"`
	} `json:"durable_objects"`
	Migrations []struct {
		Tag              string   `json:"tag"`
		NewClasses       []string `json:"new_classes"`
		NewSqliteClasses []string `json:"new_sqlite_classes"`
	} `json:"migrations"`
	R2Buckets []struct {
		Binding string `json:"binding"`
	} `json:"r2_buckets"`
	SendEmail []struct {
		Name string `json:"name"`
	} `json:"send_email"`
	Ratelimits []struct {
		Name string `json:"name"`
	} `json:"ratelimits"`
}

// The JSON shapes that Merge writes, with the keys in the order of the
// Cloudflare docs.
type doBinding struct {
	Name      string `json:"name"`
	ClassName string `json:"class_name"`
}

type doMigration struct {
	Tag              string   `json:"tag"`
	NewSqliteClasses []string `json:"new_sqlite_classes"`
}

type r2Bucket struct {
	Binding    string `json:"binding"`
	BucketName string `json:"bucket_name"`
}

type rateLimit struct {
	Name        string      `json:"name"`
	NamespaceID string      `json:"namespace_id"`
	Simple      simpleLimit `json:"simple"`
}

type simpleLimit struct {
	Limit  int `json:"limit"`
	Period int `json:"period"`
}

type op struct {
	Op    string `json:"op"`
	Path  string `json:"path"`
	Value any    `json:"value"`
}

// Merge adds each binding of want that src does not have, and returns the
// new file and a line for each addition. A binding with a name that src has
// stays as it is. A new Durable Object class gets a new migration.
func Merge(src []byte, want Config) ([]byte, []string, error) {
	value, err := hujson.Parse(src)
	if err != nil {
		return nil, nil, fmt.Errorf("read wrangler.jsonc: %w", err)
	}
	cur, err := read(src)
	if err != nil {
		return nil, nil, err
	}

	var ops []op
	var added []string
	add := func(path string, v any, line string) {
		ops = append(ops, op{
			Op:    "add",
			Path:  path,
			Value: v,
		})
		added = append(added, line)
	}

	ops = append(ops, objectOps(cur)...)
	addFlags(cur, want, add)
	addDurableObjects(cur, want, add)
	addBuckets(cur, want, add)
	addSendEmail(cur, want, add)
	addRateLimits(cur, want, add)

	if len(added) == 0 {
		return src, nil, nil
	}
	patch, err := json.Marshal(ops)
	if err != nil {
		return nil, nil, err
	}
	err = value.Patch(patch)
	if err != nil {
		return nil, nil, fmt.Errorf("patch wrangler.jsonc: %w", err)
	}
	value.Format()
	return value.Pack(), added, nil
}

// Main returns the value of "main" in src, or "" if src has none.
func Main(src []byte) string {
	cur, err := read(src)
	if err != nil {
		return ""
	}
	return cur.Main
}

func read(src []byte) (current, error) {
	std, err := hujson.Standardize(slices.Clone(src))
	if err != nil {
		return current{}, fmt.Errorf("read wrangler.jsonc: %w", err)
	}
	var cur current
	err = json.Unmarshal(std, &cur)
	if err != nil {
		return current{}, fmt.Errorf("read wrangler.jsonc: %w", err)
	}
	return cur, nil
}

// objectOps adds each missing list, so that the later ops can append to it.
func objectOps(cur current) []op {
	var ops []op
	missing := func(isNil bool, path string, v any) {
		if !isNil {
			return
		}
		ops = append(ops, op{
			Op:    "add",
			Path:  path,
			Value: v,
		})
	}
	missing(cur.CompatibilityFlags == nil, "/compatibility_flags", []any{})
	missing(cur.DurableObjects == nil, "/durable_objects", map[string]any{"bindings": []any{}})
	missing(cur.DurableObjects != nil && cur.DurableObjects.Bindings == nil, "/durable_objects/bindings", []any{})
	missing(cur.Migrations == nil, "/migrations", []any{})
	missing(cur.R2Buckets == nil, "/r2_buckets", []any{})
	missing(cur.SendEmail == nil, "/send_email", []any{})
	missing(cur.Ratelimits == nil, "/ratelimits", []any{})
	return ops
}

type adder func(path string, v any, line string)

func addFlags(cur current, want Config, add adder) {
	for _, flag := range want.Flags {
		if slices.Contains(cur.CompatibilityFlags, flag) {
			continue
		}
		add("/compatibility_flags/-", flag, "compatibility flag "+flag)
	}
}

func addDurableObjects(cur current, want Config, add adder) {
	var classes []string
	for _, m := range cur.Migrations {
		classes = append(classes, m.NewClasses...)
		classes = append(classes, m.NewSqliteClasses...)
	}
	var names []string
	if cur.DurableObjects != nil {
		for _, b := range cur.DurableObjects.Bindings {
			names = append(names, b.Name)
		}
	}

	var newClasses []string
	for _, do := range want.DurableObjects {
		if !slices.Contains(names, do.Name) {
			binding := doBinding{
				Name:      do.Name,
				ClassName: do.Class,
			}
			add("/durable_objects/bindings/-", binding, "Durable Object "+do.Name)
		}
		if !slices.Contains(classes, do.Class) {
			newClasses = append(newClasses, do.Class)
		}
	}
	if len(newClasses) == 0 {
		return
	}

	tag := nextTag(cur)
	migration := doMigration{
		Tag:              tag,
		NewSqliteClasses: newClasses,
	}
	add("/migrations/-", migration, "migration "+tag)
}

// nextTag returns v<n> for the first n after the count of migrations that no
// migration uses.
func nextTag(cur current) string {
	tags := make([]string, 0, len(cur.Migrations))
	for _, m := range cur.Migrations {
		tags = append(tags, m.Tag)
	}
	for n := len(tags) + 1; ; n++ {
		tag := "v" + strconv.Itoa(n)
		if !slices.Contains(tags, tag) {
			return tag
		}
	}
}

func addBuckets(cur current, want Config, add adder) {
	for _, b := range want.Buckets {
		hasBucket := slices.ContainsFunc(cur.R2Buckets, func(c struct {
			Binding string `json:"binding"`
		},
		) bool {
			return c.Binding == b.Binding
		})
		if hasBucket {
			continue
		}
		bucket := r2Bucket{
			Binding:    b.Binding,
			BucketName: b.Name,
		}
		add("/r2_buckets/-", bucket, "R2 bucket "+b.Binding)
	}
}

func addSendEmail(cur current, want Config, add adder) {
	for _, name := range want.SendEmail {
		hasEmail := slices.ContainsFunc(cur.SendEmail, func(c struct {
			Name string `json:"name"`
		},
		) bool {
			return c.Name == name
		})
		if hasEmail {
			continue
		}
		add("/send_email/-", map[string]any{"name": name}, "send_email "+name)
	}
}

func addRateLimits(cur current, want Config, add adder) {
	for _, r := range want.RateLimits {
		hasLimit := slices.ContainsFunc(cur.Ratelimits, func(c struct {
			Name string `json:"name"`
		},
		) bool {
			return c.Name == r.Name
		})
		if hasLimit {
			continue
		}
		limit := rateLimit{
			Name:        r.Name,
			NamespaceID: r.NamespaceID,
			Simple: simpleLimit{
				Limit:  r.Limit,
				Period: r.Period,
			},
		}
		add("/ratelimits/-", limit, "rate limit "+r.Name)
	}
}
