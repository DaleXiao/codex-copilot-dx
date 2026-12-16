// Package guard runs AstrLink Guard (QuantumNous/astrlink-guard,
// Apache-2.0), a token classifier for secrets and personal data in Chinese
// and English text: its int8 ONNX model (37 MB) read by onnx.go and run
// by bert.go on the CPU in Go, or on a Mac by CoreML (coreml.go),
// its tokenizer by tokenizer.go. Nothing is started.
package guard

import (
	"context"
	"errors"
	"fmt"
	"math"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"time"

	"ccdx.local/privacy/guard/coreml"
)

// labels are the model's BIO tags, by output index (its labels.json).
var labels = []string{"O",
	"B-email", "I-email", "B-phone", "I-phone", "B-account", "I-account",
	"B-payment_card", "I-payment_card", "B-ip_address", "I-ip_address",
	"B-url", "I-url", "B-common_secret", "I-common_secret",
	"B-private_address", "I-private_address", "B-private_date", "I-private_date",
	"B-private_person", "I-private_person"}

// Files are the model's files Load reads, in its folder.
var Files = []string{"model_int8.onnx", "model_int8.onnx_data", "tokenizer.json"}

// Model is the model, loaded.
type Model struct {
	dir            string
	tok            *tokenizer
	net            *net
	ml          *coreml.Model // nil where CoreML isn't, or couldn't be made
	mlBuckets   [len(coremlCompactSpecs)]atomic.Pointer[coreml.Model]
	warmMu      sync.Mutex
	warmStarted bool
	warmClosed  bool
	warmCancel  context.CancelFunc
	warmWg      sync.WaitGroup
	closeDone   chan struct{}
	closeML     func(*coreml.Model)
	// MLErr is why CoreML isn't used, on a Mac.
	MLErr error
	// mlFail is why CoreML's last read failed and bert.go read the window
	// instead; nil once one doesn't.
	mlFail  atomic.Pointer[string]
	windows windowCache
}

// Backend is the primary backend, as Settings › Privacy names it;
// short windows can use the native CPU reader instead:
// via "CoreML" on the device its compute plan puts most of the program
// on ("Neural Engine", "GPU" or "CPU"; "" where the plan can't be read,
// with DeviceErr explaining why), or bert.go on the CPU (via ""), and then
// on a Mac why not CoreML: it couldn't be made, or its last read failed.
// Settings said "on the CPU" while CoreML read every window (yyhhyyyyyy on
// Discord, 10-27).
func (m *Model) Backend() (via, device string, err error) {
	if m.ml == nil {
		if !coreml.Available {
			return "", "CPU", nil
		}
		return "", "CPU", m.MLErr
	}
	if e := m.mlFail.Load(); e != nil {
		return "", "CPU", errors.New(*e)
	}
	return "CoreML", m.ml.Device, m.ml.DeviceErr
}

// Span is what the model found: text[Start:End], a Label of its (email,
// phone, account, payment_card, ip_address, url, common_secret,
// private_address, private_date, private_person), and the least of its
// tokens' probabilities.
type Span struct {
	Start, End int
	Label      string
	Score      float64
}

// MinScore is the publisher's default threshold, under which masking
// drops a span unless the user set another (internal/masking).
const MinScore = 0.8

// Floor is the probability under which Find drops a span: the lowest
// threshold a user can set.
const Floor = 0.5

// window is how many tokens the model reads at once, besides <s> and
// </s>; a longer text is read in windows overlapping by overlap, each
// token labelled by the window it is furthest inside.
const (
	window  = maxPos - 2
	overlap = 128
)

// Load reads the model in dir.
func Load(dir string) (*Model, error) {
	var (
		tok    *tokenizer
		tokErr error
		nt     *net
		netErr error
		ml     *coreml.Model
		mlErr  error
	)
	primarySpec := coremlPrimarySpec(runtime.GOARCH)
	cachePath := ""
	precompiled := false
	if coreml.Available {
		cachePath = coremlCachePathFor(dir, primarySpec)
		precompiled = hasCompiledCoreML(cachePath)
	}
	var wg sync.WaitGroup
	wg.Go(func() {
		tok, tokErr = loadTokenizer(filepath.Join(dir, "tokenizer.json"))
	})
	if precompiled {
		wg.Go(func() {
			ml, mlErr = coreml.OpenWithOptions(cachePath, primarySpec.seqLen, primarySpec.preferNE, true)
		})
	}
	nt, netErr = loadNet(filepath.Join(dir, "model_int8.onnx"))
	wg.Wait()
	closeML := func() {
		if ml != nil {
			ml.Close()
		}
	}
	if tokErr != nil {
		closeML()
		return nil, fmt.Errorf("tokenizer: %w", tokErr)
	}
	if netErr != nil {
		closeML()
		return nil, fmt.Errorf("model: %w", netErr)
	}
	if nt.labels != len(labels) {
		closeML()
		return nil, fmt.Errorf("model: %d labels, not %d", nt.labels, len(labels))
	}
	m := &Model{dir: dir, tok: tok, net: nt}
	if precompiled {
		m.ml, m.MLErr = ml, mlErr
	} else {
		m.ml, m.MLErr = openCoreML(dir, nt)
	}
	return m, nil
}

var compactBucketCompileDelay = 2 * time.Second

func (m *Model) openReadyCompactBuckets() []int {
	return m.openReadyCompactBucketsContext(context.Background())
}

func (m *Model) openReadyCompactBucketsContext(ctx context.Context) []int {
	var missing []int
	var ready []int
	for i, spec := range coremlCompactSpecs {
		if m.mlBuckets[i].Load() != nil {
			continue
		}
		path := coremlCachePathFor(m.dir, spec)
		if hasReadyCompactCoreML(path) {
			ready = append(ready, i)
		} else {
			missing = append(missing, i)
		}
	}
	// Open ready compact buckets sequentially and check cancellation between
	// buckets so e5rt is never hammered with 4 parallel opens or interrupted
	// mid-compile by a short-lived worker exit.
	for _, i := range ready {
		if ctx.Err() != nil {
			return nil
		}
		spec := coremlCompactSpecs[i]
		path := coremlCachePathFor(m.dir, spec)
		if bm, err := coreml.OpenWithOptions(path, spec.seqLen, spec.preferNE, false); err == nil {
			if ctx.Err() != nil {
				bm.Close()
				return nil
			}
			if prev := m.mlBuckets[i].Swap(bm); prev != nil {
				prev.Close()
			}
		}
	}
	return missing
}

func (m *Model) compileCompactBuckets(indices []int) {
	m.compileCompactBucketsContext(context.Background(), indices)
}

func (m *Model) compileCompactBucketsContext(ctx context.Context, indices []int) {
	if len(indices) == 0 {
		return
	}
	// Serialize bucket compilation and ANE plan checks so at most one e5rt
	// compilation writes temporary bundles at a time, and stop promptly on exit.
	for _, i := range indices {
		if ctx.Err() != nil {
			return
		}
		if m.mlBuckets[i].Load() != nil {
			continue
		}
		spec := coremlCompactSpecs[i]
		path := coremlCachePathFor(m.dir, spec)
		if bm, err := openCoreMLSpec(m.dir, m.net, spec, true); err == nil {
			if bm.Device == "Neural Engine" && ctx.Err() == nil {
				markCompactCoreMLReady(path)
				if prev := m.mlBuckets[i].Swap(bm); prev != nil {
					prev.Close()
				}
			} else {
				bm.Close()
			}
		}
	}
}

func (m *Model) triggerCompactBucketWarmup() {
	if !coreml.Available || m.dir == "" || m.ml == nil || !coremlUseCompactBuckets(runtime.GOARCH, m.ml.Device) {
		return
	}
	m.warmMu.Lock()
	if m.warmStarted || m.warmClosed {
		m.warmMu.Unlock()
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	m.warmStarted = true
	m.warmCancel = cancel
	m.warmWg.Add(1)
	m.warmMu.Unlock()
	go func() {
		defer m.warmWg.Done()
		defer cancel()
		missing := m.openReadyCompactBucketsContext(ctx)
		if len(missing) == 0 || ctx.Err() != nil {
			return
		}
		// Defer one-time ANE compilation of missing buckets slightly so short-lived
		// processes do not spawn anecompilerd during an active request.
		timer := time.NewTimer(compactBucketCompileDelay)
		defer timer.Stop()
		select {
		case <-ctx.Done():
			return
		case <-timer.C:
		}
		m.compileCompactBucketsContext(ctx, missing)
	}()
}

func (m *Model) closeCoreMLModel(bm *coreml.Model) {
	if bm == nil {
		return
	}
	if m.closeML != nil {
		m.closeML(bm)
		return
	}
	bm.Close()
}

func (m *Model) startClose() <-chan struct{} {
	m.warmMu.Lock()
	m.warmClosed = true
	cancel := m.warmCancel
	done := m.closeDone
	if done == nil {
		done = make(chan struct{})
		m.closeDone = done
		go func() {
			defer close(done)
			m.warmWg.Wait()
			var wg sync.WaitGroup
			closeAsync := func(bm *coreml.Model) {
				if bm == nil {
					return
				}
				wg.Add(1)
				go func(model *coreml.Model) {
					defer wg.Done()
					m.closeCoreMLModel(model)
				}(bm)
			}
			for i := range m.mlBuckets {
				closeAsync(m.mlBuckets[i].Swap(nil))
			}
			closeAsync(m.ml)
			wg.Wait()
		}()
	}
	m.warmMu.Unlock()
	if cancel != nil {
		cancel()
	}
	return done
}

// Close cancels pending background CoreML bucket warmup, releases CoreML
// handles, and waits for any in-flight open, compile, or prediction step to
// finish so e5rt does not strand temporary bundles on process exit.
func (m *Model) Close() {
	if m == nil {
		return
	}
	_ = m.CloseContext(context.Background())
}

// CloseContext behaves like Close but stops waiting once ctx expires,
// including while waiting for background warmup or a CoreML Close() blocked
// behind an in-flight prediction.
func (m *Model) CloseContext(ctx context.Context) error {
	if m == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	done := m.startClose()
	select {
	case <-done:
		return nil
	default:
	}
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

func (m *Model) coremlModelFor(tokens int) *coreml.Model {
	return m.coremlModelForMode(tokens, true)
}

func (m *Model) coremlModelForMode(tokens int, allowWarm bool) *coreml.Model {
	if m.ml == nil {
		return nil
	}
	if m.dir != "" && coremlUseCompactBuckets(runtime.GOARCH, m.ml.Device) {
		if allowWarm {
			m.triggerCompactBucketWarmup()
		}
		for i, spec := range coremlCompactSpecs {
			if tokens <= spec.seqLen {
				if bm := m.mlBuckets[i].Load(); bm != nil {
					return bm
				}
			}
		}
	}
	return m.ml
}

// logits are the network's scores for ids, from CoreML when it is there
// and the window is long enough to gain by it, else over procs goroutines
// (0: as many of cores as are free, holding them while it reads).
func (m *Model) logits(ids []int, procs int) []float32 {
	return m.logitsMode(ids, procs, true)
}

func (m *Model) logitsMode(ids []int, procs int, allowWarm bool) []float32 {
	if m.ml != nil && coremlWindow(runtime.GOARCH, m.ml.Device, len(ids)) {
		cm := m.coremlModelForMode(len(ids), allowWarm)
		lg, err := coremlRead(cm, m.net, ids)
		if err != nil && cm != m.ml {
			lg, err = coremlRead(m.ml, m.net, ids)
		}
		if err == nil {
			m.mlFail.Store(nil)
			return lg
		}
		e := err.Error()
		m.mlFail.Store(&e)
	}
	if procs == 0 { // CoreML's reader: a core of cores, and all that are free
		procs = take(Cores())
		defer give(procs)
	}
	return m.net.logits(ids, procs)
}

// Cores is how many cores the model reads on at most: half of them, and
// never more than 4. It reads beside the agents and everything else on
// the computer, and on all of them a long history unread kept every core
// busy for as long as requests came (xinvxueyuan and shensmart on Discord,
// 10-28: a 32-core Linux box spent 45 CPU seconds on each request).
func Cores() int { return max(1, min(4, runtime.GOMAXPROCS(0)/2)) }

// cores are the Cores() the model reads on, shared by every Find at once:
// a window read on the CPU holds one or more, so requests read side by
// side never take more than Cores() between them.
var cores = make(chan struct{}, Cores())

// take holds a core of cores, waiting for one, and up to want-1 more of
// those free now: how many it holds, to give back.
func take(want int) int {
	cores <- struct{}{}
	n := 1
	for n < want {
		select {
		case cores <- struct{}{}:
			n++
		default:
			return n
		}
	}
	return n
}

func give(n int) {
	for range n {
		<-cores
	}
}

// Find is what the model finds in text, at Floor, each span with its score.
// A text longer than a window is read a window at a time, overlapping.
// On the CPU those windows are read at once, one a core (of Cores()): a
// window's own matmuls split over the cores leave most of each idle in
// the steps between them (a 4-core server read a long prompt for minutes).
// Finds called at once share those cores (cores): a window takes one,
// waiting while others have them all, and splits its matmuls over as many
// more as are free, up to its share of them, so a lone short text is read
// on every core and several texts at once a core each.
func (m *Model) Find(text string) []Span {
	spans, _, _ := m.FindContext(context.Background(), text, true)
	return spans
}

// SelfTest exercises the primary model during startup verification without
// launching background compact-bucket CoreML warmup, so short-lived probes
// cannot leave interrupted e5rt temporary bundles behind on exit.
func (m *Model) SelfTest(text string) []Span {
	spans, _, _ := m.findTokensPlannedMode(context.Background(), m.tok.encode(text), true, nil, 0, false)
	return spans
}

// FindContext preserves tokenization, natural window boundaries and decoding.
// Cancellation leaves computed windows cached and stops scheduling new ones.
func (m *Model) FindContext(ctx context.Context, text string, reuse bool) ([]Span, WindowWork, bool) {
	return m.FindPlanned(ctx, text, reuse, nil)
}

// FindPlanned reports pending natural windows before a long text is evaluated.
// The plan is advisory; every window still must complete before decoding.
func (m *Model) FindPlanned(ctx context.Context, text string, reuse bool, onPlan func(int, int)) ([]Span, WindowWork, bool) {
	if ctx.Err() != nil {
		return nil, WindowWork{}, false
	}
	return m.findTokensPlanned(ctx, m.tok.encode(text), reuse, onPlan, 0)
}

func (m *Model) findTokensPlanned(ctx context.Context, toks []token, reuse bool, onPlan func(int, int), cpuCores int) ([]Span, WindowWork, bool) {
	return m.findTokensPlannedMode(ctx, toks, reuse, onPlan, cpuCores, true)
}

func (m *Model) findTokensPlannedMode(ctx context.Context, toks []token, reuse bool, onPlan func(int, int), cpuCores int, allowWarm bool) ([]Span, WindowWork, bool) {
	if ctx.Err() != nil {
		return nil, WindowWork{}, false
	}
	n := len(toks)
	if n == 0 {
		return nil, WindowWork{}, true
	}
	var starts []int
	for start := 0; ; start += window - overlap {
		starts = append(starts, start)
		if start+window >= n {
			break
		}
	}
	var preIDs [][]int
	var preKeys [][32]byte
	if onPlan != nil && len(starts) > 1 {
		preIDs = make([][]int, len(starts))
		preKeys = make([][32]byte, len(starts))
		pending := 0
		for w, start := range starts {
			end := min(start+window, n)
			ids := make([]int, end-start+2)
			ids[0] = 0
			for i, t := range toks[start:end] {
				ids[i+1] = t.id
			}
			ids[end-start+1] = 2
			key := windowKey(ids)
			preIDs[w], preKeys[w] = ids, key
			if !reuse || m.windows.pendingKey(key) {
				pending++
			}
		}
		onPlan(pending, len(starts))
	}
	results := make([]*windowResult, len(starts))
	var evaluated, hits, shared atomic.Int32
	var failed atomic.Bool
	read := func(w, procs int) {
		defer func() {
			if recover() != nil {
				failed.Store(true)
				results[w] = nil
			}
		}()
		if ctx.Err() != nil {
			return
		}
		start, end := starts[w], min(starts[w]+window, n)
		var ids []int
		if preIDs != nil {
			ids = preIDs[w]
		} else {
			ids = make([]int, end-start+2)
			ids[0] = 0
			for i, t := range toks[start:end] {
				ids[i+1] = t.id
			}
			ids[end-start+1] = 2
		}
		compute := func() *windowResult {
			var lg []float32
			if cpuCores > 0 {
				held := take(cpuCores)
				func() { defer give(held); lg = m.net.logits(ids, held) }()
			} else if m.ml != nil {
				lg = m.logitsMode(ids, 0, allowWarm)
			} else {
				held := take(procs)
				func() { defer give(held); lg = m.net.logits(ids, held) }()
			}
			result := &windowResult{}
			k := len(labels)
			for i := 0; i < end-start; i++ {
				row := lg[(i+1)*k : (i+2)*k]
				best, mx := 0, row[0]
				for c, v := range row {
					if v > mx {
						best, mx = c, v
					}
				}
				if best == 0 {
					continue
				}
				var sum float64
				for _, v := range row {
					sum += math.Exp(float64(v - mx))
				}
				result.scores = append(result.scores, tokenScore{uint16(i), uint8(best), 1 / sum})
			}
			return result
		}
		if reuse {
			var key [32]byte
			if preKeys != nil {
				key = preKeys[w]
			} else {
				key = windowKey(ids)
			}
			var kind string
			results[w], kind = m.windows.readKey(ctx, key, compute)
			switch kind {
			case "evaluated":
				evaluated.Add(1)
			case "hit":
				hits.Add(1)
			case "shared":
				shared.Add(1)
			}
		} else {
			results[w] = compute()
			evaluated.Add(1)
		}
		if results[w] == nil && ctx.Err() == nil {
			failed.Store(true)
		}
	}
	if m.ml != nil && cpuCores == 0 && len(starts) > 1 && m.ml.Device == "Neural Engine" {
		workers := min(2, len(starts))
		var next atomic.Int32
		var wg sync.WaitGroup
		for range workers {
			wg.Go(func() {
				for w := int(next.Add(1)) - 1; w < len(starts) && ctx.Err() == nil && !failed.Load(); w = int(next.Add(1)) - 1 {
					read(w, 0)
				}
			})
		}
		wg.Wait()
	} else if m.ml != nil || cpuCores > 0 {
		for w := range starts {
			if ctx.Err() != nil || failed.Load() {
				break
			}
			read(w, 0)
		}
	} else {
		workers := min(Cores(), len(starts))
		var next atomic.Int32
		var wg sync.WaitGroup
		for range workers {
			wg.Go(func() {
				for w := int(next.Add(1)) - 1; w < len(starts) && ctx.Err() == nil && !failed.Load(); w = int(next.Add(1)) - 1 {
					read(w, max(1, Cores()/workers))
				}
			})
		}
		wg.Wait()
	}
	work := WindowWork{Evaluated: int(evaluated.Load()), Hits: int(hits.Load()), Shared: int(shared.Load()), Total: len(starts)}
	for _, result := range results {
		if result == nil {
			return nil, work, false
		}
	}
	lab, prob, margin := make([]int, n), make([]float64, n), make([]int, n)
	for i := range margin {
		margin[i] = -1
	}
	for w, start := range starts {
		end := min(start+window, n)
		result, cursor := results[w], 0
		for i := 0; i < end-start; i++ {
			best, score := 0, float64(0)
			if cursor < len(result.scores) && int(result.scores[cursor].at) == i {
				best, score = int(result.scores[cursor].label), result.scores[cursor].prob
				cursor++
			}
			j, mg := start+i, min(i, end-start-1-i)
			if mg > margin[j] {
				margin[j], lab[j], prob[j] = mg, best, score
			}
		}
	}
	return decode(toks, lab, prob), work, true
}

func (m *Model) WindowCacheUsage() (entries, bytes int) { return m.windows.usage() }

// decode reads the tokens' BIO tags (lab, by index into labels) into
// spans: a B tag, or an I tag of another kind than the span before it,
// starts one; an I tag of the same kind extends it; O ends it. A span's
// score is its least token's, and those under Floor are dropped.
// Tokens of no text (a lone "▁") neither start nor end a span.
func decode(toks []token, lab []int, prob []float64) []Span {
	var spans []Span
	cur := -1
	for j, t := range toks {
		if t.start == t.end {
			continue
		}
		tag := labels[lab[j]]
		if tag == "O" {
			cur = -1
			continue
		}
		kind := tag[2:]
		if tag[0] == 'B' || cur < 0 || spans[cur].Label != kind {
			spans = append(spans, Span{t.start, t.end, kind, prob[j]})
			cur = len(spans) - 1
			continue
		}
		spans[cur].End = t.end
		spans[cur].Score = min(spans[cur].Score, prob[j])
	}
	out := spans[:0]
	for _, s := range spans {
		if s.Score >= Floor {
			out = append(out, s)
		}
	}
	return out
}
