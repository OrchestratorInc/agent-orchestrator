package auggie

import (
	"cmp"
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

var _ ports.AgentImportHistoryReader = (*Plugin)(nil)

// ListImportHistory asks the CLI for its conversations and keeps the local
// ones whose native file can be read.
func (p *Plugin) ListImportHistory(ctx context.Context, root string) ([]ports.ImportedHistory, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	binary, err := p.auggieBinary(ctx)
	if err != nil {
		return nil, err
	}
	data, err := readAuggieList(ctx, binary, "--augment-cache-dir", root, "session", "list", "--all", "--json", "--limit", "100")
	if err != nil {
		return nil, err
	}
	return listedImportHistory(root, data)
}

func listedImportHistory(root string, data []byte) ([]ports.ImportedHistory, error) {
	var listed []struct {
		ID       string `json:"sessionId"`
		CWD      string `json:"workspaceRoot"`
		Cloud    bool   `json:"isCloudAgent"`
		Poseidon string `json:"poseidonAgentId"`
		Parent   string `json:"parentConversationId"`
	}
	if err := json.Unmarshal(data, &listed); err != nil {
		return nil, err
	}
	out := make([]ports.ImportedHistory, 0, len(listed))
	seen := map[string]bool{}
	for _, item := range listed {
		if !nativeImportID.MatchString(item.ID) || !filepath.IsAbs(item.CWD) || item.Cloud || item.Poseidon != "" || item.Parent != "" || seen[item.ID] {
			continue
		}
		seen[item.ID] = true
		path := nativeImportPath(root, item.ID)
		info, err := os.Lstat(path)
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		out = append(out, ports.ImportedHistory{NativeID: item.ID, CWD: item.CWD, Path: path, Updated: info.ModTime(), Size: info.Size()})
	}
	return out, nil
}

func nativeImportPath(root, id string) string { return filepath.Join(root, "sessions", id+".json") }

// ReadImportHistory returns the visible text of one local conversation. Tool
// and thought payloads and history summaries stay out.
func (*Plugin) ReadImportHistory(ctx context.Context, root, id string) (ports.ImportedHistory, error) {
	session, err := readNativeImportSession(ctx, root, id)
	if err != nil {
		return ports.ImportedHistory{}, err
	}
	updated, err := time.Parse(time.RFC3339Nano, session.Modified)
	if err != nil {
		return ports.ImportedHistory{}, err
	}
	h := ports.ImportedHistory{NativeID: id, Path: nativeImportPath(root, id), Title: cmp.Or(session.Custom, session.Title), Updated: updated}
	for _, history := range session.History {
		if err := ctx.Err(); err != nil {
			return ports.ImportedHistory{}, err
		}
		exchange := history.Exchange
		for _, node := range exchange.RequestNodes {
			if h.CWD == "" && node.Type == 4 && len(node.IDEState.Folders) > 0 {
				folder := node.IDEState.Folders[0]
				h.CWD = cmp.Or(folder.RepositoryRoot, folder.FolderRoot)
			}
		}
		if history.Summary {
			continue
		}
		var request, response []string
		for _, node := range exchange.RequestNodes {
			if node.Type == 0 && node.TextNode.Content != "" {
				request = append(request, node.TextNode.Content)
			}
		}
		for _, node := range exchange.ResponseNodes {
			if node.Type == 0 && node.Content != "" {
				response = append(response, node.Content)
			}
		}
		at, err := time.Parse(time.RFC3339Nano, history.Finished)
		if err != nil {
			at = updated
		}
		h.Messages = append(h.Messages,
			domain.ImportedMessage{Role: domain.MessageRoleUser, Text: cmp.Or(strings.Join(request, "\n"), exchange.Request), At: at},
			domain.ImportedMessage{Role: domain.MessageRoleAssistant, Text: cmp.Or(strings.Join(response, "\n"), exchange.Response), At: at})
	}
	if !filepath.IsAbs(h.CWD) {
		return ports.ImportedHistory{}, errors.New("auggie session has no absolute workspace root")
	}
	return h, nil
}
