package wrangler

import (
	"encoding/json"
	"slices"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/tailscale/hujson"
)

var want = Config{
	DurableObjects: []DurableObject{
		{Name: "DB", Class: "Database"},
		{Name: "AUTH", Class: "Auth"},
	},
	Buckets: []Bucket{
		{Binding: "FILES_BUCKET", Name: "shop-files"},
	},
	SendEmail: []string{"EMAIL"},
	RateLimits: []RateLimit{
		{Name: "DURABASE_LIMIT", NamespaceID: "1001", Limit: 100, Period: 60},
	},
	Flags: []string{"nodejs_compat"},
}

type parsed struct {
	CompatibilityFlags []string `json:"compatibility_flags"`
	DurableObjects     struct {
		Bindings []struct {
			Name      string `json:"name"`
			ClassName string `json:"class_name"`
		} `json:"bindings"`
	} `json:"durable_objects"`
	Migrations []struct {
		Tag              string   `json:"tag"`
		NewSqliteClasses []string `json:"new_sqlite_classes"`
	} `json:"migrations"`
	R2Buckets []struct {
		Binding    string `json:"binding"`
		BucketName string `json:"bucket_name"`
	} `json:"r2_buckets"`
	SendEmail []struct {
		Name string `json:"name"`
	} `json:"send_email"`
	Ratelimits []struct {
		Name string `json:"name"`
	} `json:"ratelimits"`
}

func parse(t *testing.T, src []byte) parsed {
	t.Helper()
	std, err := hujson.Standardize(slices.Clone(src))
	require.NoError(t, err)
	var p parsed
	require.NoError(t, json.Unmarshal(std, &p))
	return p
}

func TestMerge(t *testing.T) {
	tests := []struct {
		name          string
		src           string
		wantBindings  []string
		wantMigration []string
		wantTags      []string
		wantAdded     int
		wantComment   bool
	}{
		{
			name:          "an empty config",
			src:           `{ "name": "shop" }`,
			wantBindings:  []string{"DB", "AUTH"},
			wantMigration: []string{"Database", "Auth"},
			wantTags:      []string{"v1"},
			wantAdded:     7,
		},
		{
			name: "a config with comments and one binding",
			src: `{
  // The shop.
  "name": "shop",
  "durable_objects": { "bindings": [{ "name": "DB", "class_name": "Database" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Database"] }],
  "compatibility_flags": ["nodejs_compat"],
}`,
			wantBindings:  []string{"DB", "AUTH"},
			wantMigration: []string{"Auth"},
			wantTags:      []string{"v1", "v2"},
			wantAdded:     5,
			wantComment:   true,
		},
		{
			name: "a config that has each binding",
			src: `{
  "durable_objects": { "bindings": [{ "name": "DB", "class_name": "Database" }, { "name": "AUTH", "class_name": "Auth" }] },
  "migrations": [{ "tag": "v1", "new_sqlite_classes": ["Database", "Auth"] }],
  "r2_buckets": [{ "binding": "FILES_BUCKET", "bucket_name": "other" }],
  "send_email": [{ "name": "EMAIL" }],
  "ratelimits": [{ "name": "DURABASE_LIMIT", "namespace_id": "7", "simple": { "limit": 5, "period": 60 } }],
  "compatibility_flags": ["nodejs_compat"]
}`,
			wantBindings:  []string{"DB", "AUTH"},
			wantMigration: []string{"Database", "Auth"},
			wantTags:      []string{"v1"},
			wantAdded:     0,
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			out, added, err := Merge([]byte(tt.src), want)
			require.NoError(t, err)
			assert.Len(t, added, tt.wantAdded)

			p := parse(t, out)
			var names []string
			for _, b := range p.DurableObjects.Bindings {
				names = append(names, b.Name)
			}
			assert.Equal(t, tt.wantBindings, names)

			var tags []string
			for _, m := range p.Migrations {
				tags = append(tags, m.Tag)
			}
			assert.Equal(t, tt.wantTags, tags)
			last := p.Migrations[len(p.Migrations)-1]
			assert.Equal(t, tt.wantMigration, last.NewSqliteClasses)

			assert.Len(t, p.R2Buckets, 1)
			assert.Len(t, p.SendEmail, 1)
			assert.Len(t, p.Ratelimits, 1)
			assert.Equal(t, []string{"nodejs_compat"}, p.CompatibilityFlags)
			if tt.wantComment {
				assert.Contains(t, string(out), "// The shop.")
			}
		})
	}
}

func TestMergeRefusesBadJSON(t *testing.T) {
	_, _, err := Merge([]byte(`{ "name": `), want)
	require.ErrorContains(t, err, "wrangler.jsonc")
}
