package main

import (
	"cmp"
	"context"
	"errors"
	"fmt"
	"log/slog"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/daffirds/baileys-cc-bridge/internal/bridge"
	"github.com/daffirds/baileys-cc-bridge/internal/config"
	"github.com/daffirds/baileys-cc-bridge/internal/tools"
	"github.com/daffirds/baileys-cc-bridge/internal/webui"
	"github.com/daffirds/baileys-cc-bridge/internal/whatsapp"
)

// accounts are the numbers this Mac is linked to, each with its own connection and bridge. While
// there is none, one is being linked.
type accounts struct {
	log        *slog.Logger
	debug      bool
	host       *tools.Host
	toolsURL   string
	configPath string // -config, or "" for each number's own

	ctx context.Context
	wg  sync.WaitGroup

	mu   sync.Mutex // taken before an account's
	list []*account
}

// start connects the linked numbers, or starts linking the first one. They stop when ctx ends; wg
// waits for them.
func (m *accounts) start(ctx context.Context, links []whatsapp.Link) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.ctx = ctx
	for _, l := range links {
		m.add(l)
	}
	if len(m.list) == 0 {
		m.link()
	}
}

// add runs one more account. Called with mu held.
func (m *accounts) add(l whatsapp.Link) *account {
	a := &account{m: m, id: l.ID, log: m.log, st: webui.Status{ID: l.ID, State: "starting", Number: l.Number}}
	if l.Number != "" {
		a.log = m.log.With("number", l.Number)
	}
	m.list = append(m.list, a)
	m.wg.Go(func() { a.run(m.ctx) })
	return a
}

// link starts linking a number. Called with mu held.
func (m *accounts) link() *account {
	return m.add(whatsapp.Link{ID: whatsapp.FreeID(func(id string) bool {
		return slices.ContainsFunc(m.list, func(a *account) bool { return a.id == id })
	})})
}

// claim gives number to a, unless another account has it.
func (m *accounts) claim(a *account, number string) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, o := range m.list {
		if o != a && o.Status().Number == number {
			return false
		}
	}
	a.mu.Lock()
	a.st.Number = number
	a.mu.Unlock()
	a.log = m.log.With("number", number)
	return true
}

// drop takes out an account that is gone. The last one makes room for linking another.
func (m *accounts) drop(a *account) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.list = slices.DeleteFunc(m.list, func(o *account) bool { return o == a })
	if len(m.list) == 0 && m.ctx.Err() == nil {
		m.link()
	}
}

// List and Add serve the panel.

func (m *accounts) List() []webui.Account {
	m.mu.Lock()
	defer m.mu.Unlock()
	var out []webui.Account
	for _, a := range m.list {
		if a.Status().Number != "" || !a.isLeaving() {
			out = append(out, a)
		}
	}
	return out
}

func (m *accounts) Add() (webui.Account, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	for _, a := range m.list {
		if a.Status().Number == "" && !a.isLeaving() {
			return a, nil
		}
	}
	if m.configPath != "" {
		return nil, errors.New("the bridge runs with -config, which works with one number")
	}
	return m.link(), nil
}

// account keeps one link to WhatsApp and, once it has a number, that number's bridge.
type account struct {
	m   *accounts
	id  string // the link's (whatsapp.Link.ID)
	log *slog.Logger

	mu      sync.Mutex
	st      webui.Status
	wa      *whatsapp.Client   // while connected
	stop    context.CancelFunc // ends run
	leaving bool               // the panel removed it
}

var (
	errRemoved = errors.New("removed in the panel")
	errTaken   = errors.New("is already linked")
)

// run keeps the account connected until ctx ends or the number is unlinked, here or on the phone.
func (a *account) run(ctx context.Context) {
	ctx, cancel := context.WithCancel(ctx)
	defer cancel()
	a.mu.Lock()
	a.stop = cancel
	if a.leaving { // removed before it got here
		cancel()
	}
	a.mu.Unlock()
	problem := ""
	for {
		err := a.connect(ctx, problem)
		switch {
		case a.isLeaving() || errors.Is(err, whatsapp.ErrLoggedOut):
			a.log.Info("number unlinked", "reason", cmp.Or(err, errRemoved))
			// The number's folder stays: linking it again brings its chats back.
			if err := whatsapp.Forget(a.id); err != nil {
				a.log.Error("could not delete the WhatsApp credentials", "err", err)
			}
			a.m.drop(a)
			return
		case ctx.Err() != nil:
			return
		case errors.Is(err, errTaken):
			problem = err.Error()
			if err := whatsapp.Forget(a.id); err == nil {
				continue // with a new QR code
			}
		}
		a.log.Error("WhatsApp connection ended; reconnecting in 5 seconds", "err", err)
		a.set(webui.Status{State: "starting", Error: err.Error()})
		select {
		case <-ctx.Done():
		case <-time.After(5 * time.Second):
		}
	}
}

// connect runs one connection to WhatsApp: linking a number if there is none, then the number's
// bridge, until ctx ends, the connection fails or the number is unlinked. problem is shown while
// linking.
func (a *account) connect(ctx context.Context, problem string) error {
	if err := ctx.Err(); err != nil {
		return err
	}
	wa, err := whatsapp.Start(ctx, whatsapp.Options{ID: a.id, Debug: a.m.debug, Log: a.log})
	if err != nil {
		return err
	}
	defer wa.Close()
	err = a.serve(ctx, wa, problem)
	if a.isLeaving() {
		a.unlink(ctx, wa)
		return errRemoved
	}
	if errors.Is(err, errTaken) {
		a.unlink(ctx, wa)
	}
	return err
}

func (a *account) serve(ctx context.Context, wa *whatsapp.Client, problem string) error {
	me, err := a.waitLinked(ctx, wa, problem)
	if err != nil {
		return err
	}
	number, _, _ := strings.Cut(me.ID, "@")
	if !a.m.claim(a, number) {
		return fmt.Errorf("+%s %w", number, errTaken)
	}
	path := cmp.Or(a.m.configPath, config.Path(number))
	cfg, err := config.Load(path)
	if err != nil {
		return err
	}
	a.log.Info("connected to WhatsApp", "chats", len(cfg.Chats))
	for _, c := range cfg.Chats {
		a.log.Info("bridging", "chat", c.Name, "jid", c.JID, "engine", c.Engine, "autonomy", c.Autonomy)
	}
	a.set(webui.Status{State: "connected", Me: me, ConfigPath: path})
	a.setClient(wa)
	defer a.setClient(nil)
	return bridge.New(cfg, path, wa, me, a.m.host, a.m.toolsURL, a.log).Run(ctx)
}

// waitLinked waits for the sidecar to be connected as a linked number, showing its QR codes in
// the panel while there is none.
func (a *account) waitLinked(ctx context.Context, wa *whatsapp.Client, problem string) (*whatsapp.Me, error) {
	a.set(webui.Status{State: "starting", Error: cmp.Or(problem, a.Status().Error)})
	for {
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-wa.Done():
			return nil, fmt.Errorf("whatsapp sidecar exited: %v", wa.Err())
		case ev := <-wa.Events():
			switch ev.Type {
			case "qr":
				a.set(webui.Status{State: "linking", QR: ev.QR, Error: problem})
			case "ready":
				return ev.Me, nil
			case "closed":
				return nil, whatsapp.ClosedError(ev.Reason)
			}
		}
	}
}

// unlink asks WhatsApp to remove this Mac from the number, if it got one.
func (a *account) unlink(ctx context.Context, wa *whatsapp.Client) {
	if !whatsapp.HasNumber(a.id) {
		return
	}
	a.log.Info("logging out of WhatsApp")
	ctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 30*time.Second)
	defer cancel()
	if err := wa.Call(ctx, "logout", nil, nil); err != nil {
		a.log.Warn("could not unlink cleanly; remove the device in WhatsApp → Linked devices", "err", err)
	}
}

// set replaces the status, all but the account's ID and number.
func (a *account) set(st webui.Status) {
	a.mu.Lock()
	defer a.mu.Unlock()
	st.ID, st.Number = a.st.ID, a.st.Number
	if a.leaving {
		st.State = "logging_out"
	}
	a.st = st
}

func (a *account) setClient(wa *whatsapp.Client) {
	a.mu.Lock()
	a.wa = wa
	a.mu.Unlock()
}

func (a *account) isLeaving() bool {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.leaving
}

// Status, Groups and Remove serve the panel.

func (a *account) Status() webui.Status {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.st
}

func (a *account) Groups(ctx context.Context) ([]whatsapp.Group, error) {
	a.mu.Lock()
	wa := a.wa
	a.mu.Unlock()
	if wa == nil {
		return nil, errors.New("not connected to WhatsApp")
	}
	return wa.Groups(ctx)
}

func (a *account) Remove() {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.leaving = true
	a.st.State = "logging_out"
	if a.stop != nil {
		a.stop()
	}
}
