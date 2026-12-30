package whatsapp

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"strings"

	"github.com/daffirds/baileys-cc-bridge/internal/app"
)

// Link is a number this Mac is linked to. ID names its credentials folder in app.Home(): "auth" for
// the first, then "auth-2", "auth-3"…
type Link struct {
	ID     string
	Number string
}

// AuthDir holds the Baileys credentials of the link id.
func AuthDir(id string) string { return filepath.Join(app.Home(), id) }

// linkID is the ID of the nth link, from 1.
func linkID(n int) string {
	if n == 1 {
		return "auth"
	}
	return "auth-" + strconv.Itoa(n)
}

// Links lists the numbers this Mac is linked to, each once, from the saved credentials.
func Links() []Link {
	entries, _ := os.ReadDir(app.Home())
	var ns []int
	for _, e := range entries {
		n := 1
		if s, ok := strings.CutPrefix(e.Name(), "auth-"); ok {
			n, _ = strconv.Atoi(s)
		}
		if n > 0 && e.Name() == linkID(n) {
			ns = append(ns, n)
		}
	}
	slices.Sort(ns)
	var links []Link
	for _, n := range ns {
		number, ok := linked(linkID(n))
		if ok && !slices.ContainsFunc(links, func(l Link) bool { return l.Number == number }) {
			links = append(links, Link{ID: linkID(n), Number: number})
		}
	}
	return links
}

// FreeID is an ID to link another number under: one with no number yet that taken doesn't claim.
func FreeID(taken func(id string) bool) string {
	for n := 1; ; n++ {
		id := linkID(n)
		if !HasNumber(id) && (taken == nil || !taken(id)) {
			return id
		}
	}
}

// HasNumber reports whether the link id has a number.
func HasNumber(id string) bool {
	_, ok := linked(id)
	return ok
}

// linked returns the phone number the link id belongs to, once there is one.
func linked(id string) (number string, ok bool) {
	b, err := os.ReadFile(filepath.Join(AuthDir(id), "creds.json"))
	if err != nil {
		return "", false
	}
	var creds struct {
		Me *struct {
			ID string `json:"id"`
		} `json:"me"`
	}
	if json.Unmarshal(b, &creds) != nil || creds.Me == nil || creds.Me.ID == "" {
		return "", false
	}
	number, _, _ = strings.Cut(creds.Me.ID, "@")
	number, _, _ = strings.Cut(number, ":")
	return number, true
}

// Forget deletes the credentials of the link id. Its sidecar must have stopped.
func Forget(id string) error { return os.RemoveAll(AuthDir(id)) }
