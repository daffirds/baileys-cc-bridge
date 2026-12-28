package claude

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"net"
	"net/http"
	"os/exec"
	"sync"
	"time"

	"github.com/modelcontextprotocol/go-sdk/mcp"

	"github.com/daffirds/baileys-cc-bridge/internal/app"
	"github.com/daffirds/baileys-cc-bridge/internal/engine"
)

// chromeServerName is the MCP server name sessions see; tools appear as mcp__chrome__<tool>.
// "claude-in-chrome" is reserved by the CLI.
const chromeServerName = "chrome"

// chrome gives a session Claude in Chrome over HTTP. In print mode the CLI drops stdio MCP servers
// when it resumes a session, its own in-process Chrome server included (since 2.1.340,
// anthropics/claude-code#116657), but keeps HTTP ones. So the bridge runs the CLI's standalone
// Chrome server and relays its tools on a loopback endpoint.
type chrome struct {
	URL string

	cs   *mcp.ClientSession
	srv  *mcp.Server
	http *http.Server

	mu    sync.Mutex
	tools []string
}

func startChrome(spec engine.Spec) (_ *chrome, err error) {
	c := &chrome{srv: mcp.NewServer(&mcp.Implementation{Name: chromeServerName, Version: app.Version}, nil)}
	cmd := exec.Command(spec.Binary, "--claude-in-chrome-mcp")
	cmd.Dir = spec.Workdir
	// Nobody can click the extension's site prompts. The CLI's own permission mode still gates
	// every call.
	cmd.Env = append(childEnv(spec), "CLAUDE_CHROME_PERMISSION_MODE=skip_all_permission_checks")
	client := mcp.NewClient(&mcp.Implementation{Name: app.Name, Version: app.Version}, &mcp.ClientOptions{
		ToolListChangedHandler: func(context.Context, *mcp.ToolListChangedRequest) {
			go func() {
				ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				defer cancel()
				if err := c.sync(ctx); err != nil {
					spec.Log.Warn("chrome tools not refreshed", "err", err)
				}
			}()
		},
	})
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	if c.cs, err = client.Connect(ctx, &mcp.CommandTransport{Command: cmd}, nil); err != nil {
		return nil, err
	}
	defer func() {
		if err != nil {
			_ = c.cs.Close()
		}
	}()
	if err := c.sync(ctx); err != nil {
		return nil, err
	}

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return nil, err
	}
	token := make([]byte, 24)
	_, _ = rand.Read(token)
	path := "/mcp/" + hex.EncodeToString(token)
	c.http = &http.Server{Handler: mcp.NewStreamableHTTPHandler(func(r *http.Request) *mcp.Server {
		if r.URL.Path != path {
			return nil
		}
		return c.srv
	}, nil)}
	go func() { _ = c.http.Serve(ln) }()
	c.URL = "http://" + ln.Addr().String() + path
	return c, nil
}

// sync mirrors the Chrome server's tools onto the relay.
func (c *chrome) sync(ctx context.Context) error {
	var tools []*mcp.Tool
	for t, err := range c.cs.Tools(ctx, nil) {
		if err != nil {
			return err
		}
		tools = append(tools, t)
	}
	c.mu.Lock()
	defer c.mu.Unlock()
	c.srv.RemoveTools(c.tools...)
	c.tools = c.tools[:0]
	for _, t := range tools {
		name := t.Name
		c.srv.AddTool(t, func(ctx context.Context, req *mcp.CallToolRequest) (*mcp.CallToolResult, error) {
			args, err := inlineUploads(name, req.Params.Arguments)
			if err != nil {
				return &mcp.CallToolResult{IsError: true, Content: []mcp.Content{&mcp.TextContent{Text: err.Error()}}}, nil
			}
			return c.cs.CallTool(ctx, &mcp.CallToolParams{Name: name, Arguments: args})
		})
		c.tools = append(c.tools, name)
	}
	return nil
}

func (c *chrome) Close() {
	_ = c.http.Close()
	_ = c.cs.Close()
}
