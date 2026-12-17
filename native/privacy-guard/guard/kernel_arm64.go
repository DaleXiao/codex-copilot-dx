package guard

import (
	"math"

	"golang.org/x/sys/cpu"
)

// matmulU8Params matches the field offsets read by matmulColsUsdot in kernel_arm64.s.
type matmulU8Params struct {
	a          *uint8   // offset 0
	b          *int8    // offset 8
	out        *float32 // offset 16
	xsum       *int32   // offset 24
	zp         *int32   // offset 32
	wsum       *int32   // offset 40
	wscale     *float32 // offset 48
	bias       *float32 // offset 56 (nil if no bias)
	k          int      // offset 64 (multiple of 16)
	n          int      // offset 72 (output row stride)
	rows       int      // offset 80 (rEnd - rStart)
	cols4      int      // offset 88 ((cEnd - cStart) / 4)
	offsetBias int32    // offset 96
	kxz        int32    // offset 100
	xs         float32  // offset 104
}

//go:noescape
func matmulColsUsdot(p *matmulU8Params)

//go:noescape
func gemm4x4usdot(a *uint8, b *int8, k int, out *[16]int32)

//go:noescape
func dot4usdot(a *uint8, b *int8, k int, out *[4]int32)

//go:noescape
func gemm4x4sdot(a, b *int8, k int, out *[16]int32)

//go:noescape
func dot4sdot(a, b *int8, k int, out *[4]int32)

//go:noescape
func scoresT(q, kt *float32, np int, out *float32)

//go:noescape
func scores4T(q, kt *float32, np int, out *float32)

//go:noescape
func mix32(c, p, v *float32, n int)

//go:noescape
func mix2(c, p0, p1, v *float32, n int)

//go:noescape
func maxF32NEON(p *float32, n int) float32

//go:noescape
func expfSubMaxNEON(p *float32, n4 int, mx float32)

//go:noescape
func scaleF32NEON(p *float32, n int, inv float32)

//go:noescape
func geluSmoothNEON(x, bias, smooth *float32, n4 int)

//go:noescape
func minMaxF32NEON(x *float32, n4 int) (lo, hi float32)

//go:noescape
func quantRowNEON(x *float32, n16 int, scale float32, zp int32, q *uint8, s *int8) int32

func init() {
	if cpu.ARM64.HasI8MM {
		registerInt8Kernel(int8Kernel{
			name:   "arm64-usdot-4x4",
			u8s8:   true,
			mr:     4,
			nr:     4,
			kAlign: 16,
			tileU8: func(a []uint8, b []int8, k int, out []int32) {
				_ = a[4*k-1]
				_ = b[4*k-1]
				_ = out[15]
				gemm4x4usdot(&a[0], &b[0], k, (*[16]int32)(out))
			},
			dot4U8: func(a []uint8, b []int8, out *[4]int32) {
				_ = b[4*len(a)-1]
				dot4usdot(&a[0], &b[0], len(a), out)
			},
			blockU8: func(q []uint8, w []int8, k, n, rStart, rEnd, cStart, cEnd int, xsum, zp, wsum []int32, wscale, bias, out []float32, xs float32, xz, offsetBias int32) {
				rows := rEnd - rStart
				cols4 := (cEnd - cStart) / 4
				if rows <= 0 || cols4 <= 0 || k <= 0 {
					return
				}
				_ = q[rEnd*k-1]
				_ = w[cEnd*k-1]
				_ = xsum[rEnd-1]
				_ = zp[cEnd-1]
				_ = wsum[cEnd-1]
				_ = wscale[cEnd-1]
				_ = out[(rEnd-1)*n+cEnd-1]
				var biasPtr *float32
				if len(bias) > 0 {
					_ = bias[cEnd-1]
					biasPtr = &bias[cStart]
				}
				params := matmulU8Params{
					a:          &q[rStart*k],
					b:          &w[cStart*k],
					out:        &out[rStart*n+cStart],
					xsum:       &xsum[rStart],
					zp:         &zp[cStart],
					wsum:       &wsum[cStart],
					wscale:     &wscale[cStart],
					bias:       biasPtr,
					k:          k,
					n:          n,
					rows:       rows,
					cols4:      cols4,
					offsetBias: offsetBias,
					kxz:        int32(k) * xz,
					xs:         xs,
				}
				matmulColsUsdot(&params)
			},
		})
	}
	if cpu.ARM64.HasASIMDDP {
		dot4fast = func(a, b []int8, out *[4]int32) {
			_ = b[4*len(a)-1]
			dot4sdot(&a[0], &b[0], len(a), out)
		}
		registerInt8Kernel(int8Kernel{
			name:   "arm64-sdot-4x4",
			u8s8:   false,
			mr:     4,
			nr:     4,
			kAlign: 16,
			tileS8: func(a, b []int8, k int, out []int32) {
				_ = a[4*k-1]
				_ = b[4*k-1]
				_ = out[15]
				gemm4x4sdot(&a[0], &b[0], k, (*[16]int32)(out))
			},
			dot4S8: dot4fast,
		})
	}

	// NEON is part of every arm64 target Go supports.
	scoresFast = func(q *[32]float32, kt []float32, out []float32) {
		_ = kt[32*len(out)-1]
		scoresT(&q[0], &kt[0], len(out), &out[0])
	}
	scores4Fast = func(q *[4][32]float32, kt []float32, np int, out []float32) {
		_ = kt[32*np-1]
		_ = out[4*np-1]
		scores4T(&q[0][0], &kt[0], np, &out[0])
	}
	mixFast = func(c *[32]float32, p, v []float32) {
		_ = v[32*len(p)-1]
		mix32(&c[0], &p[0], &v[0], len(p))
	}
	mix2Fast = func(c *[2][32]float32, p0, p1, v []float32) {
		n := len(p0)
		if n == 0 {
			return
		}
		_ = p1[n-1]
		_ = v[32*n-1]
		mix2(&c[0][0], &p0[0], &p1[0], &v[0], n)
	}
	softmaxFast = func(ps []float32) {
		n := len(ps)
		if n < 8 {
			softmaxScalar(ps)
			return
		}
		mx := maxF32NEON(&ps[0], n)
		n4 := n &^ 3
		expfSubMaxNEON(&ps[0], n4, mx)
		for u := n4; u < n; u++ {
			ps[u] = expf(ps[u] - mx)
		}
		// Sum sequentially to preserve exact float32 rounding order vs scalar softmax.
		var sum float32
		for _, e := range ps {
			sum += e
		}
		scaleF32NEON(&ps[0], n, 1/sum)
	}
	geluSmoothFast = func(x, bias, smooth []float32) {
		n := len(x)
		_ = bias[n-1]
		_ = smooth[n-1]
		n4 := n &^ 3
		if n4 > 0 {
			geluSmoothNEON(&x[0], &bias[0], &smooth[0], n4)
		}
		for i := n4; i < n; i++ {
			x[i] = gelu(x[i]+bias[i]) * smooth[i]
		}
	}
	minMaxFast = func(x []float32) (lo, hi float32) {
		n := len(x)
		n4 := n &^ 3
		if n4 > 0 {
			lo, hi = minMaxF32NEON(&x[0], n4)
		}
		for i := n4; i < n; i++ {
			v := x[i]
			if v < lo {
				lo = v
			} else if v > hi {
				hi = v
			}
		}
		return lo, hi
	}
	quantRowFast = func(x []float32, scale float32, zp int32, q []uint8, s []int8) int32 {
		n := len(x)
		if n == 0 {
			return 0
		}
		_ = q[n-1]
		var sp *int8
		if len(s) > 0 {
			_ = s[n-1]
			sp = &s[0]
		}
		n16 := n &^ 15
		var sum int32
		if n16 > 0 {
			sum = quantRowNEON(&x[0], n16, scale, zp, &q[0], sp)
		}
		for i := n16; i < n; i++ {
			rv := int32(math.RoundToEven(float64(x[i]/scale))) + zp
			if rv < 0 {
				rv = 0
			} else if rv > 255 {
				rv = 255
			}
			q[i] = uint8(rv)
			if len(s) > 0 {
				s[i] = int8(rv - 128)
			}
			sum += rv
		}
		return sum
	}
}
