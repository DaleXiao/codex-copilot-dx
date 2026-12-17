//go:build arm64

package guard

import (
	"math"
	"testing"
	"unsafe"
)

func TestMatmulU8ParamsOffsets(t *testing.T) {
	var p matmulU8Params
	checks := []struct {
		name string
		got  uintptr
		want uintptr
	}{
		{"a", unsafe.Offsetof(p.a), 0},
		{"b", unsafe.Offsetof(p.b), 8},
		{"out", unsafe.Offsetof(p.out), 16},
		{"xsum", unsafe.Offsetof(p.xsum), 24},
		{"zp", unsafe.Offsetof(p.zp), 32},
		{"wsum", unsafe.Offsetof(p.wsum), 40},
		{"wscale", unsafe.Offsetof(p.wscale), 48},
		{"bias", unsafe.Offsetof(p.bias), 56},
		{"k", unsafe.Offsetof(p.k), 64},
		{"n", unsafe.Offsetof(p.n), 72},
		{"rows", unsafe.Offsetof(p.rows), 80},
		{"cols4", unsafe.Offsetof(p.cols4), 88},
		{"offsetBias", unsafe.Offsetof(p.offsetBias), 96},
		{"kxz", unsafe.Offsetof(p.kxz), 100},
		{"xs", unsafe.Offsetof(p.xs), 104},
	}
	for _, tc := range checks {
		if tc.got != tc.want {
			t.Fatalf("matmulU8Params.%s offset = %d, want %d", tc.name, tc.got, tc.want)
		}
	}
}

func TestMatmulBlockU8BitExactAcrossShapes(t *testing.T) {
	var usdotKern *int8Kernel
	for i := range int8Kernels {
		if int8Kernels[i].blockU8 != nil {
			usdotKern = &int8Kernels[i]
			break
		}
	}
	if usdotKern == nil {
		t.Skip("arm64-usdot block kernel not registered on this CPU")
	}

	saved := int8Kernels
	savedDot4 := dot4fast
	defer func() {
		int8Kernels = saved
		dot4fast = savedDot4
	}()

	for _, k := range []int{16, 32, 48, 384} {
		for _, n := range []int{4, 21} {
			m := qmat{
				k:     k,
				n:     n,
				w:     make([]int8, n*k),
				scale: make([]float32, n),
				zp:    make([]int32, n),
				sum:   make([]int32, n),
			}
			for c := 0; c < n; c++ {
				m.scale[c] = 0.01 * float32(c+1)
				if c%3 == 0 {
					m.scale[c] = -m.scale[c]
				}
				m.zp[c] = int32(c%7) - 3
				for i := 0; i < k; i++ {
					v := int8(((c*29 + i*37 + 13) % 256) - 128)
					m.w[c*k+i] = v
					m.sum[c] += int32(v)
				}
			}
			bias := make([]float32, n)
			for c := range bias {
				bias[c] = float32(c-10) * 0.125
			}

			for _, rows := range []int{1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 13, 64, 69} {
				x := make([]float32, rows*k)
				for i := range x {
					x[i] = float32(((i*19 + rows*7) % 59) - 29) * 0.125
				}
				for _, withBias := range []bool{false, true} {
					var b []float32
					if withBias {
						b = bias
					}
					ws := acquireWorkspace()
					int8Kernels = nil
					dot4fast = nil
					want := make([]float32, rows*n)
					m.matmulWork(x, rows, 2, want, b, ws)

					int8Kernels = []int8Kernel{*usdotKern}
					got := make([]float32, rows*n)
					m.matmulWork(x, rows, 4, got, b, ws)
					releaseWorkspace(ws)

					for i := range want {
						if math.Float32bits(got[i]) != math.Float32bits(want[i]) {
							t.Fatalf("k=%d n=%d rows=%d bias=%v idx=%d: got=%g (%#x), want=%g (%#x)",
								k, n, rows, withBias, i, got[i], math.Float32bits(got[i]), want[i], math.Float32bits(want[i]))
						}
					}
				}
			}
		}
	}
}
