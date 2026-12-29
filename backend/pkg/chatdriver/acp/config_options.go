package acp

import (
	"context"
	"reflect"
	"slices"
	"strings"

	acpsdk "github.com/coder/acp-go-sdk"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

// ListConfigOptions returns the live catalog the ACP agent last advertised.
// A copy leaves the conversation as the only writer while HTTP reads race with
// provider notifications and model-dependent catalog rebuilds.
func (c *conversation) ListConfigOptions(ctx context.Context) ([]ports.ChatConfigOption, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.closed {
		return nil, errConversationClosed
	}
	options := cloneConfigOptions(c.configOptions)
	for i := range options {
		for j := range options[i].Choices {
			if options[i].ID == "mode" && options[i].Choices[j].Value == "auto" {
				options[i].Choices[j].UnavailableReason = c.autoModeRefusal
			}
		}
	}
	if c.fixedAgentMode {
		for i := range options {
			if options[i].ID == "mode" {
				// The composer already hides provider agent selectors. In
				// particular, this must not replace AO's Approvals control.
				options[i].Category = "agent"
			}
		}
	}
	return options, nil
}

// ValidateModelSwitch checks whether switching to model is permitted before any
// running turn is stopped for switch-and-continue.
func (c *conversation) ValidateModelSwitch(ctx context.Context, model string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	return c.checkModelSwitch(ctx, model)
}

// SetConfigOption applies exactly the type the provider advertised and replaces
// the whole catalog from the response. A model switch can change the effort and
// fast-mode options, so updating only the selected row would immediately make the
// rest of the UI stale.
func (c *conversation) SetConfigOption(
	ctx context.Context,
	id string,
	value ports.ChatConfigOptionValue,
) ([]ports.ChatConfigOption, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	release, err := c.holdOptions(ctx)
	if err != nil {
		return nil, err
	}
	defer release()
	c.mu.Lock()
	sessionID := c.sessionID
	closed, lost := c.closed, c.sessionLost
	// session/set_model returns nothing, while a config option change returns the
	// new model's settings, such as Cursor's thinking and fast mode.
	legacyModel := c.legacyModel && !c.modelConfigOption
	legacyMode := c.legacyMode
	fixedAgentMode := c.fixedAgentMode
	var option *ports.ChatConfigOption
	for i := range c.configOptions {
		if c.configOptions[i].ID == id {
			snapshot := c.configOptions[i]
			option = &snapshot
			break
		}
	}
	c.mu.Unlock()

	if closed {
		return nil, errConversationClosed
	}
	if lost {
		return nil, errProviderEnded
	}
	if sessionID == "" {
		return nil, errors.New("ACP session is not open")
	}
	if option == nil {
		return nil, errors.Errorf("%w: unknown ACP session config option %q", ports.ErrChatConfigOptionInvalid, id)
	}
	if id == "model" && value.Boolean == nil {
		if err := c.checkModelSwitch(ctx, value.Select); err != nil {
			return nil, err
		}
	}
	if id == "mode" && fixedAgentMode {
		if value.Boolean == nil && value.Select == option.Current.Select {
			return c.ListConfigOptions(ctx)
		}
		return nil, errors.Errorf("%w: changing the provider agent would discard AO's standing instructions; keep the launch-selected agent", ports.ErrChatConfigOptionInvalid)
	}
	if id == "model" && legacyModel {
		if value.Boolean != nil || !choiceOffered(option.Choices, value.Select) {
			return nil, errors.Errorf("%w: ACP session config option %q does not offer value %q", ports.ErrChatConfigOptionInvalid, id, value.Select)
		}
		if err := c.legacyWire.setModel(ctx, sessionID, value.Select); err != nil {
			return nil, errors.Errorf("set ACP legacy session model %q: %w", value.Select, err)
		}
		c.applyAcceptedConfigOption(id, value)
		return c.ListConfigOptions(ctx)
	}
	if id == "mode" && legacyMode {
		if value.Boolean != nil || !choiceOffered(option.Choices, value.Select) {
			return nil, errors.Errorf("%w: ACP session config option %q does not offer value %q", ports.ErrChatConfigOptionInvalid, id, value.Select)
		}
		if _, err := c.conn.SetSessionMode(ctx, acpsdk.SetSessionModeRequest{
			SessionId: acpsdk.SessionId(sessionID), ModeId: acpsdk.SessionModeId(value.Select),
		}); err != nil {
			return nil, errors.Errorf("set ACP legacy session mode %q: %w", value.Select, err)
		}
		c.applyAcceptedConfigOption(id, value)
		return c.ListConfigOptions(ctx)
	}

	request := acpsdk.SetSessionConfigOptionRequest{}
	switch option.Type {
	case ports.ChatConfigOptionSelect:
		if value.Boolean != nil {
			return nil, errors.Errorf("%w: ACP session config option %q requires a select value", ports.ErrChatConfigOptionInvalid, id)
		}
		if !choiceOffered(option.Choices, value.Select) {
			return nil, errors.Errorf("%w: ACP session config option %q does not offer value %q", ports.ErrChatConfigOptionInvalid, id, value.Select)
		}
		request.ValueId = &acpsdk.SetSessionConfigOptionValueId{
			SessionId: acpsdk.SessionId(sessionID),
			ConfigId:  acpsdk.SessionConfigId(id),
			Value:     acpsdk.SessionConfigValueId(value.Select),
		}
	case ports.ChatConfigOptionBoolean:
		if value.Boolean == nil {
			return nil, errors.Errorf("%w: ACP session config option %q requires a boolean value", ports.ErrChatConfigOptionInvalid, id)
		}
		request.Boolean = &acpsdk.SetSessionConfigOptionBoolean{
			SessionId: acpsdk.SessionId(sessionID),
			ConfigId:  acpsdk.SessionConfigId(id),
			Value:     *value.Boolean,
		}
	default:
		return nil, errors.Errorf("%w: ACP session config option %q has unsupported type %q", ports.ErrChatConfigOptionInvalid, id, option.Type)
	}

	resp, err := c.conn.SetSessionConfigOption(ctx, request)
	if err != nil {
		return nil, errors.Errorf("set ACP session config option %q: %w", id, err)
	}
	if id == "model" {
		// The agent now runs a model it offers, not the unoffered one the
		// session opened on.
		c.mu.Lock()
		c.unofferedModel = ""
		c.mu.Unlock()
	}
	if id == "effort" || option.Category == "thought_level" {
		c.mu.Lock()
		c.rejectedEffort = ""
		c.restoredEffort = ""
		c.mu.Unlock()
	}
	// ACP marks the response's configOptions required and defines it as the full
	// rebuilt catalog, but some agents accept the change and answer without it.
	// Replacing wholesale on that emptied the catalog and made the entire
	// turn-settings picker vanish mid-session. Returning the pre-change catalog
	// instead would be just as wrong in the other direction — the agent applied
	// the value, so a UI that snaps back to the old one is lying about state the
	// provider already changed. Record the accepted value against the catalog we
	// hold and let a later ConfigOptionUpdate deliver any rebuild. Callers that
	// specifically require an authoritative provider-reported post-change catalog
	// (such as safety guards during handoff) receive nil so they can fail closed.
	if len(resp.ConfigOptions) == 0 {
		c.applyAcceptedConfigOption(id, value)
		return nil, nil
	}
	c.replaceConfigOptions(resp.ConfigOptions)
	return c.ListConfigOptions(ctx)
}

// replaceConfigOptions installs an authoritative catalog. Callers reach this
// with a replacement the agent stated outright — the session/update
// notification and session setup — so an empty list means the session really
// has no options and is applied as given. It reports whether the catalog
// differs from the one it replaced.
func (c *conversation) replaceConfigOptions(options []acpsdk.SessionConfigOption) bool {
	c.noteNativeMode(options, nil)
	if c.suppressSessionModes {
		options = withoutModeOptions(options)
	}
	normalized := normalizeConfigOptions(options)
	c.mu.Lock()
	defer c.mu.Unlock()
	changed := !reflect.DeepEqual(c.configOptions, normalized)
	c.configOptions = normalized
	c.restoredFrom = nil // the provider has stated every current value
	c.optionsStale = false
	if len(normalized) > 0 {
		c.capabilities[ports.ChatCapabilityConfigOptions] = true
	}
	return changed
}

// noteNativeMode records the mode an agent states, which a hidden picker drops from configOptions.
func (c *conversation) noteNativeMode(options []acpsdk.SessionConfigOption, modes *acpsdk.SessionModeState) {
	stated := ""
	if modes != nil {
		stated = string(modes.CurrentModeId)
	}
	for _, option := range options {
		if option.Select != nil && option.Select.Category != nil &&
			*option.Select.Category == acpsdk.SessionConfigOptionCategoryMode {
			stated = string(option.Select.CurrentValue)
		}
	}
	if stated == "" {
		return
	}
	c.mu.Lock()
	c.nativeMode = stated
	c.mu.Unlock()
}

// applyAcceptedConfigOption records a value the agent accepted but did not echo
// a catalog for. Only the selected option moves; anything the change should have
// rebuilt stays as it was until the agent says otherwise, which is the most this
// can honestly claim from a response that carried no catalog.
func (c *conversation) applyAcceptedConfigOption(id string, value ports.ChatConfigOptionValue) bool {
	c.mu.Lock()
	defer c.mu.Unlock()
	delete(c.restoredFrom, id)
	for i := range c.configOptions {
		if c.configOptions[i].ID != id {
			continue
		}
		switch c.configOptions[i].Type {
		case ports.ChatConfigOptionSelect:
			if c.configOptions[i].Current.Select == value.Select && c.configOptions[i].Current.Boolean == nil {
				return false
			}
			c.configOptions[i].Current = ports.ChatConfigOptionValue{Select: value.Select}
			return true
		case ports.ChatConfigOptionBoolean:
			if value.Boolean != nil {
				accepted := *value.Boolean
				if c.configOptions[i].Current.Boolean != nil && *c.configOptions[i].Current.Boolean == accepted && c.configOptions[i].Current.Select == "" {
					return false
				}
				c.configOptions[i].Current = ports.ChatConfigOptionValue{Boolean: &accepted}
				return true
			}
		}
		return false
	}
	return false
}

// configOptionOffers reports whether the live provider-owned catalog offers a
// select value. known=false means the provider did not advertise that option,
// so callers must preserve the existing compatibility path instead of guessing.
func (c *conversation) configOptionOffers(id, value string) (offered, known bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for i := range c.configOptions {
		option := &c.configOptions[i]
		if option.ID != id || option.Type != ports.ChatConfigOptionSelect {
			continue
		}
		return choiceOffered(option.Choices, value), true
	}
	return false, false
}

// configOptionValueNamed is the value of the choice shown under name, or "".
//
// A model choice also matches when its description leads with name. Claude
// Code lists a family's newest model under its alias, named "Opus" and
// described "Opus 5.5 · Best for everyday, complex tasks", so the full ID a
// picker saves is found by its version label rather than missed. That is a
// convention of model lists only; other options match on their names.
func (c *conversation) configOptionValueNamed(id, name string) string {
	name = strings.TrimSpace(name)
	if name == "" {
		return ""
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for i := range c.configOptions {
		if c.configOptions[i].ID != id {
			continue
		}
		for _, choice := range c.configOptions[i].Choices {
			if strings.EqualFold(strings.TrimSpace(choice.Name), name) {
				return choice.Value
			}
		}
		if id != "model" {
			continue
		}
		for _, choice := range c.configOptions[i].Choices {
			label, _, _ := strings.Cut(choice.Description, "·")
			if strings.EqualFold(strings.TrimSpace(label), name) {
				return choice.Value
			}
		}
	}
	return ""
}

// variantOptionFor points a split model's reasoning variant at the option the
// live session has. Agents rename that option between releases (Antigravity's
// agy_acp_server 1.4 says thinking_level, `agy acp` 1.5 says thought_level), so
// when the binding's id is not advertised, the session's select option in the
// thought_level category takes the value instead.
func (c *conversation) variantOptionFor(variant SessionOption) SessionOption {
	if _, known := c.configOptionOffers(variant.ID, variant.Value); known {
		return variant
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	for i := range c.configOptions {
		option := &c.configOptions[i]
		if option.Category == string(acpsdk.SessionConfigOptionCategoryThoughtLevel) && option.Type == ports.ChatConfigOptionSelect {
			variant.ID = option.ID
			break
		}
	}
	return variant
}

// configOptionCurrent is a select option's current value, or "" when the
// session does not list it.
func (c *conversation) configOptionCurrent(id string) string {
	c.mu.Lock()
	defer c.mu.Unlock()
	return c.configOptionCurrentLocked(id)
}

// configOptionCurrentLocked is configOptionCurrent for a caller holding c.mu.
func (c *conversation) configOptionCurrentLocked(id string) string {
	for i := range c.configOptions {
		if c.configOptions[i].ID == id && c.configOptions[i].Type == ports.ChatConfigOptionSelect {
			return c.configOptions[i].Current.Select
		}
	}
	return ""
}

func normalizeConfigOptions(options []acpsdk.SessionConfigOption) []ports.ChatConfigOption {
	out := make([]ports.ChatConfigOption, 0, len(options))
	for _, option := range options {
		switch {
		case option.Select != nil:
			selectOption := option.Select
			out = append(out, ports.ChatConfigOption{
				ID:          string(selectOption.Id),
				Name:        selectOption.Name,
				Description: stringValue(selectOption.Description),
				Category:    configCategory(selectOption.Category),
				Type:        ports.ChatConfigOptionSelect,
				Current: ports.ChatConfigOptionValue{
					Select: string(selectOption.CurrentValue),
				},
				Choices: normalizeSelectChoices(selectOption.Options),
			})
		case option.Boolean != nil:
			booleanOption := option.Boolean
			current := booleanOption.CurrentValue
			out = append(out, ports.ChatConfigOption{
				ID:          string(booleanOption.Id),
				Name:        booleanOption.Name,
				Description: stringValue(booleanOption.Description),
				Category:    configCategory(booleanOption.Category),
				Type:        ports.ChatConfigOptionBoolean,
				Current: ports.ChatConfigOptionValue{
					Boolean: &current,
				},
			})
		}
	}
	return out
}

func normalizeSessionOptions(
	options []acpsdk.SessionConfigOption,
	models *legacySessionModelState,
	modes *acpsdk.SessionModeState,
) []ports.ChatConfigOption {
	out := normalizeConfigOptions(options)
	seen := make(map[string]bool, len(out))
	for _, option := range out {
		seen[option.ID] = true
	}
	if models != nil && !seen["model"] {
		choices := make([]ports.ChatConfigOptionChoice, 0, len(models.Available))
		for _, model := range models.Available {
			choices = append(choices, ports.ChatConfigOptionChoice{
				Value: model.ModelID, Name: model.Name, Description: stringValue(model.Description),
			})
		}
		out = append(out, ports.ChatConfigOption{
			ID: "model", Name: "Model", Category: "model", Type: ports.ChatConfigOptionSelect,
			Current: ports.ChatConfigOptionValue{Select: models.CurrentModelID}, Choices: choices,
		})
	}
	// pi-acp sends its thinking levels both as a config option and as legacy
	// session modes. Shown as a mode, they would sit where permissions go.
	if modes != nil && !seen["mode"] && !modesRepeatAnOption(out, modes) {
		choices := make([]ports.ChatConfigOptionChoice, 0, len(modes.AvailableModes))
		for _, mode := range modes.AvailableModes {
			choices = append(choices, ports.ChatConfigOptionChoice{
				Value: string(mode.Id), Name: mode.Name, Description: stringValue(mode.Description),
			})
		}
		out = append(out, ports.ChatConfigOption{
			ID: "mode", Name: "Mode", Category: "mode", Type: ports.ChatConfigOptionSelect,
			Current: ports.ChatConfigOptionValue{Select: string(modes.CurrentModeId)}, Choices: choices,
		})
	}
	return out
}

// modesRepeatAnOption reports legacy session modes whose ids are exactly the
// choices of a config option the agent already sent.
func modesRepeatAnOption(options []ports.ChatConfigOption, modes *acpsdk.SessionModeState) bool {
	return len(modes.AvailableModes) > 0 && slices.ContainsFunc(options, func(option ports.ChatConfigOption) bool {
		return len(option.Choices) == len(modes.AvailableModes) && !slices.ContainsFunc(modes.AvailableModes, func(mode acpsdk.SessionMode) bool {
			return !choiceOffered(option.Choices, string(mode.Id))
		})
	})
}

func normalizeSelectChoices(options acpsdk.SessionConfigSelectOptions) []ports.ChatConfigOptionChoice {
	if options.Ungrouped != nil {
		out := make([]ports.ChatConfigOptionChoice, 0, len(*options.Ungrouped))
		for _, option := range *options.Ungrouped {
			out = append(out, normalizeChoice(option, "", ""))
		}
		return out
	}
	if options.Grouped == nil {
		return nil
	}
	count := 0
	for _, group := range *options.Grouped {
		count += len(group.Options)
	}
	out := make([]ports.ChatConfigOptionChoice, 0, count)
	for _, group := range *options.Grouped {
		for _, option := range group.Options {
			out = append(out, normalizeChoice(option, string(group.Group), group.Name))
		}
	}
	return out
}

func normalizeChoice(option acpsdk.SessionConfigSelectOption, group, groupName string) ports.ChatConfigOptionChoice {
	return ports.ChatConfigOptionChoice{
		Value:       string(option.Value),
		Name:        option.Name,
		Description: stringValue(option.Description),
		Group:       group,
		GroupName:   groupName,
	}
}

func configCategory(category *acpsdk.SessionConfigOptionCategory) string {
	if category == nil {
		return ""
	}
	return string(*category)
}

func stringValue(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

func choiceOffered(choices []ports.ChatConfigOptionChoice, value string) bool {
	for _, choice := range choices {
		if choice.Value == value {
			return true
		}
	}
	return false
}

// resolveLegacyModelChoice translates a CLI-facing model alias into the exact
// opaque value an ACP agent advertised. Cursor's CLI lists aliases such as
// composer-2.5-fast and gpt-5.5-medium while its legacy ACP selector includes
// those settings as parameters; session/set_model accepts only the latter.
// Exact provider values always win, and an alias is accepted only when it
// identifies one advertised choice unambiguously.
func resolveLegacyModelChoice(choices []ports.ChatConfigOptionChoice, requested string) (string, bool) {
	if choiceOffered(choices, requested) {
		return requested, true
	}

	matched := ""
	for _, choice := range choices {
		aliases, parameterized := parameterizedModelAliases(choice.Value)
		if !parameterized {
			continue
		}
		matches := false
		for _, alias := range aliases {
			if alias == requested {
				matches = true
				break
			}
		}
		if !matches {
			continue
		}
		if matched != "" {
			return "", false
		}
		matched = choice.Value
	}
	return matched, matched != ""
}

func resolveModelChoice(harness domain.AgentHarness, choices []ports.ChatConfigOptionChoice, requested string) (string, bool) {
	if resolved, ok := resolveLegacyModelChoice(choices, requested); ok {
		return resolved, true
	}
	if harness != domain.HarnessHermes {
		return "", false
	}
	// Hermes' session/new offers auto:<model>, the id a composer start stores,
	// but a session/load replaces that row with the provider it resolved to. A
	// stored auto: id that is no longer offered re-resolves through its model.
	if model, auto := strings.CutPrefix(requested, "auto:"); auto && model != "" {
		return resolveProviderPrefixedChoice(choices, model)
	}
	return resolveProviderPrefixedChoice(choices, requested)
}

// resolveProviderPrefixedChoice maps a bare model value onto an advertised
// choice that carries a provider prefix. Hermes advertises ids such as
// auto:anthropic/claude-opus-4.6 and openrouter:anthropic/claude-opus-4.6
// while its CLI-facing configuration names the bare model, so the requested
// value must equal everything after the advertised id's first ':'. Several
// providers may list the same model: a single auto:-prefixed row wins because
// it resolves to the session's current provider, and any other collision stays
// ambiguous rather than guessed.
func resolveProviderPrefixedChoice(choices []ports.ChatConfigOptionChoice, requested string) (string, bool) {
	auto, matched, ambiguous := "", "", false
	for _, choice := range choices {
		provider, model, found := strings.Cut(choice.Value, ":")
		if !found || provider == "" || model == "" || model != requested {
			continue
		}
		if provider == "auto" {
			auto = choice.Value
			continue
		}
		ambiguous = ambiguous || matched != ""
		matched = choice.Value
	}
	if auto != "" {
		return auto, true
	}
	if ambiguous {
		return "", false
	}
	return matched, matched != ""
}

func parameterizedModelAliases(value string) ([]string, bool) {
	open := strings.IndexByte(value, '[')
	if open <= 0 || !strings.HasSuffix(value, "]") {
		return nil, false
	}
	base := value[:open]
	body := value[open+1 : len(value)-1]
	if body == "" {
		if base == "default" {
			return []string{"auto"}, true
		}
		return nil, false
	}
	if strings.HasPrefix(base, "grok-") {
		base = "cursor-" + base
	}
	effort := ""
	fast := false
	fastSet := false
	thinking := false
	thinkingSet := false
	parameterized := false
	params := strings.Split(body, ",")
	for _, param := range params {
		key, raw, found := strings.Cut(strings.TrimSpace(param), "=")
		key = strings.TrimSpace(key)
		raw = strings.TrimSpace(raw)
		if !found || key == "" || raw == "" {
			return nil, false
		}
		switch key {
		case "reasoning", "effort", "reasoning_effort":
			if effort != "" && effort != raw {
				return nil, false
			}
			effort = raw
			parameterized = true
		case "fast":
			parsed := false
			switch raw {
			case "true":
				parsed = true
			case "false":
			default:
				return nil, false
			}
			if fastSet && fast != parsed {
				return nil, false
			}
			fast = parsed
			fastSet = true
			parameterized = true
		case "thinking":
			parsed := false
			switch raw {
			case "true":
				parsed = true
			case "false":
			default:
				return nil, false
			}
			if thinkingSet && thinking != parsed {
				return nil, false
			}
			thinking = parsed
			thinkingSet = true
			parameterized = true
		case "context":
			// Cursor does not include the context window in its CLI alias. If
			// multiple advertised values differ only by context, the caller's
			// ambiguity check still rejects the alias.
			parameterized = true
		default:
			// Never derive an alias while silently discarding a provider-owned
			// semantic parameter. New Cursor parameters must be mapped here
			// deliberately before their opaque values can be selected by alias.
			return nil, false
		}
	}
	if !parameterized {
		return nil, false
	}
	fastSuffix := ""
	if fast {
		fastSuffix = "-fast"
	}
	if !thinking {
		if effort != "" {
			base += "-" + effort
		}
		return []string{base + fastSuffix}, true
	}
	if effort == "" {
		return []string{base + "-thinking" + fastSuffix}, true
	}
	// Cursor has shipped both thinking-effort and effort-thinking alias orders
	// across Claude model families. Both retain the same advertised semantics;
	// the caller still rejects any alias shared by multiple advertised choices.
	return []string{
		base + "-thinking-" + effort + fastSuffix,
		base + "-" + effort + "-thinking" + fastSuffix,
	}, true
}

func cloneConfigOptions(options []ports.ChatConfigOption) []ports.ChatConfigOption {
	out := make([]ports.ChatConfigOption, len(options))
	for i, option := range options {
		out[i] = option
		out[i].Choices = append([]ports.ChatConfigOptionChoice(nil), option.Choices...)
		if option.Current.Boolean != nil {
			current := *option.Current.Boolean
			out[i].Current.Boolean = &current
		}
	}
	return out
}
