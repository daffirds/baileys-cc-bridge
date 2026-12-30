//go:build unix

package whatsapp

import (
	"errors"
	"io"
	"os"
	"path/filepath"
	"syscall"

	"github.com/daffirds/baileys-cc-bridge/internal/app"
)

// ErrBusy means another process holds the WhatsApp connection.
var ErrBusy = errors.New("another baileys-cc-bridge process is connected to WhatsApp (is `run` running?)")

// Lock makes sure one process at a time connects to WhatsApp, for all its numbers: a second
// connection with the same credentials makes WhatsApp drop the first, and a running bridge would
// miss messages meanwhile. It fails with ErrBusy while another process holds it. The lock goes away
// when it is closed (or with the process).
func Lock() (io.Closer, error) {
	if err := os.MkdirAll(app.Home(), 0o700); err != nil {
		return nil, err
	}
	f, err := os.OpenFile(filepath.Join(app.Home(), "whatsapp.lock"), os.O_CREATE|os.O_RDWR, 0o600)
	if err != nil {
		return nil, err
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		f.Close()
		return nil, ErrBusy
	}
	return f, nil
}
