package ppocr

import (
	"math"
	"testing"
)

func TestKernMatchesReference(t *testing.T) {
	const (
		k   = 37
		ldc = 24
	)
	a := make([]float32, mr*k)
	b := make([]float32, nr*k)
	for i := range a {
		a[i] = float32((i%11)-5) * 0.125
	}
	for i := range b {
		b[i] = float32((i%13)-6) * 0.25
	}
	want := make([]float32, mr*ldc)
	got := make([]float32, mr*ldc)
	for i := range want {
		v := float32(i%7) * 0.5
		want[i] = v
		got[i] = v
	}
	kernGo(a, b, want, k, ldc)
	kern(a, b, got, k, ldc)
	for i := range want {
		if diff := math.Abs(float64(want[i] - got[i])); diff > 1e-4 {
			t.Fatalf("kern mismatch at %d: got %v want %v (diff %v)", i, got[i], want[i], diff)
		}
	}
}

func TestGemmMatchesNaive(t *testing.T) {
	const (
		m = 7
		n = 21
		k = 19
	)
	a := make([]float32, m*k)
	b := make([]float32, k*n)
	bias := make([]float32, m)
	for i := range a {
		a[i] = float32((i%9)-4) * 0.2
	}
	for i := range b {
		b[i] = float32((i%7)-3) * 0.3
	}
	for i := range bias {
		bias[i] = float32(i) * 0.1
	}
	got := make([]float32, m*n)
	gemm(packA(a, m, k, k), n, packRows(b, n), got, n, bias, actRelu)
	for i := 0; i < m; i++ {
		for j := 0; j < n; j++ {
			sum := bias[i]
			for t0 := 0; t0 < k; t0++ {
				sum += a[i*k+t0] * b[t0*n+j]
			}
			if sum < 0 {
				sum = 0
			}
			if diff := math.Abs(float64(got[i*n+j] - sum)); diff > 1e-3 {
				t.Fatalf("gemm[%d,%d] = %v, want %v", i, j, got[i*n+j], sum)
			}
		}
	}
}

func TestDictOf(t *testing.T) {
	yml := []byte("PostProcess:\n  name: CTCLabelDecode\n  character_dict:\n  - 'a'\n  - ''''\n  - 0\nOther: true\n")
	chars, err := dictOf(yml)
	if err != nil {
		t.Fatalf("dictOf error: %v", err)
	}
	want := []string{"", "a", "'", "0", " "}
	if len(chars) != len(want) {
		t.Fatalf("len(chars) = %d, want %d (%v)", len(chars), len(want), chars)
	}
	for i := range want {
		if chars[i] != want[i] {
			t.Fatalf("chars[%d] = %q, want %q", i, chars[i], want[i])
		}
	}
}
