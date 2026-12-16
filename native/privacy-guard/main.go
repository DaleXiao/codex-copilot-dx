package main

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"os"
	"os/signal"
	"sync"
	"syscall"
	"time"

	"ccdx.local/privacy/guard"
	"ccdx.local/privacy/imgmask"
)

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
	in := bufio.NewScanner(os.Stdin)
	in.Buffer(make([]byte, 65536), 32*1024*1024)
	for in.Scan() {
		var r request
		if json.Unmarshal(in.Bytes(), &r) != nil {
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
			if len(activeImg) >= 4 || active[r.ID] != nil {
				activeMu.Unlock()
				os.Exit(4)
			}
			if _, exists := activeImg[r.ID]; exists {
				activeMu.Unlock()
				os.Exit(4)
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
			os.Exit(4)
		}
		if len(r.Texts) > 8192 {
			os.Exit(4)
		}
		ctx, cancel := context.WithCancel(context.Background())
		activeMu.Lock()
		if len(active) >= 8 || active[r.ID] != nil {
			activeMu.Unlock()
			cancel()
			os.Exit(4)
		}
		if _, exists := activeImg[r.ID]; exists {
			activeMu.Unlock()
			cancel()
			os.Exit(4)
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
	if in.Err() != nil {
		os.Exit(5)
	}
}
