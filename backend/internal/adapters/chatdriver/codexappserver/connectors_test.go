package codexappserver

import (
	"errors"
	"strconv"
	"testing"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/codexappserver/codexproto"
)

func TestCodexAppKeepsOnlyChatGPTPages(t *testing.T) {
	yes, catalog := true, openAICatalogChannel
	for raw, want := range map[string]string{
		"https://chatgpt.com/apps/gmail/connector_1": "https://chatgpt.com/apps/gmail/connector_1",
		"http://chatgpt.com/apps/gmail":              "",
		"https://evil.example/apps/gmail":            "",
		"https://user@chatgpt.com/apps/gmail":        "",
		"javascript:alert(1)":                        "",
	} {
		link := raw
		app := codexApp(codexproto.AppInfo{ID: "a", Name: "Gmail", InstallURL: &link, IsAccessible: &yes, DistributionChannel: &catalog})
		if app.InstallURL != want {
			t.Fatalf("%q → %q, want %q", raw, app.InstallURL, want)
		}
		if !app.Accessible || !app.Enabled || !app.OpenAICatalog {
			t.Fatalf("app = %+v, want accessible, enabled by default, OpenAI catalog", app)
		}
	}
	if app := codexApp(codexproto.AppInfo{ID: "b", Name: "Other"}); app.Accessible || !app.Enabled || app.OpenAICatalog || app.InstallURL != "" {
		t.Fatalf("bare app = %+v", app)
	}
}

func TestListPagesFollowsCursorsToTheEnd(t *testing.T) {
	var got []string
	err := listPages("app/list", func(cursor *string) (*string, error) {
		if cursor == nil {
			got = append(got, "")
		} else {
			got = append(got, *cursor)
		}
		if len(got) == 3 {
			return nil, nil
		}
		next := strconv.Itoa(len(got))
		return &next, nil
	})
	if err != nil || len(got) != 3 || got[1] != "1" || got[2] != "2" {
		t.Fatalf("cursors = %q, err = %v", got, err)
	}
}

func TestListPagesRejectsARepeatedCursor(t *testing.T) {
	calls := 0
	err := listPages("app/list", func(*string) (*string, error) {
		calls++
		next := "same"
		return &next, nil
	})
	if err == nil || calls != 2 {
		t.Fatalf("calls = %d, err = %v; want an error at the repeated cursor", calls, err)
	}
}

func TestListPagesRejectsAListingPastThePageLimit(t *testing.T) {
	calls := 0
	err := listPages("app/list", func(*string) (*string, error) {
		calls++
		next := strconv.Itoa(calls)
		return &next, nil
	})
	if err == nil || calls != maxConnectorPages {
		t.Fatalf("calls = %d, err = %v; want an error after %d pages", calls, err, maxConnectorPages)
	}
}

func TestListPagesStopsAtAFailedPage(t *testing.T) {
	failure := errors.New("boom")
	if err := listPages("app/list", func(*string) (*string, error) { return nil, failure }); !errors.Is(err, failure) {
		t.Fatalf("err = %v, want the page's error", err)
	}
}
