package sentryobs

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"testing"

	"github.com/getsentry/sentry-go"
)

// serverFaultStatuses are the http.Status* names the request logger sends to
// Sentry on status alone (see ShouldCaptureStatus): every 5xx except 503.
var serverFaultStatuses = map[string]struct{}{
	"StatusInternalServerError": {}, "StatusNotImplemented": {}, "StatusBadGateway": {},
	"StatusGatewayTimeout": {}, "StatusInsufficientStorage": {},
}

// serverFaultCodesInSource returns every string literal the daemon passes as
// the code of a server-fault response, keyed to one place that uses it.
// ponytail: literals only. A code passed as a variable is not seen here and
// stays out of Sentry until it is listed by hand.
func serverFaultCodesInSource(t *testing.T) map[string]string {
	t.Helper()
	root := filepath.Join("..", "..")
	fset := token.NewFileSet()
	codes := make(map[string]string)
	literal := func(call *ast.CallExpr, index int) {
		if index >= len(call.Args) {
			return
		}
		lit, ok := call.Args[index].(*ast.BasicLit)
		if !ok || lit.Kind != token.STRING {
			return
		}
		code, err := strconv.Unquote(lit.Value)
		if err != nil || code == "" {
			return
		}
		if _, seen := codes[code]; !seen {
			codes[code] = fset.Position(call.Pos()).String()
		}
	}
	selector := func(expr ast.Expr) (pkg, name string) {
		sel, ok := expr.(*ast.SelectorExpr)
		if !ok {
			return "", ""
		}
		ident, ok := sel.X.(*ast.Ident)
		if !ok {
			return "", ""
		}
		return ident.Name, sel.Sel.Name
	}
	err := filepath.WalkDir(root, func(path string, entry fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		if entry.IsDir() || !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		file, err := parser.ParseFile(fset, path, nil, parser.SkipObjectResolution)
		if err != nil {
			return err
		}
		ast.Inspect(file, func(node ast.Node) bool {
			call, ok := node.(*ast.CallExpr)
			if !ok {
				return true
			}
			pkg, name := selector(call.Fun)
			switch {
			case pkg == "apierr" && (name == "Internal" || name == "InternalCause" || name == "NotImplemented"):
				literal(call, 0)
			case pkg == "apierr" && name == "New" && len(call.Args) > 0:
				if kindPkg, kind := selector(call.Args[0]); kindPkg == "apierr" && (kind == "KindInternal" || kind == "KindNotImplemented") {
					literal(call, 1)
				}
			case pkg == "envelope" && name == "WriteErrorWithCode":
				literal(call, 3)
			case pkg == "envelope" && name == "WriteAPIError" && len(call.Args) > 2:
				if statusPkg, status := selector(call.Args[2]); statusPkg == "http" {
					if _, fault := serverFaultStatuses[status]; fault {
						literal(call, 4)
					}
				}
			}
			return true
		})
		return nil
	})
	if err != nil {
		t.Fatalf("scan backend source: %v", err)
	}
	return codes
}

// A server-fault code the daemon defines must survive the Sentry scrubber, or
// its issue arrives as an untitled "HTTP server error". The codes are fixed
// strings in AO's own source, so naming them sends nothing about the user.
func TestServerFaultCodesAreSafeForSentry(t *testing.T) {
	codes := serverFaultCodesInSource(t)
	if len(codes) < 40 {
		t.Fatalf("found only %d server-fault codes in source; the scan is broken", len(codes))
	}
	var missing []string
	for code, site := range codes {
		if !safeErrorCode(code) {
			missing = append(missing, code+" ("+site+")")
		}
	}
	sort.Strings(missing)
	if len(missing) > 0 {
		t.Fatalf("add these server-fault codes to safeErrorCodes in sentryobs.go:\n  %s", strings.Join(missing, "\n  "))
	}
}

// The list accepts only AO's fixed code shape, so nothing built from a request,
// a path, a session or a project name can be registered by mistake.
func TestSafeErrorCodesAreFixedIdentifiers(t *testing.T) {
	for code := range safeErrorCodes {
		if len(code) < 3 || len(code) > 64 {
			t.Errorf("code %q has an unexpected length", code)
		}
		for _, r := range code {
			if (r < 'A' || r > 'Z') && (r < '0' || r > '9') && r != '_' {
				t.Errorf("code %q is not an upper-case identifier", code)
				break
			}
		}
	}
}

// The codes behind the untitled production issues keep their name in the title
// and the tag, and a code nobody registered is still removed.
func TestScrubEventNamesServerFaultCodes(t *testing.T) {
	for _, code := range []string{
		"PR_PREVIEW_FETCH_FAILED", "BROWSER_COMMAND_TIMEOUT", "PR_OPERATION_FAILED",
		"SESSION_FORK_FAILED", "SESSION_IMPORT_RESUME_FAILED", "TELEMETRY_IDENTITY_NOT_PERSISTED",
	} {
		event := scrubEvent(&sentry.Event{Tags: map[string]string{"operation": "http_request", "error_code": code}})
		if want := "HTTP server error (" + code + ")"; event.Message != want {
			t.Errorf("title = %q, want %q", event.Message, want)
		}
		if event.Tags["error_code"] != code {
			t.Errorf("error_code tag = %q, want %q", event.Tags["error_code"], code)
		}
	}
	event := scrubEvent(&sentry.Event{Tags: map[string]string{"operation": "http_request", "error_code": "MY_PRIVATE_PROJECT_450"}})
	if event.Message != "HTTP server error" {
		t.Errorf("title = %q, an unregistered code must not reach it", event.Message)
	}
	if _, kept := event.Tags["error_code"]; kept {
		t.Error("an unregistered code must not survive as a tag")
	}
}

func TestScrubEventKeepsOnlyDaemonRequestIDTags(t *testing.T) {
	keep := scrubEvent(&sentry.Event{Tags: map[string]string{"request_id": "AbCdEf1234-000042"}})
	if keep.Tags["request_id"] != "AbCdEf1234-000042" {
		t.Fatalf("request_id dropped: %v", keep.Tags)
	}
	for _, bad := range []string{"my-laptop/AbCdEf1234-000042", "short-1", "AbCdEf1234-000042?x"} {
		if got := scrubEvent(&sentry.Event{Tags: map[string]string{"request_id": bad}}); got.Tags["request_id"] != "" {
			t.Fatalf("request_id %q survived scrubbing", bad)
		}
	}
}
