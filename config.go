package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
)

// Credentials are what Jira Cloud's REST API accepts in place of a password:
// the account's email address and an API token created at id.atlassian.com.
type Credentials struct {
	Email string `json:"email"`
	Token string `json:"token"`
}

// defaultConfigPath is where the credentials are saved, e.g.
// ~/.config/jirazilla/config.json on Linux or
// ~/Library/Application Support/jirazilla/config.json on macOS.
func defaultConfigPath() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "jirazilla", "config.json"), nil
}

// loadCredentials returns the credentials to use, and whether they came from
// the environment. JIRAZILLA_EMAIL and JIRAZILLA_TOKEN, if both set, take
// precedence over the saved file. Missing credentials are not an error: the
// user is then asked for them in the browser.
func loadCredentials(path string) (*Credentials, bool, error) {
	email, token := os.Getenv("JIRAZILLA_EMAIL"), os.Getenv("JIRAZILLA_TOKEN")
	if email != "" && token != "" {
		return &Credentials{Email: email, Token: token}, true, nil
	}

	data, err := os.ReadFile(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil, false, nil
	}
	if err != nil {
		return nil, false, err
	}
	var c Credentials
	if err := json.Unmarshal(data, &c); err != nil {
		return nil, false, fmt.Errorf("reading %s: %w", path, err)
	}
	if c.Email == "" || c.Token == "" {
		return nil, false, nil
	}
	return &c, false, nil
}

// saveCredentials writes the credentials readable only by the user. It writes
// a temporary file and renames it, so that an interrupted save never leaves a
// half-written file behind.
func saveCredentials(path string, c *Credentials) error {
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	data, err := json.MarshalIndent(c, "", "  ")
	if err != nil {
		return err
	}

	tmp, err := os.CreateTemp(dir, ".config-*.json") // created with mode 0600
	if err != nil {
		return err
	}
	// Clean up if anything below fails; once renamed, there is nothing to
	// remove, and the error that reports so is of no interest.
	defer func() { _ = os.Remove(tmp.Name()) }()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close() // the write error is the one worth reporting
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

func deleteCredentials(path string) error {
	err := os.Remove(path)
	if errors.Is(err, fs.ErrNotExist) {
		return nil
	}
	return err
}
