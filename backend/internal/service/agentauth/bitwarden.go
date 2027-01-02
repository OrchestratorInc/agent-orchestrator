package agentauth

import (
	"context"
	"encoding/json"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

type bitwardenLink struct {
	Project string `json:"project"`
	Agent   string `json:"agent"`
	Key     string `json:"key"`
	Item    string `json:"item"`
	Field   string `json:"field"`
}

func BitwardenKeys(raw string, reader ports.BitwardenItemReader) (func(context.Context, string, string) (map[string]string, error), error) {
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
	return func(ctx context.Context, project, agent string) (map[string]string, error) {
		ctx, cancel := context.WithTimeout(ctx, 15*time.Second)
		defer cancel()
		var keys map[string]string
		for _, link := range links {
			if link.Project != project || link.Agent != agent {
				continue
			}
			data, err := reader.ReadItem(ctx, link.Item)
			if err != nil {
				return nil, err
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
