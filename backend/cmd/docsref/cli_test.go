package main

import (
	"bytes"
	"encoding/json"
	"testing"
)

func TestCLIReferenceListsPublicCommandsOnly(t *testing.T) {
	var output bytes.Buffer
	if err := writeCLIReference(&output); err != nil {
		t.Fatal(err)
	}
	var ref cliReference
	if err := json.Unmarshal(output.Bytes(), &ref); err != nil {
		t.Fatal(err)
	}
	paths := map[string]cliCommand{}
	var walk func([]cliCommand)
	walk = func(commands []cliCommand) {
		for i, c := range commands {
			if i > 0 && commands[i-1].Path >= c.Path {
				t.Errorf("unsorted or duplicate command %q", c.Path)
			}
			paths[c.Path] = c
			walk(c.Subcommands)
		}
	}
	walk(ref.Commands)
	for _, want := range []string{"ao setup", "ao task start", "ao task wait", "ao session ls", "ao spawn", "ao serve"} {
		if _, ok := paths[want]; !ok {
			t.Errorf("missing %q", want)
		}
	}
	for _, hidden := range []string{"ao daemon", "ao hooks", "ao pty-host", "ao agent-process", "ao help"} {
		if _, ok := paths[hidden]; ok {
			t.Errorf("hidden command %q is listed", hidden)
		}
	}
	flags := map[string]bool{}
	for _, f := range paths["ao task start"].Flags {
		flags[f.Name] = true
		if f.Name == "help" {
			t.Error("help flag is listed")
		}
	}
	if !flags["wait"] || !flags["worker"] {
		t.Errorf("ao task start flags = %v", paths["ao task start"].Flags)
	}
	hasJSON := false
	for _, f := range ref.GlobalFlags {
		hasJSON = hasJSON || f.Name == "json"
	}
	if !hasJSON {
		t.Errorf("global flags = %v, want json among them", ref.GlobalFlags)
	}
}
