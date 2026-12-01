package errid

import (
	"errors"
	"fmt"
	"io/fs"
	"testing"
)

// Made-up IDs. No real ID exists in this package's tests.
func testID(t *testing.T, s string) ID {
	t.Helper()
	id, ok := Parse(s)
	if !ok {
		t.Fatalf("Parse(%q) failed", s)
	}
	return id
}

type carrier struct{ id ID }

func (c *carrier) Error() string { return "carrier" }
func (c *carrier) ErrorID() ID   { return c.id }

type typedErr struct{ msg string }

func (e *typedErr) Error() string { return e.msg }

func TestParse(t *testing.T) {
	for _, tc := range []struct {
		in   string
		want ID
		ok   bool
	}{
		{"1418000101", "1418000101", true},
		{"1-418-0001-01", "1418000101", true},
		{"9999999999", "9999999999", true},
		{"0418000101", "", false},
		{"141800010", "", false},
		{"14180001011", "", false},
		{"141800010a", "", false},
		{"1 418 0001 01", "", false},
		{"WORKSPACE_CREATE_FAILED", "", false},
		{"", "", false},
		{"----------", "", false},
	} {
		got, ok := Parse(tc.in)
		if got != tc.want || ok != tc.ok {
			t.Errorf("Parse(%q) = %q, %v; want %q, %v", tc.in, got, ok, tc.want, tc.ok)
		}
	}
}

func TestDisplayAndString(t *testing.T) {
	id := testID(t, "1418000121")
	if got := id.Display(); got != "1-418-0001-21" {
		t.Errorf("Display = %q", got)
	}
	if got := id.String(); got != "1418000121" {
		t.Errorf("String = %q", got)
	}
	if got := ID("short").Display(); got != "short" {
		t.Errorf("Display of a malformed ID = %q, want it unchanged", got)
	}
	if back, ok := Parse(id.Display()); !ok || back != id {
		t.Errorf("Parse(Display) = %q, %v", back, ok)
	}
}

func TestTextNeverChanges(t *testing.T) {
	id := testID(t, "1418000100")
	base := fmt.Errorf("git worktree add: %w", fs.ErrPermission)
	if got := Wrap(id, base).Error(); got != base.Error() {
		t.Errorf("Wrap changed the text: %q", got)
	}
	if got := New(id, "branch exists").Error(); got != "branch exists" {
		t.Errorf("New text = %q", got)
	}
	if got := Errorf(id, "open %s: %w", "x", fs.ErrNotExist).Error(); got != "open x: file does not exist" {
		t.Errorf("Errorf text = %q", got)
	}
	if Wrap(id, nil) != nil {
		t.Error("Wrap(id, nil) must stay nil")
	}
}

func TestIsAndAsPassThrough(t *testing.T) {
	id := testID(t, "1418000100")
	typed := &typedErr{msg: "typed"}
	err := fmt.Errorf("outer: %w", Wrap(id, fmt.Errorf("inner: %w", errors.Join(typed, fs.ErrPermission))))
	if !errors.Is(err, fs.ErrPermission) {
		t.Error("errors.Is does not see through the wrapper")
	}
	var got *typedErr
	if !errors.As(err, &got) || got != typed {
		t.Error("errors.As does not see through the wrapper")
	}
	if !errors.Is(Errorf(id, "x: %w", fs.ErrNotExist), fs.ErrNotExist) {
		t.Error("errors.Is does not see through Errorf")
	}
}

func TestOf(t *testing.T) {
	inner, outer, other := testID(t, "1418000121"), testID(t, "1108000300"), testID(t, "1305000200")
	sentinel := errors.New("workspace")

	for name, tc := range map[string]struct {
		err  error
		want ID
		ok   bool
	}{
		"nil":            {nil, "", false},
		"no id":          {fmt.Errorf("a: %w", sentinel), "", false},
		"own id":         {New(inner, "x"), inner, true},
		"through wraps":  {fmt.Errorf("a: %w", fmt.Errorf("b: %w", Wrap(inner, sentinel))), inner, true},
		"deepest wins":   {Wrap(outer, fmt.Errorf("a: %w", Wrap(inner, sentinel))), inner, true},
		"errorf deepest": {Errorf(outer, "a: %w", New(inner, "x")), inner, true},
		// today's spawn wrapper: the stage sentinel has no ID, the cause does
		"spawn shape":         {fmt.Errorf("spawn %s: %w: %w", "s1", sentinel, fmt.Errorf("git: %w", Wrap(inner, sentinel))), inner, true},
		"leftmost of two %w":  {fmt.Errorf("%w: %w", Wrap(inner, sentinel), Wrap(other, sentinel)), inner, true},
		"leftmost of join":    {errors.Join(New(inner, "start"), New(other, "state write")), inner, true},
		"join skips no-id":    {errors.Join(sentinel, nil, New(other, "x")), other, true},
		"left branch deepest": {errors.Join(Wrap(outer, Wrap(inner, sentinel)), New(other, "x")), inner, true},
		"child before own":    {Wrap(outer, errors.Join(sentinel, New(inner, "x"))), inner, true},
		"own when no child":   {Wrap(outer, errors.Join(sentinel, sentinel)), outer, true},
		"carrier type":        {fmt.Errorf("a: %w", &carrier{id: inner}), inner, true},
		"empty carrier":       {fmt.Errorf("a: %w", &carrier{}), "", false},
		"empty carrier above": {Wrap(outer, &carrier{}), outer, true},
	} {
		got, ok := Of(tc.err)
		if got != tc.want || ok != tc.ok {
			t.Errorf("%s: Of = %q, %v; want %q, %v", name, got, ok, tc.want, tc.ok)
		}
	}
}

func TestWrapDoesNotLookInside(t *testing.T) {
	inner, outer := testID(t, "1418000121"), testID(t, "1108000300")
	err := Wrap(outer, Wrap(inner, errors.New("x")))
	if got, _ := Of(err); got != inner {
		t.Fatalf("Of = %q, want the inner ID %q", got, inner)
	}
}
