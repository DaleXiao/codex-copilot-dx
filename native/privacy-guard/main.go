package main

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/signal"
	"runtime/debug"
	"sync"
	"syscall"
	"time"

	"ccdx.local/privacy/guard"
	"ccdx.local/privacy/imgmask"
)

const (
	defaultSoftMemoryLimit = 256 << 20 // 256 MiB
	defaultGCPercent       = 200       // pairs with GOMEMLIMIT so post-mmap ~23 MiB live heap avoids premature GC during bursts
	ipcReaderBufBytes      = 64 * 1024
	maxIPCRequestBytes     = 32 * 1024 * 1024
)

var errIPCFrameTooLarge = errors.New("IPC request exceeds maximum frame size")

// readIPCMessage reads one newline-delimited JSON frame from r without
// permanently pinning a 32 MiB buffer after a single large image request.
// Short frames (<= 64 KiB) slice directly out of the reader buffer; larger
// frames assemble into a transient slice that GC reclaims once parsed.
// Frames exceeding maxBytes are drained to the next newline and return
// errIPCFrameTooLarge.
func readIPCMessage(r *bufio.Reader, maxBytes int) ([]byte, error) {
	part, err := r.ReadSlice('\n')
	if err == nil {
		line := bytes.TrimSuffix(part, []byte{'\n'})
		line = bytes.TrimSuffix(line, []byte{'\r'})
		if len(line) > maxBytes {
			return nil, errIPCFrameTooLarge
		}
		return line, nil
	}
	if err == io.EOF {
		line := bytes.TrimSuffix(part, []byte{'\r'})
		if len(line) == 0 {
			return nil, io.EOF
		}
		if len(line) > maxBytes {
			return nil, errIPCFrameTooLarge
		}
		return line, nil
	}
	if err != bufio.ErrBufferFull {
		return nil, err
	}
	// Large frame (> 64 KiB): allow maxBytes+1 bytes while scanning so a
	// trailing CR split right before LF at the exact maxBytes boundary is
	// accepted after trimming.
	oversized := len(part) > maxBytes+1
	var buf []byte
	if !oversized {
		initCap := max(len(part)*2, ipcReaderBufBytes*2)
		if initCap > maxBytes+1 {
			initCap = maxBytes + 1
		}
		buf = make([]byte, 0, initCap)
		buf = append(buf, part...)
	}
	for {
		chunk, cerr := r.ReadSlice('\n')
		if cerr == nil || cerr == io.EOF {
			if !oversized {
				trimmed := chunk
				if cerr == nil {
					trimmed = bytes.TrimSuffix(trimmed, []byte{'\n'})
				}
				if len(buf)+len(trimmed) > maxBytes+1 {
					oversized = true
					buf = nil
				} else {
					buf = append(buf, trimmed...)
				}
			}
			if oversized {
				return nil, errIPCFrameTooLarge
			}
			line := bytes.TrimSuffix(buf, []byte{'\r'})
			if len(line) > maxBytes {
				return nil, errIPCFrameTooLarge
			}
			return line, nil
		}
		if cerr != bufio.ErrBufferFull {
			return nil, cerr
		}
		if !oversized {
			if len(buf)+len(chunk) > maxBytes+1 {
				oversized = true
				buf = nil
			} else {
				buf = append(buf, chunk...)
			}
		}
	}
}

type request struct {
	ID           int            `json:"id"`
	Op           string         `json:"op"`
	Texts        []string       `json:"texts"`
	CancelID     int            `json:"cancel_id"`
	CacheWindows *bool          `json:"cache_windows"`
	PlanWindows  bool           `json:"plan_windows"`
	Engine       string         `json:"engine"`
	OCRDir       string         `json:"ocr_dir"`
	Data         string         `json:"data"`
	ImageKey     string         `json:"image_key"`
	Spans        []imgmask.Span `json:"spans"`
}

type span struct {
	Start int     `json:"start"`
	End   int     `json:"end"`
	Label string  `json:"label"`
	Score float64 `json:"score"`
}

func main() {
	if len(os.Args) != 2 {
		os.Exit(2)
	}
	if os.Getenv("GOMEMLIMIT") == "" {
		debug.SetMemoryLimit(defaultSoftMemoryLimit)
	}
	if os.Getenv("GOGC") == "" {
		debug.SetGCPercent(defaultGCPercent)
	}
	var outputMu, activeMu, shutdownMu sync.Mutex
	active := map[int]context.CancelFunc{}
	activeImg := map[int]struct{}{}
	var jobs sync.WaitGroup
	var loadedModel *guard.Model
	shuttingDown := false
	drainModel := func(m *guard.Model) {
		closeCtx, closeCancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer closeCancel()
		unloadDone := make(chan struct{})
		go func() {
			imgmask.Unload()
			close(unloadDone)
		}()
		if m != nil {
			_ = m.CloseContext(closeCtx)
		}
		select {
		case <-unloadDone:
		case <-closeCtx.Done():
		}
	}
	// Register OS signal handling before loading ONNX/CoreML so termination
	// signals arriving during cold start still tear down cleanly.
	sigCh := make(chan os.Signal, 1)
	signal.Notify(sigCh, os.Interrupt, syscall.SIGTERM)
	defer signal.Stop(sigCh)
	done := make(chan struct{})
	go func() {
		select {
		case <-sigCh:
			shutdownMu.Lock()
			shuttingDown = true
			m := loadedModel
			shutdownMu.Unlock()
			activeMu.Lock()
			for _, cancel := range active {
				cancel()
			}
			activeMu.Unlock()
			drainModel(m)
			os.Exit(0)
		case <-done:
		}
	}()
	m, err := guard.Load(os.Args[1])
	if err != nil {
		close(done)
		os.Exit(3)
	}
	shutdownMu.Lock()
	if shuttingDown {
		shutdownMu.Unlock()
		drainModel(m)
		os.Exit(0)
	}
	loadedModel = m
	shutdownMu.Unlock()
	m.SelfTest("Local privacy detection is ready for English and 中文 text.")
	shutdownMu.Lock()
	if shuttingDown {
		shutdownMu.Unlock()
		drainModel(m)
		os.Exit(0)
	}
	shutdownMu.Unlock()
	out := json.NewEncoder(os.Stdout)
	via, device, backendErr := m.Backend()
	initialEntries, initialBytes := m.WindowCacheUsage()
	ready := map[string]any{
		"ready":                  true,
		"backend":                via,
		"device":                 device,
		"window_cache":           true,
		"window_plan":            true,
		"cancel_between_windows": true,
		"cpu_short_batch":        true,
		"window_cache_entries":   initialEntries,
		"window_cache_bytes":     initialBytes,
		"image_masking":          true,
		"system_ocr":             imgmask.System(),
		"ocr_engines":            imgmask.Engines(),
		"ocr_model_loaded":       imgmask.OCRModelLoaded(),
	}
	if backendErr != nil {
		ready["device_error"] = backendErr.Error()
	}
	out.Encode(ready)
	emit := func(reply map[string]any) {
		outputMu.Lock()
		_ = out.Encode(reply)
		outputMu.Unlock()
	}
	sem := make(chan struct{}, guard.Cores())
	in := bufio.NewReaderSize(os.Stdin, ipcReaderBufBytes)
	var readErr error
	for {
		line, err := readIPCMessage(in, maxIPCRequestBytes)
		if err != nil {
			if err != io.EOF {
				readErr = err
			}
			break
		}
		var r request
		if json.Unmarshal(line, &r) != nil {
			os.Exit(4)
		}
		if r.CancelID > 0 {
			activeMu.Lock()
			cancel := active[r.CancelID]
			activeMu.Unlock()
			if cancel != nil {
				cancel()
			}
			continue
		}
		if r.ID < 1 {
			os.Exit(4)
		}
		switch r.Op {
		case "ocr_unload":
			imgmask.Unload()
			emit(map[string]any{"id": r.ID, "ok": true, "ocr_model_loaded": imgmask.OCRModelLoaded()})
			continue
		case "ocr_image", "redact_image":
			activeMu.Lock()
			if active[r.ID] != nil {
				activeMu.Unlock()
				os.Exit(4)
			}
			if _, exists := activeImg[r.ID]; exists {
				activeMu.Unlock()
				os.Exit(4)
			}
			if len(activeImg) >= 4 {
				activeMu.Unlock()
				emit(map[string]any{
					"id":               r.ID,
					"unread":           true,
					"reason":           "busy",
					"error":            "too many concurrent image requests",
					"elapsed_ms":       int64(0),
					"ocr_model_loaded": imgmask.OCRModelLoaded(),
				})
				continue
			}
			activeImg[r.ID] = struct{}{}
			activeMu.Unlock()
			jobs.Add(1)
			go func(r request) {
				start := time.Now()
				var reply map[string]any
				defer func() {
					if recover() != nil {
						reply = map[string]any{
							"id":               r.ID,
							"unread":           true,
							"reason":           "engine_invalid",
							"error":            "image masking panic",
							"elapsed_ms":       time.Since(start).Milliseconds(),
							"ocr_model_loaded": imgmask.OCRModelLoaded(),
						}
					}
					activeMu.Lock()
					delete(activeImg, r.ID)
					activeMu.Unlock()
					emit(reply)
					jobs.Done()
				}()
				if r.Op == "ocr_image" {
					res, readErr := imgmask.Read(r.Engine, r.OCRDir, r.Data)
					if readErr != nil {
						reason := "ocr_failed"
						var ue *imgmask.UnreadError
						if errors.As(readErr, &ue) && ue.Reason != "" {
							reason = ue.Reason
						}
						reply = map[string]any{
							"id":               r.ID,
							"unread":           true,
							"reason":           reason,
							"error":            readErr.Error(),
							"elapsed_ms":       time.Since(start).Milliseconds(),
							"ocr_model_loaded": imgmask.OCRModelLoaded(),
						}
						return
					}
					reply = map[string]any{
						"id":               r.ID,
						"text":             res.Text,
						"engine":           res.Engine,
						"format":           res.Format,
						"width":            res.Width,
						"height":           res.Height,
						"image_key":        res.ImageKey,
						"elapsed_ms":       time.Since(start).Milliseconds(),
						"ocr_model_loaded": imgmask.OCRModelLoaded(),
					}
					return
				}
				red, redErr := imgmask.Redact(r.ImageKey, r.Engine, r.Data, r.Spans)
				if redErr != nil {
					reason := "encode_failed"
					var ue *imgmask.UnreadError
					if errors.As(redErr, &ue) && ue.Reason != "" {
						reason = ue.Reason
					}
					reply = map[string]any{
						"id":               r.ID,
						"unread":           true,
						"reason":           reason,
						"error":            redErr.Error(),
						"elapsed_ms":       time.Since(start).Milliseconds(),
						"ocr_model_loaded": imgmask.OCRModelLoaded(),
					}
					return
				}
				reply = map[string]any{
					"id":               r.ID,
					"media_type":       red.MediaType,
					"data":             red.Data,
					"elapsed_ms":       time.Since(start).Milliseconds(),
					"ocr_model_loaded": imgmask.OCRModelLoaded(),
				}
			}(r)
			continue
		case "":
			// Default text detection request.
		default:
			emit(map[string]any{
				"id":         r.ID,
				"complete":   false,
				"elapsed_ms": int64(0),
				"error":      "unsupported_op",
			})
			continue
		}
		if len(r.Texts) > 8192 {
			emit(map[string]any{
				"id":         r.ID,
				"found":      nil,
				"complete":   false,
				"elapsed_ms": int64(0),
				"error":      "too_many_texts",
			})
			continue
		}
		ctx, cancel := context.WithCancel(context.Background())
		activeMu.Lock()
		if active[r.ID] != nil {
			activeMu.Unlock()
			cancel()
			os.Exit(4)
		}
		if _, exists := activeImg[r.ID]; exists {
			activeMu.Unlock()
			cancel()
			os.Exit(4)
		}
		if len(active) >= 8 {
			activeMu.Unlock()
			cancel()
			emit(map[string]any{
				"id":         r.ID,
				"found":      nil,
				"complete":   false,
				"elapsed_ms": int64(0),
				"error":      "busy",
			})
			continue
		}
		active[r.ID] = cancel
		activeMu.Unlock()
		jobs.Add(1)
		go func(r request) {
			var found [][]span
			work := guard.WindowWork{}
			complete := false
			failure := ""
			start := time.Now()
			defer func() {
				if recover() != nil {
					failure = "engine_invalid"
					complete = false
				}
				cancel()
				activeMu.Lock()
				delete(active, r.ID)
				activeMu.Unlock()
				entries, bytes := m.WindowCacheUsage()
				reply := map[string]any{"id": r.ID, "found": found, "elapsed_ms": time.Since(start).Milliseconds(), "complete": complete,
					"window_work": work, "window_cache_entries": entries, "window_cache_bytes": bytes}
				if failure != "" {
					reply["error"] = failure
				}
				emit(reply)
				jobs.Done()
			}()
			select {
			case sem <- struct{}{}:
			case <-ctx.Done():
				failure = "cancelled"
				return
			}
			defer func() { <-sem }()
			reuse := r.CacheWindows == nil || *r.CacheWindows
			var plan func(int, int, int)
			if r.PlanWindows {
				plan = func(index, pending, total int) {
					emit(map[string]any{"id": r.ID, "phase": "plan", "text_index": index, "pending_windows": pending, "total_windows": total})
				}
			}
			var results [][]guard.Span
			results, work, complete = m.FindTextsPlanned(ctx, r.Texts, reuse, plan)
			if !complete {
				if ctx.Err() != nil {
					failure = "cancelled"
				} else {
					failure = "engine_invalid"
				}
				return
			}
			found = make([][]span, len(r.Texts))
			for i, spans := range results {
				for _, s := range spans {
					if s.Score >= guard.MinScore {
						found[i] = append(found[i], span{s.Start, s.End, s.Label, s.Score})
					}
				}
			}
		}(r)
	}
	close(done)
	jobs.Wait()
	drainModel(m)
	if readErr != nil {
		os.Exit(5)
	}
}
