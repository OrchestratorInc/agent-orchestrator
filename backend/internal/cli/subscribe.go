package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/spf13/cobra"
)

type subscriptionAPIRequest struct {
	Connector       string   `json:"connector"`
	Query           string   `json:"query"`
	Changes         []string `json:"changes,omitempty"`
	IntervalSeconds int64    `json:"intervalSeconds,omitempty"`
}

type subscriptionAPIResponse struct {
	ID                  string     `json:"id"`
	Connector           string     `json:"connector"`
	TargetKind          string     `json:"targetKind"`
	Target              string     `json:"target"`
	Changes             []string   `json:"changes"`
	PollIntervalSeconds int64      `json:"pollIntervalSeconds,omitempty"`
	Status              string     `json:"status"`
	ItemCount           int        `json:"itemCount"`
	LastPolledAt        *time.Time `json:"lastPolledAt,omitempty"`
	LastError           string     `json:"lastError,omitempty"`
	CreatedBy           string     `json:"createdBy,omitempty"`
	CreatedBySessionID  string     `json:"createdBySessionId,omitempty"`
	ObjectiveID         string     `json:"objectiveId,omitempty"`
	CreatedAt           time.Time  `json:"createdAt"`
	ClosedAt            *time.Time `json:"closedAt,omitempty"`
}

type subscriptionItemAPIResponse struct {
	Subject string `json:"subject"`
	Ref     string `json:"ref"`
	Title   string `json:"title,omitempty"`
	URL     string `json:"url,omitempty"`
}

type createSubscriptionAPIResponse struct {
	subscriptionAPIResponse
	Items    []subscriptionItemAPIResponse `json:"items"`
	Existing bool                          `json:"existing"`
}

type subscriptionListAPIResponse struct {
	Subscriptions []subscriptionAPIResponse `json:"subscriptions"`
}

type connectorKindAPIResponse struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	AboutUser   bool   `json:"aboutUser,omitempty"`
	Wake        bool   `json:"wake,omitempty"`
}

type connectorActionAPIResponse struct {
	Name        string `json:"name"`
	Description string `json:"description"`
	Risk        string `json:"risk"`
}

type connectorAPIResponse struct {
	Name          string                       `json:"name"`
	DisplayName   string                       `json:"displayName"`
	SubjectFormat string                       `json:"subjectFormat"`
	QueryHelp     string                       `json:"queryHelp"`
	Kinds         []connectorKindAPIResponse   `json:"kinds"`
	Actions       []connectorActionAPIResponse `json:"actions"`
	Available     bool                         `json:"available"`
	Problem       string                       `json:"problem,omitempty"`
}

type connectorListAPIResponse struct {
	Connectors []connectorAPIResponse `json:"connectors"`
}

func newSubscribeCommand(ctx *commandContext) *cobra.Command {
	var subJSON bool
	var subQuery, subChanges string
	var subInterval time.Duration
	cmd := &cobra.Command{
		Use:   "subscribe <connector> --query <query>",
		Short: "Keep track of changes in an outside tool through a connector (Orchestrator V2 orchestrators)",
		Long: "Run ao subscribe connectors first to see the connectors, what their queries look like, their event kinds and actions.\n" +
			"Creating a subscription prints the items it covers now. They are the baseline and are not news: only later changes reach you.\n" +
			"--changes limits the event kinds you hear about (default all). Connectors here are not MCP servers (ao connector).",
		Example: `  ao subscribe connectors
  ao subscribe github --query "is:pr is:open review-requested:@me"
  ao subscribe github --query owner/repo#412 --changes commits_pushed,thread_resolved`,
		Args: usageArgs(cobra.MaximumNArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			if len(args) == 0 {
				return usageError{errors.New("usage: ao subscribe <connector> --query <query>; ao subscribe connectors lists the connectors")}
			}
			req, err := subscriptionRequest(args[0], subQuery, subChanges, subInterval)
			if err != nil {
				return err
			}
			return ctx.subscriptionCreate(cmd.Context(), cmd.OutOrStdout(), req, subJSON)
		},
	}
	cmd.Flags().StringVar(&subQuery, "query", "", "What to keep track of, in the connector's query language: a set of items or one item")
	cmd.Flags().StringVar(&subChanges, "changes", "", "Event kinds to hear about, comma-separated (default all)")
	cmd.Flags().DurationVar(&subInterval, "interval", 0, "How often to check, such as 5m, for connectors that poll (default and minimum come from the orchestrator settings)")
	ctx.bindJSON(cmd, &subJSON)

	var connJSON bool
	connectors := &cobra.Command{
		Use:   "connectors",
		Short: "List the connectors you can subscribe with, their event kinds and actions",
		Args:  usageArgs(cobra.NoArgs),
		RunE: func(cmd *cobra.Command, _ []string) error {
			return ctx.subscriptionConnectors(cmd.Context(), cmd.OutOrStdout(), connJSON)
		},
	}
	ctx.bindJSON(connectors, &connJSON)

	var lsJSON, lsAll bool
	var lsProject string
	ls := &cobra.Command{
		Use:   "ls",
		Short: "List subscriptions",
		Args:  usageArgs(cobra.NoArgs),
		RunE: func(cmd *cobra.Command, _ []string) error {
			return ctx.subscriptionList(cmd.Context(), cmd.OutOrStdout(), strings.TrimSpace(lsProject), lsAll, lsJSON)
		},
	}
	ls.Flags().BoolVar(&lsAll, "all", false, "Include canceled subscriptions")
	ls.Flags().StringVar(&lsProject, "project", "", "Project whose subscriptions to list, when not run from an orchestrator session")
	ctx.bindJSON(ls, &lsJSON)

	var cancelJSON bool
	cancel := &cobra.Command{
		Use:   "cancel <id>",
		Short: "Cancel a subscription",
		Args:  usageArgs(cobra.ExactArgs(1)),
		RunE: func(cmd *cobra.Command, args []string) error {
			return ctx.subscriptionCancel(cmd.Context(), cmd.OutOrStdout(), strings.TrimSpace(args[0]), cancelJSON)
		},
	}
	ctx.bindJSON(cancel, &cancelJSON)
	cmd.AddCommand(connectors, ls, cancel)
	return cmd
}

func subscriptionRequest(connector, query, changes string, interval time.Duration) (subscriptionAPIRequest, error) {
	connector, query = strings.TrimSpace(connector), strings.TrimSpace(query)
	if query == "" {
		return subscriptionAPIRequest{}, usageError{errors.New("usage: --query is required")}
	}
	if interval < 0 || (interval > 0 && interval < time.Second) || interval > 24*time.Hour {
		return subscriptionAPIRequest{}, usageError{errors.New("usage: --interval must be a duration up to 24h, such as 5m")}
	}
	req := subscriptionAPIRequest{Connector: connector, Query: query, IntervalSeconds: int64(interval / time.Second)}
	for _, kind := range strings.Split(changes, ",") {
		if kind = strings.TrimSpace(kind); kind != "" {
			req.Changes = append(req.Changes, kind)
		}
	}
	return req, nil
}

func subscriptionSessionPath() (string, bool) {
	sessionID := strings.TrimSpace(os.Getenv("AO_SESSION_ID"))
	if sessionID == "" {
		return "", false
	}
	return "sessions/" + url.PathEscape(sessionID) + "/subscriptions", true
}

func requireSubscriptionSessionPath() (string, error) {
	path, ok := subscriptionSessionPath()
	if !ok {
		return "", usageError{errors.New("usage: AO_SESSION_ID is required; run this from an orchestrator session")}
	}
	return path, nil
}

func (c *commandContext) subscriptionCreate(ctx context.Context, out io.Writer, req subscriptionAPIRequest, asJSON bool) error {
	path, err := requireSubscriptionSessionPath()
	if err != nil {
		return err
	}
	var res createSubscriptionAPIResponse
	if err := c.postJSON(ctx, path, req, &res); err != nil {
		return err
	}
	if asJSON {
		return writeJSON(out, res)
	}
	_, err = fmt.Fprintln(out, subscriptionCreatedLine(res))
	return err
}

func subscriptionCreatedLine(res createSubscriptionAPIResponse) string {
	verb := "watching"
	if res.Existing {
		verb = "already watching"
	}
	switch len(res.Items) {
	case 0:
		return fmt.Sprintf("%s %s no items yet", res.ID, verb)
	case 1:
		return fmt.Sprintf("%s %s 1 item: %s", res.ID, verb, res.Items[0].Ref)
	}
	refs := make([]string, len(res.Items))
	for i, item := range res.Items {
		refs[i] = item.Ref
	}
	return fmt.Sprintf("%s %s %d items: %s", res.ID, verb, len(res.Items), strings.Join(refs, ", "))
}

func (c *commandContext) subscriptionList(ctx context.Context, out io.Writer, project string, all, asJSON bool) error {
	path, ok := subscriptionSessionPath()
	switch {
	case ok:
	case project != "":
		path = "projects/" + url.PathEscape(project) + "/subscriptions"
	default:
		return usageError{errors.New("usage: run this from an orchestrator session or pass --project <id>")}
	}
	if all {
		path += "?all=true"
	}
	var res subscriptionListAPIResponse
	if err := c.getJSON(ctx, path, &res); err != nil {
		return err
	}
	if asJSON {
		return writeJSON(out, res)
	}
	if len(res.Subscriptions) == 0 {
		_, err := fmt.Fprintln(out, "No subscriptions.")
		return err
	}
	for _, s := range res.Subscriptions {
		if _, err := fmt.Fprintln(out, subscriptionLine(s)); err != nil {
			return err
		}
	}
	return nil
}

func (c *commandContext) subscriptionCancel(ctx context.Context, out io.Writer, id string, asJSON bool) error {
	path, err := requireSubscriptionSessionPath()
	if err != nil {
		return err
	}
	var res subscriptionAPIResponse
	if err := c.postJSON(ctx, path+"/"+url.PathEscape(id)+"/cancel", struct{}{}, &res); err != nil {
		return err
	}
	if asJSON {
		return writeJSON(out, res)
	}
	_, err = fmt.Fprintln(out, subscriptionLine(res))
	return err
}

func subscriptionLine(s subscriptionAPIResponse) string {
	target := s.Target
	if s.TargetKind == "query" {
		target = fmt.Sprintf("%q", s.Target)
	}
	items := fmt.Sprintf("%d items", s.ItemCount)
	if s.ItemCount == 1 {
		items = "1 item"
	}
	polled := "not polled yet"
	if s.LastPolledAt != nil {
		polled = "polled " + s.LastPolledAt.Local().Format("2006-01-02 15:04")
	}
	line := fmt.Sprintf("%s  %s  %s %s  %s  %s", s.ID, s.Status, s.Connector, target, items, polled)
	if s.LastError != "" {
		line += "  error: " + s.LastError
	}
	return line
}

func (c *commandContext) subscriptionConnectors(ctx context.Context, out io.Writer, asJSON bool) error {
	var res connectorListAPIResponse
	if err := c.getJSON(ctx, "subscriptions/connectors", &res); err != nil {
		return err
	}
	if asJSON {
		return writeJSON(out, res)
	}
	if len(res.Connectors) == 0 {
		_, err := fmt.Fprintln(out, "No connectors.")
		return err
	}
	var b strings.Builder
	for i, conn := range res.Connectors {
		if i > 0 {
			b.WriteString("\n")
		}
		status := "available"
		if !conn.Available {
			status = "unavailable"
			if conn.Problem != "" {
				status += ": " + conn.Problem
			}
		}
		fmt.Fprintf(&b, "%s (%s)  %s\n", conn.Name, conn.DisplayName, status)
		fmt.Fprintf(&b, "  subject: %s\n", conn.SubjectFormat)
		fmt.Fprintf(&b, "  query: %s\n", conn.QueryHelp)
		b.WriteString("  kinds:\n")
		for _, k := range conn.Kinds {
			var tags []string
			if k.Wake {
				tags = append(tags, "wakes by default")
			}
			if k.AboutUser {
				tags = append(tags, "about you")
			}
			line := "    " + k.Name + "  " + k.Description
			if len(tags) > 0 {
				line += " (" + strings.Join(tags, ", ") + ")"
			}
			b.WriteString(line + "\n")
		}
		if len(conn.Actions) > 0 {
			b.WriteString("  actions:\n")
			for _, a := range conn.Actions {
				fmt.Fprintf(&b, "    %s  [%s]  %s\n", a.Name, a.Risk, a.Description)
			}
		}
	}
	_, err := io.WriteString(out, b.String())
	return err
}
