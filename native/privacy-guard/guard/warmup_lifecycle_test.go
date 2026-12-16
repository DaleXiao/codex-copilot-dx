package guard

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"ccdx.local/privacy/guard/coreml"
)

func TestBackendSurfacesCoreMLDeviceError(t *testing.T) {
	planErr := errors.New("the compute plan places no operation")
	m := &Model{ml: &coreml.Model{Device: "", DeviceErr: planErr}}
	via, device, err := m.Backend()
	if via != "CoreML" || device != "" || !errors.Is(err, planErr) {
		t.Fatalf("Backend() = (%q, %q, %v), want (\"CoreML\", \"\", %v)", via, device, err, planErr)
	}

	mHealthy := &Model{ml: &coreml.Model{Device: "Neural Engine"}}
	via, device, err = mHealthy.Backend()
	if via != "CoreML" || device != "Neural Engine" || err != nil {
		t.Fatalf("Backend() = (%q, %q, %v), want (\"CoreML\", \"Neural Engine\", nil)", via, device, err)
	}

	failMsg := "prediction failed"
	mHealthy.mlFail.Store(&failMsg)
	via, device, err = mHealthy.Backend()
	if via != "" || device != "CPU" || err == nil || err.Error() != failMsg {
		t.Fatalf("Backend() after mlFail = (%q, %q, %v), want (\"\", \"CPU\", %q)", via, device, err, failMsg)
	}
}

func TestCoreMLModelForSelfTestSkipsCompactBucketWarmup(t *testing.T) {
	m := &Model{
		dir: t.TempDir(),
		ml:  &coreml.Model{Device: "Neural Engine"},
	}
	got := m.coremlModelForMode(32, false)
	if got != m.ml {
		t.Fatalf("coremlModelForMode(32, false) = %v, want primary model %v", got, m.ml)
	}
	m.warmMu.Lock()
	started := m.warmStarted
	m.warmMu.Unlock()
	if started {
		t.Fatal("self-test mode unexpectedly started compact bucket warmup")
	}
}

func TestModelCloseBeforeWarmupPreventsStartAndIsIdempotent(t *testing.T) {
	m := &Model{
		dir: t.TempDir(),
		ml:  &coreml.Model{Device: "Neural Engine"},
	}
	m.Close()
	m.triggerCompactBucketWarmup()
	if err := m.CloseContext(context.Background()); err != nil {
		t.Fatalf("CloseContext() error = %v", err)
	}
	m.warmMu.Lock()
	started, closed := m.warmStarted, m.warmClosed
	m.warmMu.Unlock()
	if !closed {
		t.Fatal("expected warmClosed to be true after Close")
	}
	if started {
		t.Fatal("expected triggerCompactBucketWarmup to be a no-op after Close")
	}
}

func TestCompactBucketHelpersRespectCancelledContext(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	m := &Model{dir: t.TempDir()}
	m.compileCompactBucketsContext(ctx, []int{0, 1})
	for i := range coremlCompactSpecs {
		if m.mlBuckets[i].Load() != nil {
			t.Fatalf("bucket %d unexpectedly populated under cancelled context", i)
		}
	}
}

func TestModelCloseReleasesCoreMLBucketsAndIsIdempotent(t *testing.T) {
	m := &Model{
		dir: t.TempDir(),
		ml:  &coreml.Model{Device: "Neural Engine"},
	}
	m.mlBuckets[0].Store(&coreml.Model{SeqLen: 64, Device: "Neural Engine"})
	m.mlBuckets[1].Store(&coreml.Model{SeqLen: 128, Device: "Neural Engine"})
	m.Close()
	for i := range m.mlBuckets {
		if m.mlBuckets[i].Load() != nil {
			t.Fatalf("bucket %d was not cleared by Model.Close()", i)
		}
	}
	// Closing a second time must remain safe and idempotent.
	m.Close()
}

func TestCloseContextHonorsDeadlineWhenCoreMLCloseBlocks(t *testing.T) {
	primary := &coreml.Model{SeqLen: 512, Device: "Neural Engine"}
	bucket0 := &coreml.Model{SeqLen: 64, Device: "Neural Engine"}
	bucket1 := &coreml.Model{SeqLen: 128, Device: "Neural Engine"}

	primaryEntered := make(chan struct{})
	releasePrimary := make(chan struct{})
	var primaryAttempts atomic.Int32
	var bucketsClosed sync.WaitGroup
	bucketsClosed.Add(2)

	m := &Model{
		dir: t.TempDir(),
		ml:  primary,
		closeML: func(bm *coreml.Model) {
			if bm == primary {
				if primaryAttempts.Add(1) == 1 {
					close(primaryEntered)
				}
				<-releasePrimary
				return
			}
			bucketsClosed.Done()
		},
	}
	m.mlBuckets[0].Store(bucket0)
	m.mlBuckets[1].Store(bucket1)

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	start := time.Now()
	err := m.CloseContext(ctx)
	elapsed := time.Since(start)
	if !errors.Is(err, context.DeadlineExceeded) {
		close(releasePrimary)
		t.Fatalf("CloseContext() error = %v, want context.DeadlineExceeded", err)
	}
	if elapsed > 2*time.Second {
		close(releasePrimary)
		t.Fatalf("CloseContext() waited %v past 30ms deadline", elapsed)
	}

	select {
	case <-primaryEntered:
	case <-time.After(5 * time.Second):
		close(releasePrimary)
		t.Fatal("primary CoreML close was never initiated")
	}

	// Unblocked sibling compact buckets must still have been swapped out and closed.
	bucketsDone := make(chan struct{})
	go func() {
		bucketsClosed.Wait()
		close(bucketsDone)
	}()
	select {
	case <-bucketsDone:
	case <-time.After(5 * time.Second):
		close(releasePrimary)
		t.Fatal("compact buckets were blocked by stuck primary CoreML close")
	}
	for i := range m.mlBuckets {
		if m.mlBuckets[i].Load() != nil {
			close(releasePrimary)
			t.Fatalf("bucket %d was not cleared while primary close was blocked", i)
		}
	}

	// A second CloseContext while still blocked shares the same teardown and still honors its deadline.
	ctx2, cancel2 := context.WithTimeout(context.Background(), 20*time.Millisecond)
	defer cancel2()
	if err := m.CloseContext(ctx2); !errors.Is(err, context.DeadlineExceeded) {
		close(releasePrimary)
		t.Fatalf("second CloseContext() error = %v, want context.DeadlineExceeded", err)
	}
	if got := primaryAttempts.Load(); got != 1 {
		close(releasePrimary)
		t.Fatalf("primary CoreML close attempts = %d, want 1", got)
	}

	// Once the blocked prediction finishes, CloseContext completes cleanly.
	close(releasePrimary)
	finishCtx, finishCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer finishCancel()
	if err := m.CloseContext(finishCtx); err != nil {
		t.Fatalf("CloseContext() after unblock error = %v", err)
	}
}

func TestCloseContextHonorsDeadlineWhenWarmupBlocks(t *testing.T) {
	warmCtx, warmCancel := context.WithCancel(context.Background())
	releaseWarm := make(chan struct{})
	var primaryClosed atomic.Int32

	m := &Model{
		dir:         t.TempDir(),
		ml:          &coreml.Model{SeqLen: 512, Device: "Neural Engine"},
		warmStarted: true,
		warmCancel:  warmCancel,
		closeML: func(*coreml.Model) {
			primaryClosed.Add(1)
		},
	}
	m.warmWg.Add(1)
	go func() {
		defer m.warmWg.Done()
		<-releaseWarm
	}()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	err := m.CloseContext(ctx)
	if !errors.Is(err, context.DeadlineExceeded) {
		close(releaseWarm)
		t.Fatalf("CloseContext() error = %v, want context.DeadlineExceeded", err)
	}
	if warmCtx.Err() == nil {
		close(releaseWarm)
		t.Fatal("expected CloseContext to cancel warmup context")
	}

	close(releaseWarm)
	finishCtx, finishCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer finishCancel()
	if err := m.CloseContext(finishCtx); err != nil {
		t.Fatalf("CloseContext() after warmup exit error = %v", err)
	}
	if got := primaryClosed.Load(); got != 1 {
		t.Fatalf("primary CoreML close count = %d, want 1", got)
	}
}
