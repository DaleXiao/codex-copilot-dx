package guard

import (
	"context"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"sync"
	"testing"

	"ccdx.local/privacy/guard/coreml"
)

func extractModelDescShapes(t *testing.T, raw []byte) map[string][]uint64 {
	t.Helper()
	top, err := pbDecode(raw)
	if err != nil {
		t.Fatal(err)
	}
	shapes := map[string][]uint64{}
	for _, f := range top {
		if f.num != 2 || f.wire != 2 {
			continue
		}
		md, err := pbDecode(f.raw)
		if err != nil {
			t.Fatal(err)
		}
		for _, fd := range md {
			if (fd.num != 1 && fd.num != 10) || fd.wire != 2 {
				continue
			}
			fields, err := pbDecode(fd.raw)
			if err != nil {
				t.Fatal(err)
			}
			var name string
			for _, x := range fields {
				if x.num == 1 && x.wire == 2 {
					name = string(x.raw)
				}
				if x.num == 3 && x.wire == 2 {
					ft, err := pbDecode(x.raw)
					if err != nil {
						t.Fatal(err)
					}
					for _, y := range ft {
						if y.num == 5 && y.wire == 2 {
							ma, err := pbDecode(y.raw)
							if err != nil {
								t.Fatal(err)
							}
							for _, z := range ma {
								if z.num == 1 && z.wire == 2 {
									dims, err := pbPackedUvarints(z.raw)
									if err != nil {
										t.Fatal(err)
									}
									shapes[name] = dims
								}
							}
						}
					}
				}
			}
		}
	}
	return shapes
}

func countMILOpsByType(t *testing.T, raw []byte) map[string]int {
	t.Helper()
	top, err := pbDecode(raw)
	if err != nil {
		t.Fatal(err)
	}
	counts := map[string]int{}
	for _, f := range top {
		if f.num != 502 || f.wire != 2 {
			continue
		}
		prog, err := pbDecode(f.raw)
		if err != nil {
			t.Fatal(err)
		}
		for _, pe := range prog {
			if pe.num != 2 || pe.wire != 2 {
				continue
			}
			fe, err := pbDecode(pe.raw)
			if err != nil {
				t.Fatal(err)
			}
			for _, fnf := range fe {
				if fnf.num != 2 || fnf.wire != 2 {
					continue
				}
				fn, err := pbDecode(fnf.raw)
				if err != nil {
					t.Fatal(err)
				}
				for _, bse := range fn {
					if bse.num != 3 || bse.wire != 2 {
						continue
					}
					be, err := pbDecode(bse.raw)
					if err != nil {
						t.Fatal(err)
					}
					for _, bf := range be {
						if bf.num != 2 || bf.wire != 2 {
							continue
						}
						blk, err := pbDecode(bf.raw)
						if err != nil {
							t.Fatal(err)
						}
						for _, op := range blk {
							if op.num != 3 || op.wire != 2 {
								continue
							}
							of, err := pbDecode(op.raw)
							if err != nil {
								t.Fatal(err)
							}
							for _, x := range of {
								if x.num == 1 && x.wire == 2 {
									counts[string(x.raw)]++
								}
							}
						}
					}
				}
			}
		}
	}
	return counts
}

func TestCoreMLProgramBucketRewrites(t *testing.T) {
	baseOps := countMILOpsByType(t, coremlProgram)
	if baseOps["transpose"] == 0 || baseOps["reshape"] == 0 {
		t.Fatalf("unexpected base CoreML ops: %v", baseOps)
	}
	specs := append([]coremlBucketSpec{
		{seqLen: maxPos, flatHeads: false},
		{seqLen: maxPos, flatHeads: true},
	}, coremlCompactSpecs[:]...)
	for _, spec := range specs {
		rewritten, err := coremlProgramForBucket(coremlProgram, spec.seqLen, spec.flatHeads)
		if err != nil {
			t.Fatalf("bucket %+v: %v", spec, err)
		}
		shapes := extractModelDescShapes(t, rewritten)
		s := uint64(spec.seqLen)
		want := map[string][]uint64{
			"x":      {1, s, hidden},
			"mask":   {1, 1, 1, s},
			"logits": {1, s, uint64(len(labels))},
		}
		if !reflect.DeepEqual(shapes, want) {
			t.Fatalf("bucket %+v shapes = %v, want %v", spec, shapes, want)
		}
		ops := countMILOpsByType(t, rewritten)
		if spec.flatHeads {
			if ops["transpose"] != 0 {
				t.Fatalf("flatHeads bucket %+v still has %d transpose ops", spec, ops["transpose"])
			}
			if ops["reshape"] != 1 {
				t.Fatalf("flatHeads bucket %+v reshape ops = %d, want 1 (mask)", spec, ops["reshape"])
			}
			if ops["split"] != layers || ops["concat"] != layers {
				t.Fatalf("flatHeads bucket %+v split=%d concat=%d, want %d each", spec, ops["split"], ops["concat"], layers)
			}
		} else {
			if ops["transpose"] != baseOps["transpose"] {
				t.Fatalf("plain bucket %+v transpose ops changed: got %d want %d", spec, ops["transpose"], baseOps["transpose"])
			}
		}
	}
}

func TestCoreMLBucketPolicyAndCachePaths(t *testing.T) {
	if got := coremlPrimarySpec("amd64"); got != (coremlBucketSpec{seqLen: maxPos, flatHeads: false, preferNE: false}) {
		t.Fatalf("amd64 primary spec changed: %+v", got)
	}
	if got := coremlPrimarySpec("arm64"); got != (coremlBucketSpec{seqLen: maxPos, flatHeads: true, preferNE: false}) {
		t.Fatalf("arm64 primary spec = %+v", got)
	}
	if coremlUseCompactBuckets("amd64", "Neural Engine") || coremlUseCompactBuckets("arm64", "GPU") || coremlUseCompactBuckets("arm64", "CPU") || !coremlUseCompactBuckets("arm64", "Neural Engine") {
		t.Fatal("unexpected compact bucket eligibility policy")
	}
	seen := map[string]bool{}
	all := append([]coremlBucketSpec{
		{seqLen: maxPos, flatHeads: false},
		{seqLen: maxPos, flatHeads: true},
	}, coremlCompactSpecs[:]...)
	for _, spec := range all {
		p := coremlCachePathFor("/tmp/model", spec)
		if seen[p] {
			t.Fatalf("duplicate CoreML cache path %s for %+v", p, spec)
		}
		seen[p] = true
	}
}

func maxSoftmaxProbDiff(a, b []float32, k int) float64 {
	n := len(a) / k
	maxDiff := 0.0
	for t := range n {
		ra, rb := a[t*k:(t+1)*k], b[t*k:(t+1)*k]
		ma, mb := ra[0], rb[0]
		for c := 1; c < k; c++ {
			if ra[c] > ma {
				ma = ra[c]
			}
			if rb[c] > mb {
				mb = rb[c]
			}
		}
		var sa, sb float64
		for c := range k {
			sa += math.Exp(float64(ra[c] - ma))
			sb += math.Exp(float64(rb[c] - mb))
		}
		for c := range k {
			pa := math.Exp(float64(ra[c]-ma)) / sa
			pb := math.Exp(float64(rb[c]-mb)) / sb
			if d := math.Abs(pa - pb); d > maxDiff {
				maxDiff = d
			}
		}
	}
	return maxDiff
}

func TestCoreMLBucketsMatchBaselineScoresAndRunConcurrently(t *testing.T) {
	if !coreml.Available || runtime.GOARCH != "arm64" {
		t.Skip("Apple Silicon CoreML test")
	}
	srcDir := os.Getenv("CCDX_TEST_PRIVACY_MODEL")
	if srcDir == "" {
		t.Skip("verified model files are supplied by native integration checks")
	}
	tmpDir := t.TempDir()
	for _, name := range Files {
		src := filepath.Join(srcDir, name)
		dst := filepath.Join(tmpDir, name)
		if err := os.Link(src, dst); err != nil {
			data, err := os.ReadFile(src)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(dst, data, 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
	m, err := Load(tmpDir)
	if err != nil {
		t.Fatal(err)
	}
	if m.ml == nil || m.ml.Device != "Neural Engine" {
		t.Skipf("CoreML Neural Engine unavailable (ml=%v, err=%v)", m.ml, m.MLErr)
	}
	for i, spec := range coremlCompactSpecs {
		if m.mlBuckets[i].Load() != nil {
			t.Fatalf("initial load blocked on compact bucket %d", spec.seqLen)
		}
	}
	m.compileCompactBuckets(m.openReadyCompactBuckets())
	for i, spec := range coremlCompactSpecs {
		if bm := m.mlBuckets[i].Load(); bm == nil || bm.SeqLen != spec.seqLen || bm.Device != "Neural Engine" {
			t.Fatalf("compact bucket %d (%+v) did not open on Neural Engine: %+v", i, spec, bm)
		}
	}
	legacy, err := openCoreMLSpec(tmpDir, m.net, coremlBucketSpec{seqLen: maxPos, flatHeads: false, preferNE: false}, true)
	if err != nil {
		t.Fatal(err)
	}
	email := strings.Join([]string{"reader", "example.org"}, "@")
	secret := strings.Join([]string{"Cedar", "Quartz", "27!"}, "")
	samples := []string{
		"测试用户的邮箱是 " + email + "，密码是 " + secret + "，请保密。",
		strings.Repeat("ordinary english sentence for testing compact buckets. ", 5) + "Contact " + email + " for details.",
		strings.Repeat("ordinary english sentence for testing medium buckets. ", 12) + "Contact " + email + " for details.",
		strings.Repeat("ordinary english sentence for testing larger buckets. ", 20) + "Contact " + email + " for details.",
		strings.Repeat("ordinary english sentence for testing full window buckets. ", 28) + "Contact " + email + " for details.",
	}
	wantBuckets := []int{128, 128, maxPos, maxPos, maxPos}
	for idx, text := range samples {
		toks := m.tok.encode(text)
		ids := make([]int, len(toks)+2)
		ids[0] = 0
		for i, tk := range toks {
			ids[i+1] = tk.id
		}
		ids[len(ids)-1] = 2
		ref, err := coremlLogits(legacy, m.net, ids)
		if err != nil {
			t.Fatal(err)
		}
		cm := m.coremlModelFor(len(ids))
		if cm.SeqLen != wantBuckets[idx] {
			t.Fatalf("sample %d (tokens=%d): bucket=%d, want %d", idx, len(ids), cm.SeqLen, wantBuckets[idx])
		}
		got, err := coremlLogits(cm, m.net, ids)
		if err != nil {
			t.Fatal(err)
		}
		diff := maxSoftmaxProbDiff(ref, got, m.net.labels)
		t.Logf("sample %d: tokens=%d bucket=%d maxSoftmaxProbDiff=%.9f", idx, len(ids), cm.SeqLen, diff)
		if diff >= 1e-6 {
			t.Fatalf("sample %d (tokens=%d, bucket=%d): maxSoftmaxProbDiff = %.9f >= 1e-6", idx, len(ids), cm.SeqLen, diff)
		}
	}

	// Verify weight.bin hardlinking kept all compiled buckets sharing one inode.
	primaryWeight := filepath.Join(coremlCachePathFor(tmpDir, coremlPrimarySpec(runtime.GOARCH)), "weights", "weight.bin")
	fiPrimary, err := os.Stat(primaryWeight)
	if err != nil {
		t.Fatal(err)
	}
	for _, spec := range coremlCompactSpecs {
		wPath := filepath.Join(coremlCachePathFor(tmpDir, spec), "weights", "weight.bin")
		fi, err := os.Stat(wPath)
		if err != nil {
			t.Fatal(err)
		}
		if !os.SameFile(fiPrimary, fi) {
			t.Fatalf("bucket %d weight.bin was not hardlinked to primary weights", spec.seqLen)
		}
	}

	// Verify a subsequent warm load sees all compact buckets already ANE-ready.
	m2, err := Load(tmpDir)
	if err != nil {
		t.Fatal(err)
	}
	if missing := m2.openReadyCompactBuckets(); len(missing) != 0 {
		t.Fatalf("warm reload had unready compact buckets: %v", missing)
	}
	for i, spec := range coremlCompactSpecs {
		if bm := m2.mlBuckets[i].Load(); bm == nil || bm.SeqLen != spec.seqLen {
			t.Fatalf("warm reload bucket %d (%+v) missing: %+v", i, spec, bm)
		}
	}

	// Stress 2-slot concurrent predictions under -race on multi-window and multi-text inputs.
	longText := strings.Repeat("第1行包含普通说明文字，测试用户的邮箱是 "+email+"。\n", 60)
	wantLong, _, ok := m.FindContext(context.Background(), longText, false)
	if !ok || len(wantLong) == 0 {
		t.Fatal("reference longText find failed")
	}
	var wg sync.WaitGroup
	for range 6 {
		wg.Go(func() {
			gotLong, _, complete := m.FindContext(context.Background(), longText, false)
			if !complete || !reflect.DeepEqual(gotLong, wantLong) {
				t.Errorf("concurrent multi-window result mismatch")
			}
			gotBatch, _, batchOK := m.FindTextsPlanned(context.Background(), samples, false, nil)
			if !batchOK || len(gotBatch) != len(samples) {
				t.Errorf("concurrent FindTextsPlanned failed")
			}
		})
	}
	wg.Wait()
}
