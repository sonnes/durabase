package scaffold

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestParseParts(t *testing.T) {
	tests := []struct {
		name    string
		in      string
		want    Parts
		wantErr string
	}{
		{name: "all", in: "db,auth,mail,files", want: Parts{Auth: true, Mail: true, Files: true}},
		{name: "db only", in: "db", want: Parts{}},
		{name: "auth needs mail", in: "db,auth", want: Parts{Auth: true, Mail: true}},
		{name: "spaces", in: " db , files ", want: Parts{Files: true}},
		{name: "unknown part", in: "db,queue", wantErr: "unknown part queue"},
		{name: "no db", in: "auth", wantErr: "the parts need db"},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			got, err := ParseParts(tt.in)
			if tt.wantErr != "" {
				require.ErrorContains(t, err, tt.wantErr)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, tt.want, got)
		})
	}
}

func TestWrite(t *testing.T) {
	tests := []struct {
		name        string
		parts       Parts
		existing    []string
		wantKept    []string
		wantFiles   []string
		wantNoFiles []string
		wantInIndex []string
		notInIndex  []string
	}{
		{
			name:  "all parts",
			parts: Parts{Auth: true, Mail: true, Files: true},
			wantFiles: []string{
				"durabase/schema/notes.sql",
				"durabase/functions/index.ts",
				"durabase/policies.yaml",
				"src/index.ts",
				".dev.vars",
			},
			wantInIndex: []string{
				`import { auth, database, files, mailbox, serve, studio } from "@durabaseio/sdk";`,
				`create: ["db://main", "auth://main", ` + "`mail://${SENDER}`" + `],`,
				`export const Files = files({`,
				`(await studio(request, env, options)) ??`,
			},
		},
		{
			name:        "db only",
			parts:       Parts{},
			wantFiles:   []string{"src/index.ts"},
			wantNoFiles: []string{".dev.vars"},
			wantInIndex: []string{
				`import { database, serve } from "@durabaseio/sdk";`,
				`create: ["db://main"],`,
			},
			notInIndex: []string{"studio(", "SENDER", "Files"},
		},
		{
			name:      "a file that exists stays",
			parts:     Parts{Auth: true, Mail: true, Files: true},
			existing:  []string{"src/index.ts"},
			wantKept:  []string{"src/index.ts"},
			wantFiles: []string{"durabase/policies.yaml"},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			root := t.TempDir()
			for _, path := range tt.existing {
				full := filepath.Join(root, path)
				require.NoError(t, os.MkdirAll(filepath.Dir(full), 0o750))
				require.NoError(t, os.WriteFile(full, []byte("// mine"), 0o600))
			}

			results, err := Write(root, Options{
				Parts: tt.parts,
				From:  "auth@example.com",
			})
			require.NoError(t, err)

			var kept []string
			for _, r := range results {
				if !r.Written {
					kept = append(kept, r.Path)
				}
			}
			assert.Equal(t, tt.wantKept, kept)
			for _, path := range tt.wantFiles {
				assert.FileExists(t, filepath.Join(root, path))
			}
			for _, path := range tt.wantNoFiles {
				assert.NoFileExists(t, filepath.Join(root, path))
			}

			index, err := os.ReadFile(filepath.Join(root, "src", "index.ts"))
			require.NoError(t, err)
			if len(tt.existing) > 0 {
				assert.Equal(t, "// mine", string(index))
				return
			}
			for _, want := range tt.wantInIndex {
				assert.Contains(t, string(index), want)
			}
			for _, not := range tt.notInIndex {
				assert.NotContains(t, string(index), not)
			}
		})
	}
}
