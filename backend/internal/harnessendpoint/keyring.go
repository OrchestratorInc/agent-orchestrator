package harnessendpoint

import (
	"context"
	"encoding/hex"
	"io"
	"os"
	"runtime"
	"strings"
	"time"

	"github.com/zalando/go-keyring"

	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/process"
)

const (
	helperArg     = "--internal-endpoint-keyring"
	absent        = 44
	accountLength = 64
	maxKeyBytes   = 64 << 10
)

var runKeyring = nativeKeyring

func nativeKeyring(ctx context.Context, op, account, value string) (string, error) {
	exe, err := os.Executable()
	if err != nil {
		return "", ErrProtectedStore
	}
	ctx, cancel := context.WithTimeout(ctx, 5*time.Second)
	defer cancel()
	cmd := process.CommandContext(ctx, exe, helperArg, op)
	if runtime.GOOS != "windows" {
		process.ConfigureTreeCancellation(cmd)
	}
	cmd.WaitDelay = time.Second
	cmd.Stdin = io.MultiReader(strings.NewReader(account), strings.NewReader(value))
	cmd.Stderr = io.Discard
	out, err := cmd.Output()
	if ctx.Err() != nil {
		return "", errors.Join(ErrProtectedStore, ctx.Err())
	}
	if err != nil {
		if cmd.ProcessState != nil && cmd.ProcessState.ExitCode() == absent {
			return "", keyring.ErrNotFound
		}
		return "", ErrProtectedStore
	}
	return string(out), nil
}

// KeyringHelper runs one native call on private pipes so a blocked prompt can be stopped and reaped.
func KeyringHelper() (int, bool) {
	if len(os.Args) != 3 || os.Args[1] != helperArg {
		return 0, false
	}
	for _, f := range []*os.File{os.Stdin, os.Stdout} {
		info, err := f.Stat()
		if err != nil || info.Mode()&os.ModeNamedPipe == 0 {
			return 1, true
		}
	}
	input, err := io.ReadAll(io.LimitReader(os.Stdin, accountLength+maxKeyBytes+1))
	if err != nil || len(input) < accountLength || len(input) > accountLength+maxKeyBytes {
		return 1, true
	}
	account := string(input[:accountLength])
	if _, err := hex.DecodeString(account); err != nil {
		return 1, true
	}
	value, err := keyringOperation(os.Args[2], account, string(input[accountLength:]))
	if errors.Is(err, keyring.ErrNotFound) {
		return absent, true
	}
	if err != nil {
		return 1, true
	}
	if _, err := os.Stdout.WriteString(value); err != nil {
		return 1, true
	}
	return 0, true
}

func keyringOperation(op, account, value string) (string, error) {
	switch op {
	case "get":
		return keyring.Get(service, account)
	case "set":
		if value != "" {
			return "", keyring.Set(service, account, value)
		}
	case "delete":
		return "", keyring.Delete(service, account)
	}
	return "", ErrProtectedStore
}
