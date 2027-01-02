package systemexec

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"syscall"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const (
	remoteScriptDownloadTimeout  = 30 * time.Second
	remoteScriptMaxBytes         = 4 << 20
	remoteScriptMaxRedirects     = 5
	remoteScriptDownloadAttempts = 3
	// remoteScriptMaxRetryAfter caps how long a 429/503 Retry-After may delay
	// the next attempt. A server asking for longer stops the download instead
	// of spending the remaining attempts while still rate-limited.
	remoteScriptMaxRetryAfter = 10 * time.Second
)

// RunInstallScript downloads a fixed HTTPS installer into private AO-owned
// storage, executes the complete file, and removes it afterward.
func (a Adapter) RunInstallScript(ctx context.Context, command ports.InstallScriptCommand, stdout, stderr io.Writer) (result ports.InstallScriptResult, err error) {
	if a.installerRoot == "" {
		return result, errors.New("installer scratch directory is not configured")
	}
	if len(command.Interpreter) == 0 {
		return result, errors.New("installer interpreter is empty")
	}
	parsed, err := url.Parse(command.URL)
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" {
		return result, errors.Errorf("installer URL must be absolute HTTPS: %q", command.URL)
	}

	body, err := a.downloadInstallScript(ctx, command.URL, stdout, stderr)
	if err != nil {
		return result, err
	}

	sum := sha256.Sum256(body)
	result.SHA256 = hex.EncodeToString(sum[:])

	if err := os.MkdirAll(a.installerRoot, 0o700); err != nil {
		return result, errors.Errorf("create installer scratch directory: %w", err)
	}
	if err := os.Chmod(a.installerRoot, 0o700); err != nil { //nolint:gosec // Private directories need owner traversal.
		return result, errors.Errorf("secure installer scratch directory: %w", err)
	}
	jobDir, err := os.MkdirTemp(a.installerRoot, "job-*")
	if err != nil {
		return result, errors.Errorf("create installer job directory: %w", err)
	}
	defer func() {
		// Join only a real cleanup failure: a join records its own stack,
		// which would hide where err was created.
		if removeErr := os.RemoveAll(jobDir); removeErr != nil {
			err = errors.Join(err, removeErr)
		}
	}()
	if err := os.Chmod(jobDir, 0o700); err != nil { //nolint:gosec // Private directories need owner traversal.
		return result, errors.Errorf("secure installer job directory: %w", err)
	}
	extension := ".sh"
	program := strings.ToLower(filepath.Base(command.Interpreter[0]))
	if strings.Contains(program, "powershell") || strings.Contains(program, "pwsh") {
		extension = ".ps1"
	}
	scriptPath := filepath.Join(jobDir, "installer"+extension)
	if err := os.WriteFile(scriptPath, body, 0o600); err != nil {
		return result, errors.Errorf("write installer script: %w", err)
	}
	if err := os.Chmod(scriptPath, 0o600); err != nil {
		return result, errors.Errorf("secure installer script: %w", err)
	}

	argv := append([]string(nil), command.Interpreter...)
	if extension == ".ps1" {
		// Some desktop environments disable PowerShell module autoloading. Both
		// vendor installers and their checksum checks need Get-FileHash, so load
		// its bundled module explicitly before invoking the untouched script.
		launcherPath := filepath.Join(jobDir, "launch.ps1")
		launcher := "Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Utility/Microsoft.PowerShell.Utility.psd1') -ErrorAction Stop\n& (Join-Path $PSScriptRoot 'installer.ps1')" + powerShellArgs(command.Args) + "\nif (-not $?) { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }\n"
		if err := os.WriteFile(launcherPath, []byte(launcher), 0o600); err != nil {
			return result, errors.Errorf("write PowerShell installer launcher: %w", err)
		}
		argv = append(argv, launcherPath)
	} else {
		argv = append(argv, scriptPath)
		argv = append(argv, command.Args...)
	}
	// The job directory is the working directory too, so files an installer
	// writes to relative paths stay private and are removed with it.
	_, _ = fmt.Fprintln(stdout, "[installer] Installing harness.")
	// Execution is never retried; its error is returned unchanged.
	err = a.RunInstall(ctx, ports.InstallCommand{Argv: argv, Env: command.Env, Dir: jobDir, Isolated: command.Isolated, DropEnvPrefix: command.DropEnvPrefix}, stdout, stderr)
	return result, err
}

// getHTTPS fetches a fixed daemon-owned HTTPS URL, refusing a plain-HTTP URL
// or redirect and more than remoteScriptMaxRedirects hops. what names the
// download in errors. The caller closes the body of the returned response.
func (a Adapter) getHTTPS(ctx context.Context, rawURL, what string) (*http.Response, error) {
	parsed, err := url.Parse(rawURL)
	if err != nil || parsed.Scheme != "https" || parsed.Host == "" {
		return nil, errors.Errorf("%s URL must be absolute HTTPS: %q", what, rawURL)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, rawURL, http.NoBody)
	if err != nil {
		return nil, errors.Errorf("create %s request: %w", what, err)
	}
	client := *a.httpClient
	client.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) > remoteScriptMaxRedirects {
			return errors.Errorf("%s download exceeded redirect limit", what)
		}
		if req.URL.Scheme != "https" {
			return errors.Errorf("%s redirect must remain HTTPS", what)
		}
		return nil
	}
	response, err := client.Do(req)
	if err != nil {
		return nil, errors.Errorf("download %s: %w", what, err)
	}
	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		return nil, errors.Join(errors.Errorf("download %s: HTTP %s", what, response.Status), response.Body.Close())
	}
	return response, nil
}

var powerShellParameterName = regexp.MustCompile(`^-[A-Za-z][A-Za-z0-9]*$`)

// powerShellArgs renders fixed installer arguments into the launcher source:
// parameter names stay bare so they bind as switches, and every other value is
// a single-quoted literal so nothing in it is evaluated.
func powerShellArgs(args []string) string {
	var b strings.Builder
	for _, arg := range args {
		b.WriteByte(' ')
		if powerShellParameterName.MatchString(arg) {
			b.WriteString(arg)
			continue
		}
		b.WriteString("'" + strings.ReplaceAll(arg, "'", "''") + "'")
	}
	return b.String()
}

// Only this download loop retries. Script staging and execution remain outside it.
func (a Adapter) downloadInstallScript(ctx context.Context, source string, stdout, stderr io.Writer) ([]byte, error) {
	client := *a.httpClient
	client.CheckRedirect = func(req *http.Request, via []*http.Request) error {
		if len(via) > remoteScriptMaxRedirects {
			return errors.New("installer download exceeded redirect limit")
		}
		if req.URL.Scheme != "https" {
			return errors.New("installer redirect must remain HTTPS")
		}
		return nil
	}
	for attempt := 1; attempt <= remoteScriptDownloadAttempts; attempt++ {
		if err := ctx.Err(); err != nil {
			return nil, err
		}
		reportDownload(stdout, ports.InstallScriptDownload{Attempt: attempt, MaxAttempts: remoteScriptDownloadAttempts})
		_, _ = fmt.Fprintf(stdout, "[installer] Downloading installer (attempt %d/%d).\n", attempt, remoteScriptDownloadAttempts)
		started := time.Now()
		body, retry, retryAfter, err := downloadInstallScriptAttempt(ctx, &client, source)
		if err == nil {
			reportDownload(stdout, ports.InstallScriptDownload{})
			return body, nil
		}
		// Prefixed like every runner line, so a caller sharing one writer for both
		// streams keeps it as a diagnostic rather than vendor progress.
		_, _ = fmt.Fprintf(stderr, "[installer] download attempt %d/%d elapsed=%s source=%s: %v\n", attempt, remoteScriptDownloadAttempts, time.Since(started).Round(time.Millisecond), source, err)
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		if !retry || attempt == remoteScriptDownloadAttempts {
			return nil, &installerDownloadError{attempts: attempt, cause: err}
		}
		delay := max(time.Second<<(attempt-1), retryAfter)
		reportDownload(stdout, ports.InstallScriptDownload{Attempt: attempt + 1, MaxAttempts: remoteScriptDownloadAttempts, RetryIn: delay})
		_, _ = fmt.Fprintf(stdout, "[installer] Retrying download in %s (attempt %d/%d).\n", delay, attempt+1, remoteScriptDownloadAttempts)
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, ctx.Err()
		case <-timer.C:
		}
	}
	panic("unreachable: installer download attempts exhausted")
}

// reportDownload hands download progress to a writer that takes it as data;
// the "[installer]" lines stay in the output as diagnostics either way.
func reportDownload(stdout io.Writer, download ports.InstallScriptDownload) {
	if reporter, ok := stdout.(ports.InstallScriptDownloadReporter); ok {
		reporter.ReportInstallScriptDownload(download)
	}
}

// installerDownloadError keeps technical causes available to errors.Is/As while
// the UI receives a concise failure summary. Attempt details go to stderr.
type installerDownloadError struct {
	attempts int
	cause    error
}

func (e *installerDownloadError) Error() string {
	return fmt.Sprintf("Installer download failed after %d attempt(s). The installer was not run. See diagnostics for details before trying again.", e.attempts)
}

func (e *installerDownloadError) Is(target error) bool { return target == ports.ErrInstallerDownload }

func (e *installerDownloadError) Unwrap() error { return e.cause }

// downloadInstallScriptAttempt reports whether a failure may be retried and,
// for a 429/503 with Retry-After, how long the server asked to wait.
func downloadInstallScriptAttempt(ctx context.Context, client *http.Client, source string) ([]byte, bool, time.Duration, error) {
	downloadCtx, cancel := context.WithTimeout(ctx, remoteScriptDownloadTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(downloadCtx, http.MethodGet, source, http.NoBody)
	if err != nil {
		return nil, false, 0, errors.Errorf("create installer request: %w", err)
	}
	response, err := client.Do(req)
	if err != nil {
		return nil, retryableDownloadError(err), 0, errors.Errorf("download installer: %w", err)
	}
	if response.StatusCode < http.StatusOK || response.StatusCode >= http.StatusMultipleChoices {
		retry := response.StatusCode == http.StatusRequestTimeout || response.StatusCode == http.StatusTooManyRequests ||
			response.StatusCode == http.StatusInternalServerError || response.StatusCode == http.StatusBadGateway ||
			response.StatusCode == http.StatusServiceUnavailable || response.StatusCode == http.StatusGatewayTimeout
		statusErr := errors.Errorf("download installer: HTTP %s", response.Status)
		var retryAfter time.Duration
		if response.StatusCode == http.StatusTooManyRequests || response.StatusCode == http.StatusServiceUnavailable {
			if wait, ok := parseRetryAfter(response.Header.Get("Retry-After"), time.Now()); ok {
				retryAfter = wait
				if wait > remoteScriptMaxRetryAfter {
					retry = false
					statusErr = errors.Errorf("%w; server asked to retry after %s", statusErr, wait.Round(time.Second))
				}
			}
		}
		return nil, retry, retryAfter, errors.Join(statusErr, response.Body.Close())
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, remoteScriptMaxBytes+1))
	closeErr := response.Body.Close()
	if err != nil {
		return nil, retryableDownloadError(err), 0, errors.Join(errors.Errorf("read installer: %w", err), closeErr)
	}
	if closeErr != nil {
		return nil, retryableDownloadError(closeErr), 0, errors.Errorf("close installer response: %w", closeErr)
	}
	if len(body) > remoteScriptMaxBytes {
		return nil, false, 0, errors.Errorf("installer exceeds %d-byte download limit", remoteScriptMaxBytes)
	}
	return body, false, 0, nil
}

// parseRetryAfter reads a Retry-After header as delay seconds or an HTTP date.
func parseRetryAfter(value string, now time.Time) (time.Duration, bool) {
	value = strings.TrimSpace(value)
	if value == "" {
		return 0, false
	}
	if seconds, err := strconv.ParseInt(value, 10, 64); err == nil {
		if seconds < 0 {
			return 0, false
		}
		if seconds > int64(time.Hour/time.Second) {
			seconds = int64(time.Hour / time.Second)
		}
		return time.Duration(seconds) * time.Second, true
	}
	when, err := http.ParseTime(value)
	if err != nil {
		return 0, false
	}
	return max(0, when.Sub(now)), true
}

func retryableDownloadError(err error) bool {
	var networkError net.Error
	var dnsError *net.DNSError
	return (errors.As(err, &networkError) && networkError.Timeout()) ||
		(errors.As(err, &dnsError) && dnsError.IsTemporary && !dnsError.IsNotFound) ||
		errors.Is(err, context.DeadlineExceeded) || errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) ||
		errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.ECONNREFUSED) || errors.Is(err, syscall.EPIPE)
}
