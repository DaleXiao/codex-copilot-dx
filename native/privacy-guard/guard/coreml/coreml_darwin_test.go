//go:build darwin && cgo

package coreml

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestCloseContextRespectsDeadlineWhilePredictionHoldsLock(t *testing.T) {
	m := &Model{SeqLen: 64, Device: "Neural Engine"}

	// Simulate an in-flight C.gmlRunSlot holding the read lock.
	m.mu.RLock()

	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Millisecond)
	defer cancel()
	start := time.Now()
	err := m.CloseContext(ctx)
	elapsed := time.Since(start)
	if !errors.Is(err, context.DeadlineExceeded) {
		m.mu.RUnlock()
		t.Fatalf("CloseContext() error = %v, want context.DeadlineExceeded", err)
	}
	if elapsed > 2*time.Second {
		m.mu.RUnlock()
		t.Fatalf("CloseContext() waited %v past 30ms deadline", elapsed)
	}

	// New predictions must fail fast once shutdown has begun instead of piling up behind RLock.
	if _, runErr := m.Run([]float32{1}, []float32{1}, 1, 1, 1, 1); runErr == nil {
		m.mu.RUnlock()
		t.Fatal("Run() unexpectedly succeeded while closing")
	}

	// Once the held prediction releases its read lock, teardown completes cleanly.
	m.mu.RUnlock()
	finishCtx, finishCancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer finishCancel()
	if err := m.CloseContext(finishCtx); err != nil {
		t.Fatalf("CloseContext() after RUnlock error = %v", err)
	}
	// Repeated Close calls remain idempotent.
	m.Close()
}

func TestComputePlanDiskCache(t *testing.T) {
	dir := t.TempDir()
	milPath := filepath.Join(dir, "model.mil")
	if err := os.WriteFile(milPath, []byte("program(1.3) {}"), 0o644); err != nil {
		t.Fatal(err)
	}

	if got, ok := loadCachedPlanDevice(dir, false); ok || got != "" {
		t.Fatalf("expected cache miss before store, got (%q, %v)", got, ok)
	}

	// Empty or unknown device names must never be persisted.
	storeCachedPlanDevice(dir, false, "")
	storeCachedPlanDevice(dir, false, "DSP")
	if got, ok := loadCachedPlanDevice(dir, false); ok || got != "" {
		t.Fatalf("expected invalid devices to stay uncached, got (%q, %v)", got, ok)
	}

	storeCachedPlanDevice(dir, false, "Neural Engine")
	got, ok := loadCachedPlanDevice(dir, false)
	if !ok || got != "Neural Engine" {
		t.Fatalf("loadCachedPlanDevice(false) = (%q, %v), want (\"Neural Engine\", true)", got, ok)
	}

	// Mismatched preferNE flag must invalidate the cache hit.
	if got, ok := loadCachedPlanDevice(dir, true); ok || got != "" {
		t.Fatalf("expected preferNE mismatch to miss, got (%q, %v)", got, ok)
	}

	// Recompiling model.mil (size/mtime change) must invalidate the cached plan.
	if err := os.WriteFile(milPath, []byte("program(1.3) { /* recompiled */ }"), 0o644); err != nil {
		t.Fatal(err)
	}
	if got, ok := loadCachedPlanDevice(dir, false); ok || got != "" {
		t.Fatalf("expected recompiled model.mil to invalidate cache, got (%q, %v)", got, ok)
	}
}
