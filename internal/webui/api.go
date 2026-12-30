package webui

import (
	"context"
	"encoding/base64"
	"errors"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"

	"github.com/skip2/go-qrcode"

	"github.com/daffirds/baileys-cc-bridge/internal/app"
	"github.com/daffirds/baileys-cc-bridge/internal/bridge"
	"github.com/daffirds/baileys-cc-bridge/internal/config"
	"github.com/daffirds/baileys-cc-bridge/internal/whatsapp"
)

var (
	errNoAccount    = errors.New("this number is no longer linked")
	errNotConnected = errors.New("not connected to WhatsApp yet")
)

// listAccounts is what the panel polls: where each number stands, with the QR code to scan (as an
// image) while linking one.
func (s *server) listAccounts(w http.ResponseWriter, _ *http.Request) {
	type account struct {
		Status
		QR string `json:"qr,omitempty"`
	}
	out := []account{}
	for _, a := range s.accounts.List() {
		acc := account{Status: a.Status()}
		if acc.Status.QR != "" {
			if png, err := qrcode.Encode(acc.Status.QR, qrcode.Medium, 320); err == nil {
				acc.QR = "data:image/png;base64," + base64.StdEncoding.EncodeToString(png)
			}
		}
		out = append(out, acc)
	}
	writeJSON(w, http.StatusOK, map[string]any{"accounts": out})
}

// addAccount starts linking one more number; its QR code follows in listAccounts.
func (s *server) addAccount(w http.ResponseWriter, _ *http.Request) {
	a, err := s.accounts.Add()
	if err != nil {
		writeErr(w, http.StatusConflict, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]string{"id": a.Status().ID})
}

// removeAccount unlinks a number, or gives up linking one.
func (s *server) removeAccount(w http.ResponseWriter, r *http.Request) {
	a, st, err := s.account(r)
	if err == nil && st.Number != "" && st.State != "connected" {
		err = errNotConnected
	}
	if err != nil {
		writeErr(w, http.StatusConflict, err)
		return
	}
	a.Remove()
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// account returns the account a request names, and where it stands.
func (s *server) account(r *http.Request) (Account, Status, error) {
	for _, a := range s.accounts.List() {
		if st := a.Status(); st.ID == r.PathValue("id") {
			return a, st, nil
		}
	}
	return nil, Status{}, errNoAccount
}

// connected returns the account a request names, or fails while it isn't connected.
func (s *server) connected(r *http.Request) (Account, Status, error) {
	a, st, err := s.account(r)
	if err == nil && st.State != "connected" {
		err = errNotConnected
	}
	return a, st, err
}

// state is what the panel edits: the linked number's config as written, and the built-in system
// prompt a chat starts from.
func (s *server) state(w http.ResponseWriter, r *http.Request) {
	_, st, err := s.connected(r)
	if err != nil {
		writeErr(w, http.StatusConflict, err)
		return
	}
	cfg, err := config.Read(st.ConfigPath)
	if err != nil {
		writeErr(w, http.StatusInternalServerError, err)
		return
	}
	if cfg.Chats == nil {
		cfg.Chats = []config.Chat{}
	}
	writeJSON(w, http.StatusOK, map[string]any{
		"chats_dir":       filepath.Join(app.AccountDir(st.Number), "chats"),
		"config":          cfg,
		"default_prompts": map[string]string{"group": bridge.DefaultGroupPrompt, "direct": bridge.DefaultDirectPrompt},
	})
}

// saveConfig writes the config; the running bridge picks it up within seconds.
func (s *server) saveConfig(w http.ResponseWriter, r *http.Request) {
	_, st, err := s.connected(r)
	if err != nil {
		writeErr(w, http.StatusConflict, err)
		return
	}
	var c config.Config
	if err := readJSON(r, &c); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	if err := config.Save(st.ConfigPath, &c); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]bool{"ok": true})
}

// groups lists the linked number's groups, fresh from WhatsApp.
func (s *server) groups(w http.ResponseWriter, r *http.Request) {
	a, _, err := s.connected(r)
	if err != nil {
		writeErr(w, http.StatusConflict, err)
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), time.Minute)
	defer cancel()
	groups, err := a.Groups(ctx)
	if err != nil {
		writeErr(w, http.StatusBadGateway, err)
		return
	}
	if groups == nil {
		groups = []whatsapp.Group{}
	}
	writeJSON(w, http.StatusOK, map[string]any{"groups": groups})
}

// people lists the people the linked number knows by name, to pick a direct chat from.
func (s *server) people(w http.ResponseWriter, r *http.Request) {
	_, st, err := s.connected(r)
	if err != nil {
		writeErr(w, http.StatusConflict, err)
		return
	}
	writeJSON(w, http.StatusOK, map[string]any{"people": whatsapp.People(st.Number)})
}

// pickDir shows the macOS folder chooser and returns the chosen path ("" when cancelled).
func (s *server) pickDir(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Start string `json:"start"`
	}
	_ = readJSON(r, &in)
	choose := `choose folder with prompt "Working directory for the agent"`
	if dir, err := config.ExpandHome(in.Start); err == nil && in.Start != "" {
		if st, err := os.Stat(dir); err == nil && st.IsDir() {
			esc := strings.NewReplacer(`\`, `\\`, `"`, `\"`).Replace(dir)
			choose += ` default location (POSIX file "` + esc + `")`
		}
	}
	// "activate" brings the dialog in front of the browser.
	out, err := exec.CommandContext(r.Context(), "osascript", "-e", "tell me to activate", "-e", "POSIX path of ("+choose+")").Output()
	if err != nil { // cancelled (error -128) or no GUI session
		writeJSON(w, http.StatusOK, map[string]string{"path": ""})
		return
	}
	path := strings.TrimSpace(string(out))
	if len(path) > 1 {
		path = strings.TrimSuffix(path, "/")
	}
	writeJSON(w, http.StatusOK, map[string]string{"path": path})
}

func (s *server) checkDir(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Path string `json:"path"`
	}
	if err := readJSON(r, &in); err != nil {
		writeErr(w, http.StatusBadRequest, err)
		return
	}
	dir, err := config.ExpandHome(in.Path)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "error": err.Error()})
		return
	}
	st, err := os.Stat(dir)
	switch {
	case err != nil:
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "path": dir, "error": "does not exist"})
	case !st.IsDir():
		writeJSON(w, http.StatusOK, map[string]any{"ok": false, "path": dir, "error": "not a directory"})
	default:
		writeJSON(w, http.StatusOK, map[string]any{"ok": true, "path": dir})
	}
}
