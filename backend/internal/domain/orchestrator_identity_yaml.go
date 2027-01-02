package domain

import (
	"bytes"
	"encoding/json"
	"net/url"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"gopkg.in/yaml.v3"

	"github.com/OrchestratorInc/agent-orchestrator/backend/internal/errors"
)

// OrchestratorIdentityFileName is the identity file of an orchestrator in V2.
const OrchestratorIdentityFileName = "orchestrator.yaml"

// OrchestratorIdentityVersion changes only when a key is renamed or removed.
const OrchestratorIdentityVersion = 1

// OrchestratorIdentityPath keeps the file under the data dir so it never dirties a checkout.
func OrchestratorIdentityPath(dataDir string, id ProjectID) string {
	return filepath.Join(dataDir, "project-files", string(id), OrchestratorIdentityFileName)
}

// OrchestratorIdentityYAML keys are the stored column and config names; env lists names only, since values can be secrets.
func OrchestratorIdentityYAML(project ProjectRecord, repos []WorkspaceRepoRecord) ([]byte, error) {
	doc := mappingNode()
	addScalar(doc, "version", OrchestratorIdentityVersion)
	addScalar(doc, "id", project.ID)
	if project.OrchestratorID != "" {
		addScalar(doc, "orchestrator_id", project.OrchestratorID)
	}
	addScalar(doc, "identity_revision", project.IdentityRevision)
	addScalar(doc, "display_name", project.DisplayName)
	addScalar(doc, "kind", string(project.Kind.WithDefault()))
	if origin := redactRepoURL(project.RepoOriginURL); origin != "" {
		addScalar(doc, "repo_origin_url", origin)
	}

	settings := project.Config
	settings.DoneReports = settings.DoneReports.WithDefault()
	settings.SilentWorkers = settings.SilentWorkers.WithDefault()
	settings.Routines = make([]OrchestratorRoutine, len(project.Config.Routines))
	for i, r := range project.Config.Routines {
		onlyIfChanged := r.ChangesOnly()
		r.OnlyIfChanged = &onlyIfChanged
		r.RunAs = r.RunAs.WithDefault()
		// catchUp is deprecated and ignored, so the orchestrator never sees it.
		r.CatchUp = ""
		r.ResumedAt = time.Time{}
		settings.Routines[i] = r
	}
	if settings.Identity != nil {
		identity := *settings.Identity
		identity.PRWatchLimit, identity.ObjectiveReview, identity.PreviousSetup = 0, nil, nil
		settings.Identity = &identity
	}
	config, err := jsonAsYAML(settings)
	if err != nil {
		return nil, errors.Errorf("render project config: %w", err)
	}
	if config != nil {
		envToNames(config)
		for i := 0; i+1 < len(config.Content); i += 2 {
			if value := config.Content[i+1]; value.Kind == yaml.MappingNode && len(value.Content) == 0 {
				continue
			}
			doc.Content = append(doc.Content, config.Content[i], config.Content[i+1])
		}
	}
	if !settings.Paused {
		addScalar(doc, "paused", false)
	}

	repoList := &yaml.Node{Kind: yaml.SequenceNode, Tag: "!!seq"}
	for _, repo := range repos {
		entry := mappingNode()
		addScalar(entry, "name", repo.Name)
		addScalar(entry, "relative_path", repo.RelativePath)
		if origin := redactRepoURL(repo.RepoOriginURL); origin != "" {
			addScalar(entry, "repo_origin_url", origin)
		}
		if repo.DefaultBranch != "" {
			addScalar(entry, "default_branch", repo.DefaultBranch)
		}
		if repo.Origin != "" {
			addScalar(entry, "origin", string(repo.Origin))
		}
		if !repo.Setup.IsZero() {
			setup, err := jsonAsYAML(repo.Setup)
			if err != nil {
				return nil, errors.Errorf("render setup of repo %s: %w", repo.Name, err)
			}
			envToNames(setup)
			entry.Content = append(entry.Content, scalarNode("setup"), setup)
		}
		repoList.Content = append(repoList.Content, entry)
	}
	if len(repos) > 0 {
		doc.Content = append(doc.Content, scalarNode("workspace_repos"), repoList)
	}

	var out bytes.Buffer
	out.WriteString("# Orchestrator identity, written by Orchestrator from its database.\n" +
		"# Edits here are overwritten: change it in Orchestrator.\n")
	enc := yaml.NewEncoder(&out)
	enc.SetIndent(2)
	if err := enc.Encode(doc); err != nil {
		return nil, errors.Errorf("encode orchestrator identity: %w", err)
	}
	if err := enc.Close(); err != nil {
		return nil, errors.Errorf("encode orchestrator identity: %w", err)
	}
	return out.Bytes(), nil
}

// redactRepoURL drops credentials, query and fragment, since the identity reaches the model prompt.
func redactRepoURL(raw string) string {
	if raw == "" || !strings.Contains(raw, "://") {
		return raw // scp-style user@host:path cannot carry a password
	}
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	if _, hasPassword := u.User.Password(); hasPassword || (u.Scheme != "ssh" && u.Scheme != "git+ssh") {
		u.User = nil
	}
	u.RawQuery, u.ForceQuery, u.Fragment, u.RawFragment = "", false, "", ""
	return u.String()
}

func jsonAsYAML(v any) (*yaml.Node, error) {
	raw, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	var doc yaml.Node
	if err := yaml.Unmarshal(raw, &doc); err != nil {
		return nil, err
	}
	if doc.Kind != yaml.DocumentNode || len(doc.Content) != 1 || doc.Content[0].Kind != yaml.MappingNode {
		return nil, errors.New("not a JSON object")
	}
	node := doc.Content[0]
	if len(node.Content) == 0 {
		return nil, nil
	}
	blockStyle(node)
	return node, nil
}

func blockStyle(node *yaml.Node) {
	node.Style = 0
	if node.Kind == yaml.ScalarNode && node.Tag == "!!str" && bytes.ContainsRune([]byte(node.Value), '\n') {
		node.Style = yaml.LiteralStyle
	}
	for _, child := range node.Content {
		blockStyle(child)
	}
}

func envToNames(m *yaml.Node) {
	if m == nil {
		return
	}
	for i := 0; i+1 < len(m.Content); i += 2 {
		if m.Content[i].Value != "env" || m.Content[i+1].Kind != yaml.MappingNode {
			continue
		}
		env := m.Content[i+1]
		names := make([]string, 0, len(env.Content)/2)
		for j := 0; j+1 < len(env.Content); j += 2 {
			names = append(names, env.Content[j].Value)
		}
		sort.Strings(names)
		list := &yaml.Node{Kind: yaml.SequenceNode, Tag: "!!seq"}
		for _, name := range names {
			list.Content = append(list.Content, scalarNode(name))
		}
		m.Content[i].HeadComment = "Variable names only; set the values on each machine."
		m.Content[i+1] = list
	}
}

func mappingNode() *yaml.Node {
	return &yaml.Node{Kind: yaml.MappingNode, Tag: "!!map"}
}

func scalarNode(value string) *yaml.Node {
	return &yaml.Node{Kind: yaml.ScalarNode, Tag: "!!str", Value: value}
}

func addScalar(m *yaml.Node, key string, value any) {
	var node yaml.Node
	if err := node.Encode(value); err != nil {
		node = *scalarNode("")
	}
	m.Content = append(m.Content, scalarNode(key), &node)
}
