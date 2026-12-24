package store

import (
	"database/sql"
	"testing"
)

func TestUnmarshalProjectConfigDegradesGracefully(t *testing.T) {
	// SQL NULL / empty → zero config.
	if got := unmarshalProjectConfig(sql.NullString{}); !got.IsZero() {
		t.Fatalf("NULL config = %#v, want zero", got)
	}

	// Valid JSON decodes.
	if got := unmarshalProjectConfig(sql.NullString{String: `{"defaultBranch":"develop"}`, Valid: true}); got.DefaultBranch != "develop" {
		t.Fatalf("valid config DefaultBranch = %q, want develop", got.DefaultBranch)
	}

	// Corrupt JSON must NOT error — it degrades to a zero config so the project
	// row (and ListProjects) stay accessible.
	if got := unmarshalProjectConfig(sql.NullString{String: `{not json`, Valid: true}); !got.IsZero() {
		t.Fatalf("corrupt config = %#v, want zero (degraded)", got)
	}
}

func TestUnmarshalProjectConfigStrictRejectsCorruptJSON(t *testing.T) {
	if got, err := unmarshalProjectConfigStrict(sql.NullString{}); err != nil || !got.IsZero() {
		t.Fatalf("NULL config = %#v, %v; want zero, nil", got, err)
	}
	if got, err := unmarshalProjectConfigStrict(sql.NullString{String: `{"defaultBranch":"develop"}`, Valid: true}); err != nil || got.DefaultBranch != "develop" {
		t.Fatalf("valid config = %#v, %v; want develop, nil", got, err)
	}
	if _, err := unmarshalProjectConfigStrict(sql.NullString{String: `{not json`, Valid: true}); err == nil {
		t.Fatal("expected error for corrupt JSON config")
	}
}
