package bridgeacp

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	acpsdk "github.com/coder/acp-go-sdk"
	"github.com/google/uuid"

	"github.com/aoagents/agent-orchestrator/backend/internal/adapters/chatdriver/bridgestate"
	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
	aoprocess "github.com/aoagents/agent-orchestrator/backend/internal/process"
	acpdriver "github.com/aoagents/agent-orchestrator/backend/pkg/chatdriver/acp"
)

// ServeConfig starts one bridge process.
type ServeConfig struct {
	Recipe Recipe
	// Provider is the exact executable AO's agent plugin resolved.
	Provider string
	// StateDir holds the bridge's per-session transcripts and private provider state.
	StateDir string
	// Model and Mode are the launch selections; ACP session/set_mode can move Mode afterwards.
	Model string
	Mode  ports.PermissionMode
}

// Serve speaks ACP on in/out until the client disconnects.
func Serve(ctx context.Context, cfg ServeConfig, in io.Reader, out io.Writer) error {
	if cfg.Recipe.Build == nil {
		return errors.New("chat bridge: recipe is required")
	}
	if strings.TrimSpace(cfg.Provider) == "" {
		return errors.New("chat bridge: provider executable is required")
	}
	if strings.TrimSpace(cfg.StateDir) == "" {
		return errors.New("chat bridge: state directory is required")
	}
	if err := os.MkdirAll(cfg.StateDir, 0o700); err != nil {
		return errors.Errorf("chat bridge: create state directory: %w", err)
	}
	agent := newAgent(cfg)
	conn := acpsdk.NewAgentSideConnection(agent, out, in)
	agent.conn = conn
	select {
	case <-conn.Done():
	case <-ctx.Done():
	}
	agent.mu.Lock()
	agent.closing = true
	agent.mu.Unlock()
	agent.cancelAll()
	agent.turns.Wait()
	agent.closeLive()
	return nil
}

// updater is the slice of the ACP connection the bridge writes to; tests substitute a recorder.
type updater interface {
	SessionUpdate(context.Context, acpsdk.SessionNotification) error
}

type agent struct {
	cfg  ServeConfig
	conn updater

	mu       sync.Mutex
	sessions map[acpsdk.SessionId]*session
	// turns lets Serve wait for running turns to save their transcript before it returns; closing refuses new ones.
	turns   sync.WaitGroup
	closing bool
}

type session struct {
	mu      sync.Mutex
	state   sessionState
	cwd     string
	mode    ports.PermissionMode
	model   string
	effort  string
	models  []ports.AgentModelInfo
	cancel  context.CancelFunc
	running bool
	// settled closes once the running turn has stopped its provider.
	settled chan struct{}
	// stopErr is set when the last turn's provider did not confirm it stopped.
	stopErr error
	// live is the session's provider process for Recipe.Live harnesses; closed stops a starting one from attaching.
	live   *liveProcess
	closed bool
}

// sessionState is the durable record behind session/load.
type sessionState struct {
	ID       string `json:"id"`
	Cwd      string `json:"cwd"`
	NativeID string `json:"nativeId,omitempty"`
	StateDir string `json:"-"`
	// NativeModel is the model the provider session was started with.
	NativeModel string `json:"nativeModel,omitempty"`
	// NativeEffort is the reasoning effort the provider session was started with.
	NativeEffort string `json:"nativeEffort,omitempty"`
	// NativeDevice is this computer's device id when the provider session was last seen on a working device.
	NativeDevice string          `json:"nativeDevice,omitempty"`
	Transcript   []transcriptRow `json:"transcript,omitempty"`
}

type transcriptRow struct {
	Role string `json:"role"` // "user" or "agent"
	Text string `json:"text"`
	// ID is the provider's row identity; rows the bridge wrote have none.
	ID string `json:"id,omitempty"`
}

func newAgent(cfg ServeConfig) *agent {
	return &agent{cfg: cfg, sessions: map[acpsdk.SessionId]*session{}}
}

var _ acpsdk.Agent = (*agent)(nil)
var _ acpsdk.AgentLoader = (*agent)(nil)

const (
	providerInterruptGrace = 3 * time.Second
	providerStopTimeout    = 20 * time.Second
)

// errProviderStop reports a cancelled turn whose provider may still be working.
var errProviderStop = errors.New("the provider did not confirm it stopped")

const (
	modeDefault     = "default"
	modeAcceptEdits = "acceptEdits"
	modeAuto        = "auto"
	modeBypass      = "bypassPermissions"
)

// SessionModeID maps AO's permission mode onto the bridge's advertised mode ids.
func SessionModeID(mode ports.PermissionMode) string {
	if mode == "" {
		return ""
	}
	switch ports.NormalizePermissionMode(mode) {
	case ports.PermissionModeAcceptEdits:
		return modeAcceptEdits
	case ports.PermissionModeAuto:
		return modeAuto
	case ports.PermissionModeBypassPermissions:
		return modeBypass
	default:
		return modeDefault
	}
}

func modeFromID(id acpsdk.SessionModeId) (ports.PermissionMode, bool) {
	switch string(id) {
	case modeDefault:
		return ports.PermissionModeDefault, true
	case modeAcceptEdits:
		return ports.PermissionModeAcceptEdits, true
	case modeAuto:
		return ports.PermissionModeAuto, true
	case modeBypass:
		return ports.PermissionModeBypassPermissions, true
	}
	return "", false
}

func (a *agent) modes(current ports.PermissionMode) *acpsdk.SessionModeState {
	return &acpsdk.SessionModeState{
		CurrentModeId: acpsdk.SessionModeId(firstNonEmpty(SessionModeID(current), modeDefault)),
		AvailableModes: []acpsdk.SessionMode{
			{Id: modeDefault, Name: "Default"},
			{Id: modeAcceptEdits, Name: "Accept edits"},
			{Id: modeAuto, Name: "Auto"},
			{Id: modeBypass, Name: "Bypass permissions"},
		},
	}
}

func (a *agent) Initialize(context.Context, acpsdk.InitializeRequest) (acpsdk.InitializeResponse, error) {
	return acpsdk.InitializeResponse{
		ProtocolVersion: acpsdk.ProtocolVersionNumber,
		AgentCapabilities: acpsdk.AgentCapabilities{
			LoadSession: true,
			SessionCapabilities: acpsdk.SessionCapabilities{
				Close: &acpsdk.SessionCloseCapabilities{},
			},
		},
		AgentInfo: &acpsdk.Implementation{
			Name:    "ao-chat-bridge-" + string(a.cfg.Recipe.Harness),
			Title:   ptr("Orchestrator headless Chat bridge"),
			Version: "1",
		},
	}, nil
}

func (a *agent) Authenticate(context.Context, acpsdk.AuthenticateRequest) (acpsdk.AuthenticateResponse, error) {
	return acpsdk.AuthenticateResponse{}, nil
}

func (a *agent) Logout(context.Context, acpsdk.LogoutRequest) (acpsdk.LogoutResponse, error) {
	return acpsdk.LogoutResponse{}, nil
}

// NewSession ignores params.McpServers, as LoadSession does: no recipe passes
// AO's tool server or the project's connectors to the provider CLI yet (see
// "Bridge limitations" in docs/harnesses/acp-bindings.md).
func (a *agent) NewSession(ctx context.Context, params acpsdk.NewSessionRequest) (acpsdk.NewSessionResponse, error) {
	id := uuid.NewString()
	s := &session{state: sessionState{ID: id, Cwd: params.Cwd}, cwd: params.Cwd, mode: a.cfg.Mode, model: a.cfg.Model, models: a.listModels(ctx)}
	if err := a.save(s); err != nil {
		return acpsdk.NewSessionResponse{}, err
	}
	a.mu.Lock()
	a.sessions[acpsdk.SessionId(id)] = s
	a.mu.Unlock()
	return acpsdk.NewSessionResponse{SessionId: acpsdk.SessionId(id), Modes: a.modes(s.mode), ConfigOptions: s.configOptions()}, nil
}

func (a *agent) LoadSession(ctx context.Context, params acpsdk.LoadSessionRequest) (acpsdk.LoadSessionResponse, error) {
	state, err := a.load(string(params.SessionId))
	if err != nil {
		return acpsdk.LoadSessionResponse{}, err
	}
	cwd := params.Cwd
	if cwd == "" {
		cwd = state.Cwd
	}
	models := a.listModels(ctx)
	a.mu.Lock()
	s := a.sessions[params.SessionId]
	if s == nil {
		// A reload of a session this process already serves keeps its object, so a running turn's save is not overwritten.
		model := firstNonEmpty(a.cfg.Model, state.NativeModel)
		if a.cfg.Recipe.Harness == domain.HarnessPerplexity && state.NativeID != "" {
			model = state.NativeModel
		}
		s = &session{state: state, cwd: cwd, mode: a.cfg.Mode, model: model, effort: state.NativeEffort, models: models}
		a.sessions[params.SessionId] = s
	}
	a.mu.Unlock()
	s.mu.Lock()
	state = s.state
	mode := s.mode
	options := s.configOptions()
	s.mu.Unlock()
	for i, row := range state.Transcript {
		update := acpsdk.UpdateAgentMessageText(row.Text)
		if row.Role == "user" {
			update = acpsdk.UpdateUserMessageText(row.Text)
		} else if i > 0 && state.Transcript[i-1].Role != "user" {
			// The history reader joins replies without an ID. A turn's first reply stays unnamed, so replies already in Chat keep their ID.
			update.AgentMessageChunk.MessageId = ptr("reply-" + strconv.Itoa(i))
		}
		if err := a.conn.SessionUpdate(ctx, acpsdk.SessionNotification{SessionId: params.SessionId, Update: update}); err != nil {
			return acpsdk.LoadSessionResponse{}, err
		}
	}
	return acpsdk.LoadSessionResponse{Modes: a.modes(mode), ConfigOptions: options}, nil
}

func (a *agent) ResumeSession(context.Context, acpsdk.ResumeSessionRequest) (acpsdk.ResumeSessionResponse, error) {
	return acpsdk.ResumeSessionResponse{}, acpsdk.NewMethodNotFound("session/resume")
}

func (a *agent) ListSessions(context.Context, acpsdk.ListSessionsRequest) (acpsdk.ListSessionsResponse, error) {
	return acpsdk.ListSessionsResponse{}, nil
}

func (a *agent) CloseSession(ctx context.Context, params acpsdk.CloseSessionRequest) (acpsdk.CloseSessionResponse, error) {
	a.mu.Lock()
	s := a.sessions[params.SessionId]
	delete(a.sessions, params.SessionId)
	a.mu.Unlock()
	if s != nil {
		s.mu.Lock()
		s.closed = true
		settled := s.settled
		s.mu.Unlock()
		s.stop()
		if a.cfg.Recipe.Stop != nil && settled != nil {
			select {
			case <-settled:
			case <-ctx.Done():
				return acpsdk.CloseSessionResponse{}, ctx.Err()
			}
			s.mu.Lock()
			stopErr := s.stopErr
			s.mu.Unlock()
			if stopErr != nil {
				return acpsdk.CloseSessionResponse{}, stopUnconfirmed(stopErr)
			}
		}
		s.closeLive()
	}
	return acpsdk.CloseSessionResponse{}, nil
}

func stopUnconfirmed(err error) error {
	return acpsdk.NewInternalError(map[string]any{"error": err.Error(), "details": acpdriver.StopUnconfirmedDetail})
}

func (a *agent) SetSessionMode(_ context.Context, params acpsdk.SetSessionModeRequest) (acpsdk.SetSessionModeResponse, error) {
	mode, ok := modeFromID(params.ModeId)
	if !ok {
		return acpsdk.SetSessionModeResponse{}, acpsdk.NewInvalidParams(map[string]any{"modeId": params.ModeId})
	}
	s, err := a.session(params.SessionId)
	if err != nil {
		return acpsdk.SetSessionModeResponse{}, err
	}
	s.mu.Lock()
	s.mode = mode
	s.mu.Unlock()
	return acpsdk.SetSessionModeResponse{}, nil
}

func (a *agent) SetSessionConfigOption(_ context.Context, params acpsdk.SetSessionConfigOptionRequest) (acpsdk.SetSessionConfigOptionResponse, error) {
	if a.cfg.Recipe.Models == nil {
		return acpsdk.SetSessionConfigOptionResponse{}, acpsdk.NewMethodNotFound("session/set_config_option")
	}
	if params.ValueId == nil {
		return acpsdk.SetSessionConfigOptionResponse{}, acpsdk.NewInvalidParams(map[string]any{"error": "a value is required"})
	}
	s, err := a.session(params.ValueId.SessionId)
	if err != nil {
		return acpsdk.SetSessionConfigOptionResponse{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	value := string(params.ValueId.Value)
	known := len(s.models) > 0
	switch params.ValueId.ConfigId {
	case modelOptionID:
		if _, listed := s.modelInfo(value); known && !listed {
			return acpsdk.SetSessionConfigOptionResponse{}, acpsdk.NewInvalidParams(map[string]any{"value": value})
		}
		s.model = value
	case effortOptionID:
		info, _ := s.modelInfo(s.currentModel())
		if known && !slices.Contains(info.Efforts, value) {
			return acpsdk.SetSessionConfigOptionResponse{}, acpsdk.NewInvalidParams(map[string]any{"value": value})
		}
		s.model, s.effort = s.currentModel(), value
	default:
		return acpsdk.SetSessionConfigOptionResponse{}, acpsdk.NewInvalidParams(map[string]any{"configId": params.ValueId.ConfigId})
	}
	return acpsdk.SetSessionConfigOptionResponse{ConfigOptions: s.configOptions()}, nil
}

const (
	modelOptionID  = "model"
	effortOptionID = "effort"
)

// listModels returns nothing when the provider cannot list them: the Chat still works on its launch model.
func (a *agent) listModels(ctx context.Context) []ports.AgentModelInfo {
	if a.cfg.Recipe.Models == nil {
		return nil
	}
	models, err := a.cfg.Recipe.Models(ctx, a.cfg.Provider)
	if err != nil {
		return nil
	}
	return models
}

func (s *session) modelInfo(id string) (ports.AgentModelInfo, bool) {
	i := slices.IndexFunc(s.models, func(item ports.AgentModelInfo) bool { return item.ID == id })
	if i < 0 {
		return ports.AgentModelInfo{}, false
	}
	return s.models[i], true
}

// currentModel is the model the menu shows: the chosen one, else the provider's default.
func (s *session) currentModel() string {
	if s.model != "" || len(s.models) == 0 {
		return s.model
	}
	if i := slices.IndexFunc(s.models, func(item ports.AgentModelInfo) bool { return item.IsDefault }); i >= 0 {
		return s.models[i].ID
	}
	return s.models[0].ID
}

// turnEffort is the effort the menu shows, so the turn runs on exactly that. A model without efforts takes none.
func (s *session) turnEffort() string {
	info, listed := s.modelInfo(s.currentModel())
	switch {
	case !listed || slices.Contains(info.Efforts, s.effort):
		return s.effort
	case len(info.Efforts) == 0:
		return ""
	}
	return defaultEffort(info)
}

func defaultEffort(info ports.AgentModelInfo) string {
	if len(info.Efforts) == 0 {
		return ""
	}
	return firstNonEmpty(info.DefaultEffort, info.Efforts[0])
}

// nativeEffort treats a provider session started without an effort as running on its model's default.
func (s *session) nativeEffort() string {
	if s.state.NativeEffort != "" {
		return s.state.NativeEffort
	}
	info, _ := s.modelInfo(s.state.NativeModel)
	return defaultEffort(info)
}

func (s *session) configOptions() []acpsdk.SessionConfigOption {
	options := []acpsdk.SessionConfigOption{}
	if len(s.models) == 0 {
		return options
	}
	models := make(acpsdk.SessionConfigSelectOptionsUngrouped, 0, len(s.models))
	for _, model := range s.models {
		models = append(models, acpsdk.SessionConfigSelectOption{Value: acpsdk.SessionConfigValueId(model.ID), Name: firstNonEmpty(model.Label, model.ID)})
	}
	options = append(options, selectOption(modelOptionID, "Model", acpsdk.SessionConfigOptionCategoryModel, s.currentModel(), models))
	info, _ := s.modelInfo(s.currentModel())
	if len(info.Efforts) > 0 {
		efforts := make(acpsdk.SessionConfigSelectOptionsUngrouped, 0, len(info.Efforts))
		for _, effort := range info.Efforts {
			efforts = append(efforts, acpsdk.SessionConfigSelectOption{Value: acpsdk.SessionConfigValueId(effort), Name: effortName(effort)})
		}
		options = append(options, selectOption(effortOptionID, "Effort", acpsdk.SessionConfigOptionCategoryThoughtLevel, s.turnEffort(), efforts))
	}
	return options
}

func effortName(effort string) string {
	if effort == "" {
		return effort
	}
	if effort == "xhigh" {
		return "Extra high"
	}
	return strings.ToUpper(effort[:1]) + effort[1:]
}

func selectOption(id acpsdk.SessionConfigId, name string, category acpsdk.SessionConfigOptionCategory, current string, choices acpsdk.SessionConfigSelectOptionsUngrouped) acpsdk.SessionConfigOption {
	return acpsdk.SessionConfigOption{Select: &acpsdk.SessionConfigOptionSelect{
		Id: id, Name: name, Type: "select", Category: ptr(category),
		CurrentValue: acpsdk.SessionConfigValueId(current), Options: acpsdk.SessionConfigSelectOptions{Ungrouped: &choices},
	}}
}

func (a *agent) Cancel(_ context.Context, params acpsdk.CancelNotification) error {
	if s, err := a.session(params.SessionId); err == nil {
		s.stop()
	}
	return nil
}

func (a *agent) Prompt(ctx context.Context, params acpsdk.PromptRequest) (acpsdk.PromptResponse, error) {
	s, err := a.session(params.SessionId)
	if err != nil {
		return acpsdk.PromptResponse{}, err
	}
	text := promptText(params.Prompt)
	if strings.TrimSpace(text) == "" {
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
	}
	a.mu.Lock()
	if a.closing {
		a.mu.Unlock()
		return acpsdk.PromptResponse{}, acpsdk.NewInternalError(map[string]any{"error": "the Chat bridge is shutting down"})
	}
	a.turns.Add(1)
	a.mu.Unlock()
	defer a.turns.Done()
	turnCtx, cancel := context.WithCancel(ctx)
	s.mu.Lock()
	if s.running {
		s.mu.Unlock()
		cancel()
		return acpsdk.PromptResponse{}, acpsdk.NewInvalidRequest(map[string]any{"error": "a turn is already running"})
	}
	s.running = true
	settled := make(chan struct{})
	s.settled = settled
	s.cancel = cancel
	turn := a.newTurn(s, text)
	s.mu.Unlock()
	// Serve sets closing before it cancels running turns, so a turn admitted just before shutdown either has its
	// cancel registered in time for cancelAll or sees closing here.
	a.mu.Lock()
	closing := a.closing
	a.mu.Unlock()
	if closing {
		cancel()
	}
	defer func() {
		cancel()
		s.mu.Lock()
		s.running = false
		s.cancel = nil
		s.mu.Unlock()
		close(settled)
	}()

	if a.cfg.Recipe.Device != nil {
		turn.Device = a.cfg.Recipe.Device(turnCtx, a.cfg.Provider, turn)
	}
	sink := &notifySink{ctx: turnCtx, conn: a.conn, sessionID: params.SessionId}
	var runErr error
	if a.cfg.Recipe.Live {
		runErr = a.runLive(turnCtx, s, turn, sink)
	} else {
		runErr = a.run(turnCtx, turn, sink)
	}
	succeeded := runErr == nil && sink.failure == ""

	s.mu.Lock()
	s.stopErr = nil
	if errors.Is(runErr, errProviderStop) {
		s.stopErr = runErr
	}
	s.state.Transcript = append(s.state.Transcript, transcriptRow{Role: "user", Text: text})
	if reply := sink.reply.String(); reply != "" {
		s.state.Transcript = append(s.state.Transcript, transcriptRow{Role: "agent", Text: reply})
	}
	if sink.nativeID != "" {
		s.state.NativeID = sink.nativeID
	} else if sink.mintedID != "" && (succeeded || (a.cfg.Recipe.Exists != nil && a.cfg.Recipe.Exists(turn, sink.mintedID))) {
		s.state.NativeID = sink.mintedID
	}
	if s.state.NativeID != turn.NativeID {
		s.state.NativeModel, s.state.NativeEffort = turn.Model, turn.Effort
	}
	if turn.Device != "" && (sink.deviceReached || (succeeded && turn.NativeID == "")) {
		s.state.NativeDevice = turn.Device
	}
	saveErr := a.save(s)
	s.mu.Unlock()

	if turnCtx.Err() != nil && ctx.Err() == nil && !errors.Is(runErr, errProviderStop) {
		return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonCancelled}, nil
	}
	if errors.Is(runErr, errProviderStop) {
		return acpsdk.PromptResponse{}, stopUnconfirmed(runErr)
	}
	if runErr != nil {
		return acpsdk.PromptResponse{}, acpsdk.NewInternalError(map[string]any{"error": runErr.Error()})
	}
	if sink.failure != "" {
		return acpsdk.PromptResponse{}, acpsdk.NewInternalError(map[string]any{"error": sink.failure})
	}
	if saveErr != nil {
		return acpsdk.PromptResponse{}, acpsdk.NewInternalError(map[string]any{"error": saveErr.Error()})
	}
	return acpsdk.PromptResponse{StopReason: acpsdk.StopReasonEndTurn}, nil
}

func (a *agent) newTurn(s *session, text string) Turn {
	turn := Turn{
		Prompt: text, NativeID: s.state.NativeID, NativeModel: s.state.NativeModel, NativeEffort: s.nativeEffort(),
		NativeDevice: s.state.NativeDevice,
		Model:        s.model, Effort: s.turnEffort(), Mode: s.mode,
		Cwd: s.cwd, StateDir: a.sessionStateDir(s.state), Env: environMap(),
	}
	turn.PromptFile = filepath.Join(turn.StateDir, "prompt.md")
	return turn
}

// run executes one provider process and streams its output to sink.
func (a *agent) run(ctx context.Context, turn Turn, sink *notifySink) error {
	if err := os.MkdirAll(turn.StateDir, 0o700); err != nil {
		return errors.Errorf("create bridge session directory: %w", err)
	}
	if err := os.WriteFile(turn.PromptFile, []byte(turn.Prompt), 0o600); err != nil {
		return errors.Errorf("write bridge prompt: %w", err)
	}
	defer func() { _ = os.Remove(turn.PromptFile) }()
	invocation, err := a.cfg.Recipe.Build(turn)
	if err != nil {
		return err
	}
	browserID, spec, err := a.prepareReplyBrowser(ctx, turn, &invocation)
	if err != nil {
		return err
	}
	if spec != "" {
		defer func() { _ = os.Remove(spec) }()
	}
	return a.runProvider(ctx, turn, sink, invocation, browserID)
}

func (a *agent) runProvider(ctx context.Context, turn Turn, sink *notifySink, invocation Invocation, browserID string) error {
	// A minted id is only adopted after the turn succeeds; a failed first turn may never create it.
	sink.mintedID = invocation.NativeID
	procCtx, stopProc := context.WithCancel(ctx)
	defer stopProc()
	cmd := aoprocess.CommandContext(procCtx, a.cfg.Provider, invocation.Args...)
	aoprocess.ConfigureTreeCancellation(cmd)
	cmd.Dir = turn.Cwd
	cmd.Env = mergeEnv(os.Environ(), invocation.Env)
	if invocation.Stdin != "" {
		cmd.Stdin = strings.NewReader(invocation.Stdin)
	}
	var stderr bytes.Buffer
	cmd.Stderr = &limitedWriter{w: &stderr, n: 64 << 10}
	// A process the provider leaves behind can hold inherited output pipes open after the provider exits. stdout
	// is an os.Pipe AO owns, so the turn settles outputGrace after exit instead of waiting for that process.
	cmd.WaitDelay = outputGrace
	if a.cfg.Recipe.Stop != nil {
		aoprocess.InterruptOnCancel(cmd, providerInterruptGrace)
	}
	stdout, stdoutWriter, err := os.Pipe()
	if err != nil {
		return err
	}
	defer func() { _ = stdout.Close() }()
	cmd.Stdout = stdoutWriter
	var before any
	if a.cfg.Recipe.Snapshot != nil {
		before = a.cfg.Recipe.Snapshot(turn)
	}
	startErr := cmd.Start()
	_ = stdoutWriter.Close()
	if startErr != nil {
		return errors.Errorf("start %s: %w", filepath.Base(a.cfg.Provider), startErr)
	}
	var raw bytes.Buffer
	var requested map[string]any
	parsed := make(chan error, 1)
	go func() {
		var err error
		if a.cfg.Recipe.Reply != nil {
			_, err = io.Copy(&limitedWriter{w: &raw, n: maxLine}, stdout)
		} else if browserID != "" && a.cfg.Recipe.Format == FormatPerplexityEvents {
			requested, err = parsePerplexity(stdout, sink, browserID)
		} else {
			err = Parse(stdout, a.cfg.Recipe.Format, sink)
		}
		if err != nil {
			stopProc()
		}
		_, _ = io.Copy(io.Discard, stdout)
		parsed <- err
	}()
	waitErr := cmd.Wait()
	if errors.Is(waitErr, exec.ErrWaitDelay) {
		waitErr = nil // the provider exited cleanly; only a leftover process still held stderr
	}
	var exit *exec.ExitError
	if code := a.cfg.Recipe.QuestionExitCode; code != 0 && errors.As(waitErr, &exit) && exit.ExitCode() == code {
		waitErr = nil
	}
	var parseErr error
	select {
	case parseErr = <-parsed:
	case <-time.After(outputGrace):
		// Everything the provider wrote before exiting has been read by now; only a leftover process keeps the pipe open.
		_ = stdout.Close()
		<-parsed
	}
	if ctx.Err() != nil {
		if id := firstNonEmpty(sink.nativeID, turn.NativeID); a.cfg.Recipe.Stop != nil && id != "" {
			stopCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), providerStopTimeout)
			defer cancel()
			if err := a.cfg.Recipe.Stop(stopCtx, a.cfg.Provider, id, turn.Cwd); err != nil {
				return errors.Errorf("%w: %w", errProviderStop, err)
			}
		}
		return ctx.Err()
	}
	if parseErr != nil {
		return errors.Errorf("read %s output: %w", filepath.Base(a.cfg.Provider), parseErr)
	}
	if waitErr != nil && sink.failure == "" {
		detail := strings.TrimSpace(stderr.String())
		if detail == "" {
			detail = waitErr.Error()
		}
		return errors.Errorf("%s exited with an error: %s", filepath.Base(a.cfg.Provider), lastLines(detail, 20))
	}
	if sink.nativeID == "" && a.cfg.Recipe.Discover != nil && waitErr == nil {
		if id := a.cfg.Recipe.Discover(turn, before); id != "" {
			sink.NativeSession(id)
		}
	}
	if requested != nil && exit == nil && sink.failure == "" {
		return a.runReplyBrowser(turn, sink, browserID, requested)
	}
	if a.cfg.Recipe.Reply != nil {
		reply := a.cfg.Recipe.Reply(turn, before)
		if args := replyBrowserArgs(browserID, reply); args != nil {
			return a.runReplyBrowser(turn, sink, browserID, args)
		}
		if reply == "" {
			reply = strings.TrimSpace(raw.String())
		}
		sink.Text(reply)
	}
	return nil
}

func (a *agent) session(id acpsdk.SessionId) (*session, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	s := a.sessions[id]
	if s == nil {
		return nil, resourceNotFound(string(id))
	}
	return s, nil
}

func (a *agent) cancelAll() {
	a.mu.Lock()
	sessions := make([]*session, 0, len(a.sessions))
	for _, s := range a.sessions {
		sessions = append(sessions, s)
	}
	a.mu.Unlock()
	for _, s := range sessions {
		s.stop()
	}
}

func (s *session) closeLive() {
	s.mu.Lock()
	p := s.live
	s.live = nil
	s.mu.Unlock()
	if p != nil {
		p.close()
	}
}

func (a *agent) closeLive() {
	a.mu.Lock()
	sessions := make([]*session, 0, len(a.sessions))
	for _, s := range a.sessions {
		sessions = append(sessions, s)
	}
	a.mu.Unlock()
	for _, s := range sessions {
		s.closeLive()
	}
}

func (s *session) stop() {
	s.mu.Lock()
	cancel := s.cancel
	s.mu.Unlock()
	if cancel != nil {
		cancel()
	}
}

func (a *agent) sessionDir(id string) string {
	dir, ok := bridgestate.SessionDir(a.cfg.StateDir, id)
	if !ok {
		return filepath.Join(a.cfg.StateDir, "sessions", "invalid")
	}
	return dir
}

func (a *agent) sessionStateDir(state sessionState) string {
	if state.StateDir != "" {
		return state.StateDir
	}
	return a.sessionDir(state.ID)
}

func (a *agent) statePath(id string) string {
	return filepath.Join(a.sessionDir(id), "session.json")
}

func (a *agent) save(s *session) error {
	dir := a.sessionStateDir(s.state)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return errors.Errorf("create bridge session directory: %w", err)
	}
	data, err := json.MarshalIndent(s.state, "", "  ")
	if err != nil {
		return err
	}
	path := filepath.Join(dir, "session.json")
	temp := path + ".tmp"
	if err := os.WriteFile(temp, data, 0o600); err != nil {
		return errors.Errorf("write bridge session: %w", err)
	}
	return os.Rename(temp, path)
}

func (a *agent) load(id string) (sessionState, error) {
	if id == "" || strings.ContainsAny(id, `/\`) || id == "." || id == ".." {
		return sessionState{}, resourceNotFound(id)
	}
	data, err := os.ReadFile(a.statePath(id))
	stateDir := a.sessionDir(id)
	if os.IsNotExist(err) {
		data, stateDir, err = a.loadLegacyState(id)
	}
	if err != nil {
		if os.IsNotExist(err) {
			return sessionState{}, resourceNotFound(id)
		}
		return sessionState{}, err
	}
	var state sessionState
	if err := json.Unmarshal(data, &state); err != nil {
		return sessionState{}, errors.Errorf("read bridge session %s: %w", id, err)
	}
	if state.ID != id {
		return sessionState{}, resourceNotFound(id)
	}
	state.StateDir = stateDir
	return state, nil
}

func (a *agent) loadLegacyState(id string) ([]byte, string, error) {
	sessionsDir := filepath.Join(a.cfg.StateDir, "sessions")
	entries, err := os.ReadDir(sessionsDir)
	if err != nil {
		return nil, "", err
	}
	for _, entry := range entries {
		if entry.Name() == id && entry.IsDir() {
			dir := filepath.Join(sessionsDir, entry.Name())
			data, err := os.ReadFile(filepath.Join(dir, "session.json"))
			return data, dir, err
		}
	}
	return nil, "", os.ErrNotExist
}

// promptText flattens an ACP prompt into the text a headless CLI accepts.
func promptText(blocks []acpsdk.ContentBlock) string {
	var parts []string
	for _, block := range blocks {
		switch {
		case block.Text != nil:
			parts = append(parts, block.Text.Text)
		case block.ResourceLink != nil:
			parts = append(parts, "@"+resourcePath(block.ResourceLink.Uri))
		case block.Resource != nil && block.Resource.Resource.TextResourceContents != nil:
			resource := block.Resource.Resource.TextResourceContents
			parts = append(parts, "<file uri=\""+resource.Uri+"\">\n"+resource.Text+"\n</file>")
		}
	}
	return strings.Join(parts, "\n\n")
}

// notifySink forwards parsed provider output to the ACP client.
type notifySink struct {
	ctx       context.Context
	conn      updater
	sessionID acpsdk.SessionId
	reply     strings.Builder
	nativeID  string
	mintedID  string
	failure   string
	commands  map[string]bool

	deviceReached bool
}

func (n *notifySink) send(update acpsdk.SessionUpdate) {
	_ = n.conn.SessionUpdate(n.ctx, acpsdk.SessionNotification{SessionId: n.sessionID, Update: update})
}

func (n *notifySink) Text(text string) {
	if text == "" {
		return
	}
	n.reply.WriteString(text)
	n.send(acpsdk.UpdateAgentMessageText(text))
}

func (n *notifySink) Thought(text string) {
	if text == "" {
		return
	}
	n.send(acpsdk.UpdateAgentThoughtText(text))
}

func (n *notifySink) ToolStarted(id, title string, input any) {
	kind := toolKind(title)
	if args, ok := input.(map[string]any); ok && stringField(args, "command") != "" {
		kind = acpsdk.ToolKindExecute
	}
	if kind == acpsdk.ToolKindExecute {
		if n.commands == nil {
			n.commands = map[string]bool{}
		}
		n.commands[id] = true
	}
	opts := []acpsdk.ToolCallStartOpt{acpsdk.WithStartStatus(acpsdk.ToolCallStatusInProgress), acpsdk.WithStartKind(kind)}
	if input != nil {
		opts = append(opts, acpsdk.WithStartRawInput(input))
	}
	n.send(acpsdk.StartToolCall(acpsdk.ToolCallId(id), title, opts...))
}

func (n *notifySink) ToolRetitled(id, title string) {
	n.send(acpsdk.UpdateToolCall(acpsdk.ToolCallId(id), acpsdk.WithUpdateTitle(title)))
}

func (n *notifySink) ToolFinished(id, output string, failed bool, images ...toolImage) {
	status := acpsdk.ToolCallStatusCompleted
	if failed {
		status = acpsdk.ToolCallStatusFailed
	}
	opts := []acpsdk.ToolCallUpdateOpt{acpsdk.WithUpdateStatus(status)}
	var content []acpsdk.ToolCallContent
	if output != "" && n.commands[id] {
		// Chat shows a command's output only from rawOutput.
		opts = append(opts, acpsdk.WithUpdateRawOutput(output))
	} else if output != "" {
		content = append(content, acpsdk.ToolContent(acpsdk.TextBlock(output)))
	}
	for _, img := range images {
		content = append(content, acpsdk.ToolContent(acpsdk.ImageBlock(img.data, img.mimeType)))
	}
	if len(content) > 0 {
		opts = append(opts, acpsdk.WithUpdateContent(content))
	}
	n.send(acpsdk.UpdateToolCall(acpsdk.ToolCallId(id), opts...))
}

func (n *notifySink) NativeSession(id string) {
	if id = strings.TrimSpace(id); id != "" {
		n.nativeID = id
	}
}

func (n *notifySink) DeviceReached() { n.deviceReached = true }

func (n *notifySink) Failed(message string) {
	if n.failure == "" {
		n.failure = message
	}
}

func toolKind(title string) acpsdk.ToolKind {
	lower := strings.ToLower(title)
	switch {
	case strings.Contains(lower, "bash") || strings.Contains(lower, "shell") || strings.Contains(lower, "exec") || strings.Contains(lower, "command") || strings.Contains(lower, "terminal"):
		return acpsdk.ToolKindExecute
	case strings.Contains(lower, "edit") || strings.Contains(lower, "write") || strings.Contains(lower, "patch") || strings.Contains(lower, "create"):
		return acpsdk.ToolKindEdit
	case strings.Contains(lower, "read") || strings.Contains(lower, "view") || strings.Contains(lower, "cat"):
		return acpsdk.ToolKindRead
	case strings.Contains(lower, "grep") || strings.Contains(lower, "search") || strings.Contains(lower, "glob") || strings.Contains(lower, "find") || strings.Contains(lower, "list"):
		return acpsdk.ToolKindSearch
	case strings.Contains(lower, "fetch") || strings.Contains(lower, "web"):
		return acpsdk.ToolKindFetch
	default:
		return acpsdk.ToolKindOther
	}
}

func environMap() map[string]string {
	env := map[string]string{}
	for _, entry := range os.Environ() {
		if key, value, ok := strings.Cut(entry, "="); ok {
			env[key] = value
		}
	}
	return env
}

func mergeEnv(base []string, overlay map[string]string) []string {
	if len(overlay) == 0 {
		return base
	}
	out := make([]string, 0, len(base)+len(overlay))
	for _, entry := range base {
		key, _, _ := strings.Cut(entry, "=")
		if _, replaced := overlay[key]; replaced {
			continue
		}
		out = append(out, entry)
	}
	for key, value := range overlay {
		out = append(out, key+"="+value)
	}
	return out
}

func lastLines(text string, n int) string {
	lines := strings.Split(text, "\n")
	if len(lines) > n {
		lines = lines[len(lines)-n:]
	}
	return strings.Join(lines, "\n")
}

type limitedWriter struct {
	w io.Writer
	n int
}

func (l *limitedWriter) Write(p []byte) (int, error) {
	written := len(p)
	if l.n <= 0 {
		return written, nil
	}
	if len(p) > l.n {
		p = p[:l.n]
	}
	l.n -= len(p)
	_, err := l.w.Write(p)
	return written, err
}

func ptr[T any](v T) *T { return &v }

// outputGrace is how long a turn waits for output pipes after the provider exits.
const outputGrace = 2 * time.Second

// resourceNotFound is ACP's -32002 "Resource not found", which AO's client reads as a missing session.
func resourceNotFound(id string) *acpsdk.RequestError {
	return &acpsdk.RequestError{Code: -32002, Message: "Resource not found", Data: map[string]any{"uri": id}}
}

// resourcePath turns a file:// URI into a local path, decoding escapes such as %20.
func resourcePath(uri string) string {
	parsed, err := url.Parse(uri)
	if err != nil || parsed.Scheme != "file" {
		return strings.TrimPrefix(uri, "file://")
	}
	path := parsed.Path
	if host := parsed.Host; host != "" && !strings.EqualFold(host, "localhost") {
		return filepath.FromSlash("//" + host + path) // file://server/share/x is a network path
	}
	if len(path) >= 3 && path[0] == '/' && path[2] == ':' {
		path = path[1:] // file:///C:/x on Windows
	}
	return filepath.FromSlash(path)
}
