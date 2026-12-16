package guard

import (
	"context"
	"errors"
	"testing"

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
