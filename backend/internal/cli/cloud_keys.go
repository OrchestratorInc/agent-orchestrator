package cli

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"slices"
	"strconv"
	"strings"
	"text/tabwriter"
	"time"
)

const (
	cloudKeyEnv        = "AO_API_KEY"
	cloudKeyMaxDays    = 365
	cloudKeyLevel      = "operate"
	cloudKeyDaysHint   = "on Orchestrator Cloud use days, such as 30d, from 1d to 365d, or never"
	cloudKeysPath      = "/service-keys"
	cloudKeyTimeFormat = "2006-01-02 15:04"
)

type cloudServiceKey struct {
	ID            string     `json:"id"`
	Name          string     `json:"name"`
	Level         string     `json:"level"`
	Last4         string     `json:"last4"`
	CreatedByName string     `json:"createdByName,omitempty"`
	CreatedAt     time.Time  `json:"createdAt"`
	ExpiresAt     *time.Time `json:"expiresAt"`
	LastUsedAt    *time.Time `json:"lastUsedAt"`
	RevokedAt     *time.Time `json:"revokedAt"`
}

func (k cloudServiceKey) expiry() string {
	if k.ExpiresAt == nil {
		return "never"
	}
	return k.ExpiresAt.Local().Format(cloudKeyTimeFormat)
}

func parseCloudKeyExpiry(value string) (*int, error) {
	value = strings.TrimSpace(value)
	if value == "never" {
		return nil, nil
	}
	digits, inDays := strings.CutSuffix(value, "d")
	days, err := strconv.Atoi(digits)
	if !inDays || err != nil || days < 1 || days > cloudKeyMaxDays {
		return nil, usageError{fmt.Errorf("invalid --expires %q; %s", value, cloudKeyDaysHint)}
	}
	return &days, nil
}

func (c *commandContext) createCloudKey(ctx context.Context, out io.Writer, name, level, expires string, asJSON bool) error {
	days, err := parseCloudKeyExpiry(expires)
	if err != nil {
		return err
	}
	var res struct {
		Key    cloudServiceKey `json:"key"`
		Secret string          `json:"secret"`
	}
	body := map[string]any{"name": name, "level": level, "expiresInDays": days}
	if err := c.cloudCall(ctx, http.MethodPost, cloudKeysPath, body, "", &res); err != nil {
		return err
	}
	if asJSON {
		return writeJSON(out, res)
	}
	_, err = fmt.Fprintf(out,
		"Made API key %s (%s): %s on Orchestrator Cloud, expires %s.\n\n  %s=%s\n\nThis is the only time the secret is shown. Use it with --host cloud. Revoke it with `ao token revoke %s%s`.\n",
		res.Key.Name, res.Key.ID, res.Key.Level, res.Key.expiry(), cloudKeyEnv, res.Secret, res.Key.ID, c.hostFlags())
	return err
}

func (c *commandContext) liveCloudKeys(ctx context.Context) ([]cloudServiceKey, error) {
	var res struct {
		Keys []cloudServiceKey `json:"keys"`
	}
	if err := c.cloudCall(ctx, http.MethodGet, cloudKeysPath, nil, "", &res); err != nil {
		return nil, err
	}
	return slices.DeleteFunc(res.Keys, func(k cloudServiceKey) bool { return k.RevokedAt != nil }), nil
}

func (c *commandContext) listCloudKeys(ctx context.Context, out io.Writer, asJSON bool) error {
	keys, err := c.liveCloudKeys(ctx)
	if err != nil {
		return err
	}
	if asJSON {
		return writeJSON(out, struct {
			Keys []cloudServiceKey `json:"keys"`
		}{keys})
	}
	if len(keys) == 0 {
		_, err := fmt.Fprintf(out, "No Orchestrator Cloud API keys. Make one with `ao token create <name>%s`.\n", c.hostFlags())
		return err
	}
	writer := tabwriter.NewWriter(out, 0, 4, 2, ' ', 0)
	if _, err := fmt.Fprintln(writer, "ID\tNAME\tLEVEL\tEXPIRES\tLAST USED"); err != nil {
		return err
	}
	for _, key := range keys {
		used := "never"
		if key.LastUsedAt != nil {
			used = key.LastUsedAt.Local().Format(cloudKeyTimeFormat)
		}
		if _, err := fmt.Fprintf(writer, "%s\t%s\t%s\t%s\t%s\n", key.ID, key.Name, key.Level, key.expiry(), used); err != nil {
			return err
		}
	}
	return writer.Flush()
}

func (c *commandContext) revokeCloudKey(ctx context.Context, out io.Writer, idOrName string, asJSON bool) error {
	keys, err := c.liveCloudKeys(ctx)
	if err != nil {
		return err
	}
	matches := slices.DeleteFunc(slices.Clone(keys), func(k cloudServiceKey) bool { return k.ID != idOrName })
	if len(matches) == 0 {
		matches = slices.DeleteFunc(keys, func(k cloudServiceKey) bool { return k.Name != idOrName })
	}
	switch {
	case len(matches) == 0:
		return fmt.Errorf("no Orchestrator Cloud API key of yours has the id or name %q; `ao token ls%s` lists them", idOrName, c.hostFlags())
	case len(matches) > 1:
		return errors.New(strconv.Itoa(len(matches)) + " of your API keys are named " + strconv.Quote(idOrName) + "; revoke one by id")
	}
	if err := c.cloudCall(ctx, http.MethodDelete, cloudKeysPath+"/"+url.PathEscape(matches[0].ID), nil, "", nil); err != nil {
		return err
	}
	if asJSON {
		return writeJSON(out, struct {
			Revoked string `json:"revoked"`
		}{matches[0].ID})
	}
	_, err = fmt.Fprintf(out, "Revoked %s.\n", matches[0].Name)
	return err
}
