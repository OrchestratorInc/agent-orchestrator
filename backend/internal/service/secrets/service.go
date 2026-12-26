// Package secrets keeps secrets out of chat: it saves a value the user gives an
// agent in a private file for 24 hours, and reads values from 1Password.
package secrets

import (
	"cmp"
	"context"
	"crypto/rand"
	"encoding/json"
	"log/slog"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/aoagents/agent-orchestrator/backend/internal/domain"
	"github.com/aoagents/agent-orchestrator/backend/internal/errors"
	"github.com/aoagents/agent-orchestrator/backend/internal/harnessendpoint"
	"github.com/aoagents/agent-orchestrator/backend/internal/httpd/apierr"
	"github.com/aoagents/agent-orchestrator/backend/internal/ports"
)

const (
	accountsFile   = "onepassword-accounts.json"
	filesDir       = "secret-files"
	fileLifetime   = 24 * time.Hour
	sweepInterval  = time.Hour
	maxValueBytes  = 64 << 10
	maxAccountName = 100
)

// Account is a 1Password account added in Settings. Account is its sign-in
// address or ID; ID is what saved references point at, so it can be renamed.
type Account struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Account string `json:"account"`
}

// Service owns the accounts, the private files and every 1Password read.
type Service struct {
	dataDir string
	reader  ports.SecretReader
	log     *slog.Logger
	unlink  func(ctx context.Context, accountID string) error
	mu      sync.Mutex
}

// New creates the service over the daemon's data directory.
func New(dataDir string, reader ports.SecretReader, log *slog.Logger) *Service {
	return &Service{dataDir: dataDir, reader: reader, log: log}
}

// SetUnlink sets what unsets the saved keys an account provides before the
// account is removed. Call it once, before the service is used.
func (s *Service) SetUnlink(unlink func(ctx context.Context, accountID string) error) {
	s.unlink = unlink
}

// Accounts lists the 1Password accounts, by name.
func (s *Service) Accounts(context.Context) ([]Account, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.loadAccounts()
}

func (s *Service) loadAccounts() ([]Account, error) {
	data, err := os.ReadFile(filepath.Join(s.dataDir, accountsFile))
	if errors.Is(err, os.ErrNotExist) {
		return []Account{}, nil
	}
	accounts := []Account{}
	if err == nil {
		err = json.Unmarshal(data, &accounts)
	}
	if err != nil {
		return nil, apierr.Unavailable("SECRET_ACCOUNTS_UNAVAILABLE", "The saved 1Password accounts could not be read.")
	}
	return accounts, nil
}

func (s *Service) storeAccounts(accounts []Account) error {
	slices.SortFunc(accounts, func(a, b Account) int {
		return cmp.Or(cmp.Compare(strings.ToLower(a.Name), strings.ToLower(b.Name)), cmp.Compare(a.ID, b.ID))
	})
	data, err := json.Marshal(accounts)
	if err == nil {
		err = harnessendpoint.WriteFileAtomic(filepath.Join(s.dataDir, accountsFile), data)
	}
	if err != nil {
		return apierr.Unavailable("SECRET_ACCOUNTS_UNAVAILABLE", "The 1Password account could not be saved.")
	}
	return nil
}

// SaveAccount adds an account, or changes the one with id.
func (s *Service) SaveAccount(_ context.Context, id, name, account string) (Account, error) {
	name, account = strings.TrimSpace(name), strings.TrimSpace(account)
	if name == "" || len(name) > maxAccountName {
		return Account{}, apierr.Invalid("SECRET_ACCOUNT_NAME_INVALID", "Enter a name of up to 100 characters.", nil)
	}
	if !domain.ValidSecretAccount(account) {
		return Account{}, apierr.Invalid("SECRET_ACCOUNT_INVALID", "Enter a 1Password sign-in address like my.1password.com, or an account ID.", nil)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	accounts, err := s.loadAccounts()
	if err != nil {
		return Account{}, err
	}
	saved := Account{ID: id, Name: name, Account: account}
	if id == "" {
		saved.ID = strings.ToLower(rand.Text())
		accounts = append(accounts, saved)
	} else if index := indexAccount(accounts, id); index >= 0 {
		accounts[index] = saved
	} else {
		return Account{}, unknownAccount()
	}
	return saved, s.storeAccounts(accounts)
}

// RemoveAccount forgets an account and unsets the saved keys read from it.
// Nothing in 1Password changes.
func (s *Service) RemoveAccount(ctx context.Context, id string) error {
	if s.unlink != nil {
		if err := s.unlink(ctx, id); err != nil {
			return err
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	accounts, err := s.loadAccounts()
	if err != nil {
		return err
	}
	index := indexAccount(accounts, id)
	if index < 0 {
		return unknownAccount()
	}
	return s.storeAccounts(slices.Delete(accounts, index, index+1))
}

func indexAccount(accounts []Account, id string) int {
	return slices.IndexFunc(accounts, func(account Account) bool { return account.ID == id })
}

func unknownAccount() error {
	return apierr.NotFound("SECRET_ACCOUNT_UNKNOWN", "That 1Password account is not in Settings any more.")
}

// Read reads one 1Password reference.
func (s *Service) Read(ctx context.Context, reference domain.SecretReference) (string, error) {
	if !reference.Valid() {
		return "", apierr.Invalid("SECRET_REFERENCE_INVALID", "Use a 1Password reference like op://vault/item/field.", nil)
	}
	accounts, err := s.Accounts(ctx)
	if err != nil {
		return "", err
	}
	index := indexAccount(accounts, reference.AccountID)
	if index < 0 {
		return "", unknownAccount()
	}
	values, err := s.reader.ReadSecrets(ctx, accounts[index].Account, []string{reference.Reference})
	if errors.Is(err, ports.ErrSecretReaderMissing) {
		return "", apierr.Unavailable("ONEPASSWORD_CLI_MISSING", "1Password's command-line tool (op) is not installed on this computer. Install it, then try again.")
	}
	if err != nil || len(values) != 1 || values[0] == "" {
		return "", apierr.Unavailable("SECRET_REFERENCE_UNREADABLE", `Could not read the secret from "`+accounts[index].Name+`". Unlock 1Password and check the reference, then try again.`)
	}
	return values[0], nil
}

// ReadAll reads many references with one 1Password approval per account. A
// reference it could not read has no entry.
func (s *Service) ReadAll(ctx context.Context, references []domain.SecretReference) map[domain.SecretReference]string {
	out := map[domain.SecretReference]string{}
	accounts, err := s.Accounts(ctx)
	if err != nil {
		return out
	}
	for _, account := range accounts {
		names := []string{}
		for _, reference := range references {
			if reference.AccountID == account.ID && reference.Valid() && !slices.Contains(names, reference.Reference) {
				names = append(names, reference.Reference)
			}
		}
		if len(names) == 0 {
			continue
		}
		values, err := s.reader.ReadSecrets(ctx, account.Account, names)
		if err != nil {
			s.log.Warn("1Password is unavailable", "error", err)
			continue
		}
		for i, value := range values {
			if value != "" {
				out[domain.SecretReference{AccountID: account.ID, Reference: names[i]}] = value
			}
		}
	}
	return out
}

// SaveFile writes value, or the secret at reference, to a new file only this
// user can read and returns its path.
func (s *Service) SaveFile(ctx context.Context, value string, reference *domain.SecretReference) (string, error) {
	if reference != nil {
		if value != "" {
			return "", apierr.Invalid("SECRET_VALUE_INVALID", "Send a value or a reference, not both.", nil)
		}
		read, err := s.Read(ctx, *reference)
		if err != nil {
			return "", err
		}
		value = read
	}
	if strings.TrimSpace(value) == "" || len(value) > maxValueBytes {
		return "", apierr.Invalid("SECRET_VALUE_INVALID", "Enter a secret of up to 64 KB.", nil)
	}
	unavailable := apierr.Unavailable("SECRET_FILE_UNAVAILABLE", "The secret could not be saved on this computer.")
	dir := filepath.Join(s.dataDir, filesDir)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return "", unavailable
	}
	if err := os.Chmod(dir, 0o700); err != nil { //nolint:gosec // Directories need execute permission; access is owner-only.
		return "", unavailable
	}
	path := filepath.Join(dir, rand.Text())
	if err := harnessendpoint.WriteFileAtomic(path, []byte(value)); err != nil {
		return "", unavailable
	}
	return path, nil
}

// Run deletes expired files now and every hour until ctx ends.
func (s *Service) Run(ctx context.Context) {
	ticker := time.NewTicker(sweepInterval)
	defer ticker.Stop()
	for {
		s.sweep(time.Now())
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func (s *Service) sweep(now time.Time) {
	dir := filepath.Join(s.dataDir, filesDir)
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		info, err := entry.Info()
		if err != nil || !info.Mode().IsRegular() || now.Sub(info.ModTime()) <= fileLifetime {
			continue
		}
		if err := os.Remove(filepath.Join(dir, entry.Name())); err != nil {
			s.log.Warn("expired secret file could not be deleted", "error", err)
		}
	}
}
