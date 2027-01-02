package agentauth

import (
	"context"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/providerkeys"
)

type bitwardenLink struct {
	Project string `json:"project"`
	Agent   string `json:"agent"`
	Key     string `json:"key"`
	Item    string `json:"item"`
	Field   string `json:"field"`
}

func BitwardenFromEnv() (func(context.Context, string, string) (map[string]string, error), error) {
	raw, enabled := os.LookupEnv("AO_BITWARDEN_LINKS")
	if !enabled {
		return nil, nil
	}
	session := os.Getenv("BW_SESSION")
	for _, name := range []string{"BW_SESSION", "AO_BITWARDEN_LINKS"} {
		if err := os.Unsetenv(name); err != nil {
			return nil, errors.New("cannot isolate Bitwarden credentials")
		}
	}
	var links []bitwardenLink
	if err := json.Unmarshal([]byte(raw), &links); err != nil || len(links) == 0 {
		return nil, errors.New("invalid AO_BITWARDEN_LINKS")
	}
	seen := make(map[[3]string]bool)
	for _, link := range links {
		_, allowed := environmentMethod(link.Agent, "env_"+link.Key)
		id, err := uuid.Parse(link.Item)
		scope := [3]string{link.Project, link.Agent, link.Key}
		custom, isCustom := strings.CutPrefix(link.Field, "fields.")
		if !allowed || strings.TrimSpace(link.Project) == "" || err != nil || id.String() != link.Item || seen[scope] ||
			(link.Field != "login.password" && (!isCustom || strings.TrimSpace(custom) == "")) {
			return nil, errors.New("invalid Bitwarden provider link")
		}
		seen[scope] = true
	}
	bw, lookupErr := exec.LookPath("bw")
	return func(ctx context.Context, project, agent string) (map[string]string, error) {
		ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		var keys map[string]string
		for _, link := range links {
			if link.Project != project || link.Agent != agent {
				continue
			}
			if session == "" || lookupErr != nil || !filepath.IsAbs(bw) {
				return nil, errors.New("Bitwarden requires the bw CLI and an unlocked session")
			}
			cmd := exec.CommandContext(ctx, bw, "get", "item", link.Item, "--nointeraction")
			cmd.Env = providerkeys.EnvList(os.Environ(), map[string]string{"BW_SESSION": session})
			cmd.WaitDelay = time.Second
			data, err := cmd.Output()
			if err != nil {
				return nil, errors.New("Bitwarden item unavailable or vault locked")
			}
			value, ok := link.value(data)
			if !ok {
				return nil, errors.New("Bitwarden item or field is invalid")
			}
			if keys == nil {
				keys = make(map[string]string)
			}
			keys[link.Key] = value
		}
		return keys, nil
	}, nil
}

func (link bitwardenLink) value(data []byte) (string, bool) {
	var item struct {
		ID          string
		Login       struct{ Password string }
		Fields      []struct{ Name, Value string }
		DeletedDate *string
	}
	if json.Unmarshal(data, &item) != nil || item.ID != link.Item || item.DeletedDate != nil {
		return "", false
	}
	var value string
	if link.Field == "login.password" {
		value = item.Login.Password
	} else {
		found := false
		for _, field := range item.Fields {
			if field.Name == strings.TrimPrefix(link.Field, "fields.") {
				if found {
					return "", false
				}
				value, found = field.Value, true
			}
		}
	}
	if strings.TrimSpace(value) == "" || len(value) > 16*1024 || strings.ContainsAny(value, "\x00\r\n") {
		return "", false
	}
	return value, true
}
