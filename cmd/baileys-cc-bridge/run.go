package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os/exec"
	"time"

	"github.com/daffirds/baileys-cc-bridge/internal/tools"
	"github.com/daffirds/baileys-cc-bridge/internal/webui"
	"github.com/daffirds/baileys-cc-bridge/internal/whatsapp"
)

func runRun(ctx context.Context, args []string) error {
	fs := flag.NewFlagSet("run", flag.ContinueOnError)
	debug := fs.Bool("debug", false, "verbose logs")
	path := fs.String("config", "", "config file, with one number linked (default: the number's own config.yaml)")
	addr := fs.String("addr", "127.0.0.1:9999", "where the panel listens (loopback only)")
	open := fs.Bool("open", false, "open the panel in the browser (it opens anyway while no number is linked)")
	if err := fs.Parse(args); err != nil {
		return err
	}
	log := newLogger(*debug)
	lock, err := whatsapp.Lock()
	if err != nil {
		return err
	}
	defer lock.Close()
	links := whatsapp.Links()
	if *path != "" && len(links) > 1 {
		return errors.New("-config works with one linked number; each number has its own config.yaml")
	}

	// The agents' WhatsApp tools: loopback only, one random-token path per session.
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return err
	}
	host := tools.NewHost(log)
	srv := &http.Server{Handler: host, ReadHeaderTimeout: 10 * time.Second}
	go func() { _ = srv.Serve(ln) }()
	defer srv.Close()

	accs := &accounts{log: log, debug: *debug, host: host, toolsURL: "http://" + ln.Addr().String(), configPath: *path}
	ctx, cancel := context.WithCancel(ctx)
	defer accs.wg.Wait()
	defer cancel()
	accs.start(ctx, links)
	link, err := webui.Start(ctx, webui.Options{Addr: *addr, Accounts: accs, Log: log})
	if err != nil {
		return err
	}
	fmt.Printf("Panel: %s\n", link)
	if *open || len(links) == 0 {
		if len(links) == 0 {
			fmt.Println("No WhatsApp number is linked yet: link one in the panel.")
		}
		_ = exec.Command("open", link).Start()
	}
	<-ctx.Done()
	return nil
}
