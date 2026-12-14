package imgmask

import (
	"errors"
	"fmt"
	"image"
	"os"
	"path/filepath"
	"sync"
	"time"

	"ccdx.local/privacy/ppocr"
)

const (
	ppDetFile = "det.onnx"
	ppRecFile = "rec.onnx"
	ppYmlFile = "rec.yml"
)

var ppIdle = 5 * time.Minute

var pp struct {
	mu   sync.Mutex
	dir  string
	r    *ppocr.Reader
	idle *time.Timer
}

// ErrOCRModelMissing indicates the optional PP-OCRv6 files are not installed.
var ErrOCRModelMissing = errors.New("optional PP-OCR model is not installed")

func ppFilesExist(dir string) bool {
	if dir == "" {
		return false
	}
	for _, name := range []string{ppDetFile, ppRecFile, ppYmlFile} {
		info, err := os.Stat(filepath.Join(dir, name))
		if err != nil || info.IsDir() || info.Size() <= 0 {
			return false
		}
	}
	return true
}

type ppEngine struct {
	dir string
}

func (ppEngine) Name() string { return "ppocr" }

func (e ppEngine) Read(img *image.RGBA) ([]Line, error) {
	r, err := ppLoad(e.dir)
	if err != nil {
		return nil, err
	}
	got, err := r.Read(img)
	if err != nil {
		return nil, err
	}
	lines := make([]Line, 0, len(got))
	for _, l := range got {
		line := make(Line, len(l))
		for i, w := range l {
			line[i] = Word{Text: w.Text, Box: w.Box, Space: w.Space, Edges: w.Edges}
		}
		lines = append(lines, line)
	}
	return lines, nil
}

func ppLoad(dir string) (*ppocr.Reader, error) {
	if !ppFilesExist(dir) {
		return nil, ErrOCRModelMissing
	}
	pp.mu.Lock()
	defer pp.mu.Unlock()
	if pp.r == nil || pp.dir != dir {
		names := [3]string{ppDetFile, ppRecFile, ppYmlFile}
		var bs [3][]byte
		for i, name := range names {
			b, err := os.ReadFile(filepath.Join(dir, name))
			if err != nil {
				return nil, fmt.Errorf("loading PP-OCR %s: %w", name, err)
			}
			bs[i] = b
		}
		r, err := ppocr.New(bs[0], bs[1], bs[2])
		if err != nil {
			return nil, fmt.Errorf("loading PP-OCR: %w", err)
		}
		pp.dir = dir
		pp.r = r
	}
	if pp.idle == nil {
		pp.idle = time.AfterFunc(ppIdle, ppUnload)
	} else {
		pp.idle.Reset(ppIdle)
	}
	return pp.r, nil
}

func ppUnload() {
	pp.mu.Lock()
	pp.r = nil
	pp.dir = ""
	if pp.idle != nil {
		pp.idle.Stop()
		pp.idle = nil
	}
	pp.mu.Unlock()
}

func ppLoaded() bool {
	pp.mu.Lock()
	defer pp.mu.Unlock()
	return pp.r != nil
}
