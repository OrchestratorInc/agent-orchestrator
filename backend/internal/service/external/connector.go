package external

import (
	"context"
	"encoding/json"
	"slices"
	"sort"
	"strings"
	"sync"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
)

// KindInfo describes one event kind a connector emits. Name has no connector prefix.
type KindInfo struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	// AboutUser is true when the kind usually involves the signed-in user.
	AboutUser bool `json:"aboutUser,omitempty"`
	// Wake is true when the kind wakes the orchestrator unless its settings say otherwise.
	Wake bool `json:"wake,omitempty"`
	// Coalesce is true when only the newest state matters, so a newer event replaces an undelivered older one.
	Coalesce bool `json:"coalesce,omitempty"`
}

// Risk is how much an action can do on the user's behalf.
type Risk string

// Risk levels. An act_as_user action always needs the user's approval.
const (
	RiskRead      Risk = "read"
	RiskDraft     Risk = "draft"
	RiskActAsUser Risk = "act_as_user"
)

// ActionInfo describes one action a connector offers.
type ActionInfo struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Risk        Risk   `json:"risk"`
}

// ConnectorInfo is what a connector tells the orchestrator about itself.
type ConnectorInfo struct {
	Name        string `json:"name"`
	DisplayName string `json:"displayName"`
	// SubjectFormat shows what a subject of this connector looks like, such as github:owner/repo#123.
	SubjectFormat string `json:"subjectFormat"`
	// QueryHelp says what a subscription query may be.
	QueryHelp string       `json:"queryHelp"`
	Kinds     []KindInfo   `json:"kinds"`
	Actions   []ActionInfo `json:"actions"`
	// Available is false when the connector cannot reach its service, such as without credentials.
	Available bool   `json:"available"`
	Problem   string `json:"problem,omitempty"`
}

// Baseline is what a new subscription covers when it is made; none of it is news.
type Baseline struct {
	// TargetKind is query for a set of subjects, item for one subject; Target is the query as the connector normalized it.
	TargetKind domain.SubscriptionTargetKind
	Target     string
	Items      []domain.SubscriptionItem
	// Delivery records how the connector will hear about this subscription's changes; only the connector decides it.
	Delivery domain.ExternalDelivery
}

// Connector is one outside tool. How it learns about changes, by polling or by a pushed stream, is its own business.
type Connector interface {
	// Name is the registry name and event prefix, such as github.
	Name() string
	// Describe lists the connector's kinds and actions; it does no I/O.
	Describe() ConnectorInfo
	// Status says whether the connector can reach its service now, such as with credentials.
	Status(ctx context.Context) error
	// ValidSubject reports whether ref, the part of a subject after "<connector>:", names one of its items.
	ValidSubject(ref string) bool
	// Subscribe checks a query and returns what it covers now.
	Subscribe(ctx context.Context, sub domain.OrchestratorSubscription) (Baseline, error)
	// Cancel stops whatever the connector keeps for a subscription, such as a push stream.
	Cancel(ctx context.Context, sub domain.OrchestratorSubscription) error
	// Run delivers changes to host until ctx ends.
	Run(ctx context.Context, host Host) error
	// Read returns the current state of one subject, as the connector stores it.
	Read(ctx context.Context, ref string) (json.RawMessage, error)
	// Do runs one declared action. An act_as_user action runs only with approved set.
	Do(ctx context.Context, action, ref string, approved bool) (json.RawMessage, error)
}

// ErrCredentialsMissing reports a connector that cannot reach its service because no credentials are set.
var ErrCredentialsMissing = errors.New("credentials for this connector are missing")

// ErrApprovalRequired refuses an act_as_user action that has no approval from the user.
var ErrApprovalRequired = errors.New("this action acts as the user and needs their approval")

// ErrUnknownAction reports an action the connector does not declare or does not implement yet.
var ErrUnknownAction = errors.New("unknown action")

// CheckAction refuses actions a connector does not declare, and act_as_user actions without approval.
func CheckAction(info ConnectorInfo, action string, approved bool) error {
	i := slices.IndexFunc(info.Actions, func(a ActionInfo) bool { return a.Name == action })
	if i < 0 {
		return errors.Errorf("%w %q for %s", ErrUnknownAction, action, info.Name)
	}
	if info.Actions[i].Risk == RiskActAsUser && !approved {
		return ErrApprovalRequired
	}
	return nil
}

// Registry holds the connectors by name.
type Registry struct {
	mu         sync.RWMutex
	connectors map[string]Connector
}

// NewRegistry returns a registry with the given connectors.
func NewRegistry(connectors ...Connector) *Registry {
	r := &Registry{connectors: map[string]Connector{}}
	for _, c := range connectors {
		r.Register(c)
	}
	return r
}

// Register adds a connector under its name.
func (r *Registry) Register(c Connector) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.connectors[c.Name()] = c
}

// Get returns a connector by name.
func (r *Registry) Get(name string) (Connector, bool) {
	if r == nil {
		return nil, false
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	c, ok := r.connectors[name]
	return c, ok
}

// Names lists the connectors, sorted.
func (r *Registry) Names() []string {
	if r == nil {
		return nil
	}
	r.mu.RLock()
	defer r.mu.RUnlock()
	names := make([]string, 0, len(r.connectors))
	for name := range r.connectors {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}

// List describes every connector, sorted by name.
func (r *Registry) List(ctx context.Context) []ConnectorInfo {
	names := r.Names()
	out := make([]ConnectorInfo, 0, len(names))
	for _, name := range names {
		c, _ := r.Get(name)
		info := c.Describe()
		info.Available = true
		if err := c.Status(ctx); err != nil {
			info.Available, info.Problem = false, err.Error()
		}
		out = append(out, info)
	}
	return out
}

// Kind describes an event kind such as github.commits_pushed.
func (r *Registry) Kind(ctx context.Context, eventKind string) (KindInfo, bool) {
	connector, name, ok := strings.Cut(eventKind, ".")
	if !ok {
		return KindInfo{}, false
	}
	c, found := r.Get(connector)
	if !found {
		return KindInfo{}, false
	}
	info := c.Describe()
	i := slices.IndexFunc(info.Kinds, func(k KindInfo) bool { return k.Name == name })
	if i < 0 {
		return KindInfo{}, false
	}
	return info.Kinds[i], true
}

// DisplayName is a connector's name for people, or its key.
func (r *Registry) DisplayName(ctx context.Context, connector string) string {
	if c, ok := r.Get(connector); ok {
		if name := c.Describe().DisplayName; name != "" {
			return name
		}
	}
	return connector
}

// WakeKinds lists every event kind that wakes by default, such as github.item_added.
func (r *Registry) WakeKinds(ctx context.Context) []string {
	var out []string
	for _, name := range r.Names() {
		c, _ := r.Get(name)
		info := c.Describe()
		for _, k := range info.Kinds {
			if k.Wake {
				out = append(out, info.Name+"."+k.Name)
			}
		}
	}
	return out
}

// ErrUnknownConnector reports a connector that is not registered.
var ErrUnknownConnector = errors.New("unknown connector")

// ParseKinds reads a comma-separated list of a connector's kinds, with or without its prefix; "", "all" and "any" mean every kind (nil).
func (r *Registry) ParseKinds(ctx context.Context, connector, text string) ([]string, error) {
	c, ok := r.Get(connector)
	if !ok {
		return nil, errors.Errorf("%w %q: run ao subscribe connectors", ErrUnknownConnector, connector)
	}
	text = strings.TrimSpace(text)
	if text == "" || text == "all" || text == domain.ExternalMatchAny {
		return nil, nil
	}
	info := c.Describe()
	var out []string
	for _, part := range strings.Split(text, ",") {
		name := strings.TrimPrefix(strings.TrimSpace(part), connector+".")
		if !slices.ContainsFunc(info.Kinds, func(k KindInfo) bool { return k.Name == name }) {
			names := make([]string, len(info.Kinds))
			for i, k := range info.Kinds {
				names[i] = k.Name
			}
			return nil, errors.Errorf("%w %q for %s: use %s", domain.ErrUnknownExternalKind, name, connector, strings.Join(names, ", "))
		}
		if !slices.Contains(out, name) {
			out = append(out, name)
		}
	}
	return out, nil
}

// ValidSubject reports a subject such as github:owner/repo#123 that a registered connector knows.
func (r *Registry) ValidSubject(subject string) bool {
	connector, ref, ok := domain.SplitExternalSubject(subject)
	if !ok {
		return false
	}
	c, found := r.Get(connector)
	return found && c.ValidSubject(ref)
}
