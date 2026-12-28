package claude

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"os"
	"path/filepath"
)

// maxUpload is the Chrome extension's limit for the files of one file_upload call.
const maxUpload = 10 << 20

type uploadFile struct {
	Data     string `json:"data"`
	Name     string `json:"name"`
	MimeType string `json:"mimeType,omitempty"`
}

// inlineUploads replaces the `paths` of a file_upload call, alone or inside a browser_batch, with
// the `files` contents the extension wants. The CLI's standalone Chrome server still asks for
// paths but passes them on as they are, and the extension refuses them.
func inlineUploads(tool string, args json.RawMessage) (json.RawMessage, error) {
	switch tool {
	case "file_upload":
		var in map[string]json.RawMessage
		var paths []string
		if json.Unmarshal(args, &in) != nil || json.Unmarshal(in["paths"], &paths) != nil || len(paths) == 0 {
			return args, nil // not ours to judge: the Chrome server reports bad input
		}
		files, err := readUploads(paths)
		if err != nil {
			return nil, err
		}
		delete(in, "paths")
		if in["files"], err = json.Marshal(files); err != nil {
			return nil, err
		}
		return json.Marshal(in)
	case "browser_batch":
		var in map[string]json.RawMessage
		var actions []map[string]json.RawMessage
		if json.Unmarshal(args, &in) != nil || json.Unmarshal(in["actions"], &actions) != nil {
			return args, nil
		}
		changed := false
		for _, a := range actions {
			var name string
			if json.Unmarshal(a["name"], &name) != nil || name != "file_upload" {
				continue
			}
			input, err := inlineUploads(name, a["input"])
			if err != nil {
				return nil, err
			}
			a["input"], changed = input, true
		}
		if !changed {
			return args, nil
		}
		var err error
		if in["actions"], err = json.Marshal(actions); err != nil {
			return nil, err
		}
		return json.Marshal(in)
	}
	return args, nil
}

func readUploads(paths []string) ([]uploadFile, error) {
	files := make([]uploadFile, 0, len(paths))
	left := int64(maxUpload)
	for _, p := range paths {
		if !filepath.IsAbs(p) {
			return nil, fmt.Errorf("%s: the path must be absolute", p)
		}
		data, err := readUpload(p, left)
		if err != nil {
			return nil, err
		}
		left -= int64(len(data))
		files = append(files, uploadFile{
			Data:     base64.StdEncoding.EncodeToString(data),
			Name:     filepath.Base(p),
			MimeType: mime.TypeByExtension(filepath.Ext(p)),
		})
	}
	return files, nil
}

func readUpload(path string, limit int64) ([]byte, error) {
	// Stat first: opening a pipe would block.
	st, err := os.Stat(path)
	if err != nil {
		return nil, err
	}
	if !st.Mode().IsRegular() {
		return nil, fmt.Errorf("%s: not a regular file", path)
	}
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer func() { _ = f.Close() }()
	data, err := io.ReadAll(io.LimitReader(f, limit+1))
	if err != nil {
		return nil, err
	}
	if int64(len(data)) > limit {
		return nil, fmt.Errorf("%s: the files of one upload must stay under 10 MB in total", path)
	}
	return data, nil
}
