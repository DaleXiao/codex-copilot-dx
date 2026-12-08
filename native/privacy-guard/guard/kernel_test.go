package guard

import (
	"math"
	"math/rand"
	"os"
	"path/filepath"
	"testing"
)

func TestWorkspaceReleaseClearsBeyondCurrentSliceLength(t *testing.T) {
	ws := &inferWorkspace{}
	long := ws.f32(0, &ws.qkv, 8)
	for i := range long {
		long[i] = 1
	}
	ws.f32(0, &ws.qkv, 2)
	releaseWorkspace(ws)
	for i, v := range long {
		if v != 0 {
			t.Fatalf("workspace retained value at index %d", i)
		}
	}
}

func TestRegisteredInt8KernelsMatchScalarReference(t *testing.T) {
	if len(int8Kernels) == 0 {
		t.Skip("no architecture-specific int8 kernels registered")
	}
	for _, kern := range int8Kernels {
		t.Run(kern.name, func(t *testing.T) {
			for _, k := range []int{kern.kAlign, kern.kAlign * 3, 384, 1536} {
				if k%kern.kAlign != 0 {
					continue
				}
				// Test full tile (mr x nr) with deterministic pseudo-random + extreme values.
				rows := kern.mr
				cols := kern.nr
				b := make([]int8, cols*k)
				for i := range b {
					switch i % 7 {
					case 0:
						b[i] = -128
					case 1:
						b[i] = 127
					default:
						b[i] = int8((i*37 + 13) - 128)
					}
				}
				if kern.u8s8 {
					a := make([]uint8, rows*k)
					for i := range a {
						switch i % 5 {
						case 0:
							a[i] = 255
						case 1:
							a[i] = 0
						case 2:
							a[i] = 128
						default:
							a[i] = uint8(i*53 + 19)
						}
					}
					if kern.tileU8 != nil {
						got := make([]int32, rows*cols)
						kern.tileU8(a, b, k, got)
						for r := 0; r < rows; r++ {
							for c := 0; c < cols; c++ {
								want := dotU8S8(a[r*k:(r+1)*k], b[c*k:(c+1)*k])
								if got[r*cols+c] != want {
									t.Fatalf("k=%d tile[%d,%d]: got %d, want %d", k, r, c, got[r*cols+c], want)
								}
							}
						}
					}
					if kern.dot4U8 != nil {
						var got [4]int32
						kern.dot4U8(a[:k], b[:4*k], &got)
						for c := 0; c < 4; c++ {
							want := dotU8S8(a[:k], b[c*k:(c+1)*k])
							if got[c] != want {
								t.Fatalf("k=%d dot4[%d]: got %d, want %d", k, c, got[c], want)
							}
						}
					}
				} else {
					a := make([]int8, rows*k)
					for i := range a {
						switch i % 5 {
						case 0:
							a[i] = -128
						case 1:
							a[i] = 127
						case 2:
							a[i] = 0
						default:
							a[i] = int8((i*53 + 19) - 128)
						}
					}
					if kern.tileS8 != nil {
						got := make([]int32, rows*cols)
						kern.tileS8(a, b, k, got)
						for r := 0; r < rows; r++ {
							for c := 0; c < cols; c++ {
								want := dot(a[r*k:(r+1)*k], b[c*k:(c+1)*k])
								if got[r*cols+c] != want {
									t.Fatalf("k=%d tile[%d,%d]: got %d, want %d", k, r, c, got[r*cols+c], want)
								}
							}
						}
					}
					if kern.dot4S8 != nil {
						var got [4]int32
						kern.dot4S8(a[:k], b[:4*k], &got)
						for c := 0; c < 4; c++ {
							want := dot(a[:k], b[c*k:(c+1)*k])
							if got[c] != want {
								t.Fatalf("k=%d dot4[%d]: got %d, want %d", k, c, got[c], want)
							}
						}
					}
				}
			}
		})
	}
}

func TestMatmulEveryRegisteredKernelMatchesScalar(t *testing.T) {
	saved := int8Kernels
	savedDot4 := dot4fast
	defer func() {
		int8Kernels = saved
		dot4fast = savedDot4
	}()

	const k, n, rows = 64, 21, 11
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
		m.zp[c] = int32(c%5) - 2
		for r := 0; r < k; r++ {
			v := int8(((c*17 + r*31) % 256) - 128)
			m.w[c*k+r] = v
			m.sum[c] += int32(v)
		}
	}
	x := make([]float32, rows*k)
	for i := range x {
		x[i] = float32((i%29)-14) * 0.25
	}
	bias := make([]float32, n)
	for c := range bias {
		bias[c] = float32(c-10) * 0.125
	}

	// Scalar baseline
	int8Kernels = nil
	dot4fast = nil
	ws := acquireWorkspace()
	want := make([]float32, rows*n)
	m.matmulWork(x, rows, 2, want, bias, ws)
	releaseWorkspace(ws)

	for _, kern := range saved {
		t.Run(kern.name, func(t *testing.T) {
			int8Kernels = []int8Kernel{kern}
			dot4fast = nil
			ws := acquireWorkspace()
			got := make([]float32, rows*n)
			m.matmulWork(x, rows, 4, got, bias, ws)
			releaseWorkspace(ws)
			for i := range want {
				if got[i] != want[i] {
					t.Fatalf("mismatch at %d: got %g, want %g", i, got[i], want[i])
				}
			}
		})
	}
}

func TestSIMDSoftmaxAndGeluMatchScalar(t *testing.T) {
	// Test softmax across vector-aligned and odd sizes, including extreme negative tails.
	for _, n := range []int{1, 3, 4, 7, 8, 15, 16, 19, 31, 64, 129, 512} {
		in := make([]float32, n)
		for i := range in {
			switch i % 11 {
			case 0:
				in[i] = -200 // below -87.3 clamp
			case 1:
				in[i] = -87.35
			case 2:
				in[i] = -87.25
			case 3:
				in[i] = 12.5
			default:
				in[i] = float32(math.Sin(float64(i)*1.3)) * 8
			}
		}
		got := append([]float32(nil), in...)
		want := append([]float32(nil), in...)
		softmax(got)
		softmaxScalar(want)
		var maxDiff float64
		for i := range got {
			if math.IsNaN(float64(got[i])) || math.IsInf(float64(got[i]), 0) {
				t.Fatalf("softmax(n=%d)[%d] is non-finite: %v", n, i, got[i])
			}
			d := math.Abs(float64(got[i] - want[i]))
			if d > maxDiff {
				maxDiff = d
			}
		}
		if maxDiff > 1e-6 {
			t.Fatalf("softmax(n=%d) max diff %g > 1e-6", n, maxDiff)
		}
	}

	// Test geluSmoothRow across aligned and odd sizes, including extreme +/- inputs.
	for _, n := range []int{1, 3, 4, 7, 8, 15, 16, 33, inter} {
		x := make([]float32, n)
		bias := make([]float32, n)
		smooth := make([]float32, n)
		for i := range x {
			switch i % 13 {
			case 0:
				x[i] = -30 // -a*a << -87.3
			case 1:
				x[i] = 30
			case 2:
				x[i] = 0
			default:
				x[i] = float32(math.Cos(float64(i)*0.7)) * 6
			}
			bias[i] = float32(math.Sin(float64(i)*0.3)) * 0.5
			smooth[i] = 0.5 + float32(i%5)*0.25
		}
		got := append([]float32(nil), x...)
		want := append([]float32(nil), x...)
		geluSmoothRow(got, bias, smooth)
		geluSmoothScalar(want, bias, smooth)
		var maxDiff float64
		for i := range got {
			if math.IsNaN(float64(got[i])) || math.IsInf(float64(got[i]), 0) {
				t.Fatalf("geluSmooth(n=%d)[%d] is non-finite: %v", n, i, got[i])
			}
			d := math.Abs(float64(got[i] - want[i]))
			if d > maxDiff {
				maxDiff = d
			}
		}
		if maxDiff > 2e-6 {
			t.Fatalf("geluSmooth(n=%d) max diff %g > 2e-6", n, maxDiff)
		}
	}
}

func TestAttentionSIMDScoresAndMixMatchScalar(t *testing.T) {
	var q [32]float32
	for i := range q {
		q[i] = float32(i-16) * 0.125
	}
	for _, np := range []int{16, 32, 64, 512} {
		kt := make([]float32, 32*np)
		for i := range kt {
			kt[i] = float32(math.Sin(float64(i)*0.17)) * 0.5
		}
		got := make([]float32, np)
		scores(&q, kt, got)

		saved := scoresFast
		scoresFast = nil
		want := make([]float32, np)
		scores(&q, kt, want)
		scoresFast = saved

		for i := range got {
			if d := math.Abs(float64(got[i] - want[i])); d > 1e-5 {
				t.Fatalf("scores(np=%d)[%d]: got %g want %g (diff %g)", np, i, got[i], want[i], d)
			}
		}
	}
	for _, n := range []int{1, 7, 16, 65, 512} {
		p := make([]float32, n)
		v := make([]float32, n*32)
		for i := range p {
			p[i] = 1 / float32(n)
		}
		for i := range v {
			v[i] = float32(math.Cos(float64(i)*0.23)) * 2
		}
		var got, want [32]float32
		mix(&got, p, v)
		saved := mixFast
		mixFast = nil
		mix(&want, p, v)
		mixFast = saved
		for i := range got {
			if d := math.Abs(float64(got[i] - want[i])); d > 1e-5 {
				t.Fatalf("mix(n=%d)[%d]: got %g want %g (diff %g)", n, i, got[i], want[i], d)
			}
		}
	}
	if scores4Fast != nil {
		var qs4 [4][32]float32
		for r := range qs4 {
			for i := range qs4[r] {
				qs4[r][i] = float32((r+1)*(i-16)) * 0.0625
			}
		}
		for _, np := range []int{16, 32, 64, 512} {
			kt := make([]float32, 32*np)
			for i := range kt {
				kt[i] = float32(math.Sin(float64(i)*0.19)) * 0.5
			}
			got := make([]float32, 4*np)
			scores4Fast(&qs4, kt, np, got)

			saved := scoresFast
			scoresFast = nil
			for r := 0; r < 4; r++ {
				want := make([]float32, np)
				scores(&qs4[r], kt, want)
				for i := range want {
					if d := math.Abs(float64(got[r*np+i] - want[i])); d > 1e-5 {
						t.Fatalf("scores4(np=%d)[%d,%d]: got %g want %g (diff %g)", np, r, i, got[r*np+i], want[i], d)
					}
				}
			}
			scoresFast = saved
		}
	}
	if mix2Fast != nil {
		for _, n := range []int{1, 7, 16, 65, 512} {
			p0 := make([]float32, n)
			p1 := make([]float32, n)
			v := make([]float32, n*32)
			for i := range p0 {
				p0[i] = float32(i+1) / float32(n*(n+1)/2)
				p1[i] = float32(n-i) / float32(n*(n+1)/2)
			}
			for i := range v {
				v[i] = float32(math.Sin(float64(i)*0.29)) * 2
			}
			var got [2][32]float32
			mix2Fast(&got, p0, p1, v)
			saved := mixFast
			mixFast = nil
			var w0, w1 [32]float32
			mix(&w0, p0, v)
			mix(&w1, p1, v)
			mixFast = saved
			for i := 0; i < 32; i++ {
				if d := math.Abs(float64(got[0][i] - w0[i])); d > 1e-5 {
					t.Fatalf("mix2(n=%d)[0,%d]: got %g want %g (diff %g)", n, i, got[0][i], w0[i], d)
				}
				if d := math.Abs(float64(got[1][i] - w1[i])); d > 1e-5 {
					t.Fatalf("mix2(n=%d)[1,%d]: got %g want %g (diff %g)", n, i, got[1][i], w1[i], d)
				}
			}
		}
	}
}

func TestQuantSIMDBitExact(t *testing.T) {
	if minMaxFast == nil && quantRowFast == nil {
		t.Skip("no SIMD quant hooks registered")
	}
	for _, n := range []int{1, 3, 15, 16, 17, 31, 32, 384, 1536} {
		x := make([]float32, n)
		for i := range x {
			switch i % 9 {
			case 0:
				x[i] = -3.5 // exact half-integer when scale=1
			case 1:
				x[i] = -2.5
			case 2:
				x[i] = -1.5
			case 3:
				x[i] = -0.5
			case 4:
				x[i] = 0.5
			case 5:
				x[i] = 1.5
			case 6:
				x[i] = 2.5
			case 7:
				x[i] = 3.5
			default:
				x[i] = float32(math.Sin(float64(i)*0.73)) * 12.3
			}
		}
		for _, needS := range []bool{false, true} {
			qGot := make([]uint8, n)
			sGot := make([]int8, n)
			xsumGot := make([]int32, 1)
			scaleGot, zpGot := quantInto(x, 1, n, 1, qGot, sGot, xsumGot, needS)

			savedMM, savedQR := minMaxFast, quantRowFast
			minMaxFast, quantRowFast = nil, nil
			qWant := make([]uint8, n)
			sWant := make([]int8, n)
			xsumWant := make([]int32, 1)
			scaleWant, zpWant := quantInto(x, 1, n, 1, qWant, sWant, xsumWant, needS)
			minMaxFast, quantRowFast = savedMM, savedQR

			if scaleGot != scaleWant || zpGot != zpWant || xsumGot[0] != xsumWant[0] {
				t.Fatalf("n=%d needS=%v: header mismatch got (%g,%d,%d) want (%g,%d,%d)",
					n, needS, scaleGot, zpGot, xsumGot[0], scaleWant, zpWant, xsumWant[0])
			}
			for i := range qGot {
				if qGot[i] != qWant[i] {
					t.Fatalf("n=%d needS=%v q[%d]: got %d want %d (x=%g scale=%g zp=%d)",
						n, needS, i, qGot[i], qWant[i], x[i], scaleGot, zpGot)
				}
				if needS && sGot[i] != sWant[i] {
					t.Fatalf("n=%d s[%d]: got %d want %d", n, i, sGot[i], sWant[i])
				}
			}
		}
	}
}

func TestMatmulWorkFusedBiasBitExact(t *testing.T) {
	// Guards against ARM64 FMA contraction (FMADDS) inside fused bias matmulWork:
	// fused bias must match unfused matmul + separate bias addition bit-for-bit
	// across tiled rows, dot4 tail rows, and 1..3 remainder columns.
	rng := rand.New(rand.NewSource(20261208))
	const (
		rows = 9  // covers mr=4 tiles (8 rows) + dot4 tail (1 row)
		k    = 64 // aligned for all SIMD tiers
		n    = 11 // covers 4-col strips (8 cols) + 3 remainder cols
	)
	raw := make([]byte, k*n)
	for i := range raw {
		raw[i] = byte(rng.Intn(256))
	}
	sc := make([]float32, n)
	zBytes := make([]byte, n)
	bias := make([]float32, n)
	for c := 0; c < n; c++ {
		sc[c] = (rng.Float32() + 0.1) * 0.0137
		zBytes[c] = byte(int8(rng.Intn(5) - 2))
		bias[c] = (rng.Float32() - 0.5) * 1.7321
	}
	m := qmat{
		k:     k,
		n:     n,
		w:     make([]int8, n*k),
		sum:   make([]int32, n),
		scale: sc,
		zp:    make([]int32, n),
	}
	transposeQMat(&m, raw, zBytes)

	x := make([]float32, rows*k)
	for i := range x {
		x[i] = (rng.Float32() - 0.5) * 4.321
	}

	ws := acquireWorkspace()
	defer releaseWorkspace(ws)

	fused := make([]float32, rows*n)
	m.matmulWork(x, rows, 1, fused, bias, ws)

	unfused := make([]float32, rows*n)
	m.matmulWork(x, rows, 1, unfused, nil, ws)
	for r := 0; r < rows; r++ {
		for c := 0; c < n; c++ {
			unfused[r*n+c] += bias[c]
		}
	}

	for i := range fused {
		if math.Float32bits(fused[i]) != math.Float32bits(unfused[i]) {
			t.Fatalf("idx=%d fused=%g (%08x) != unfused=%g (%08x)",
				i, fused[i], math.Float32bits(fused[i]), unfused[i], math.Float32bits(unfused[i]))
		}
	}
}

func TestRealModelSIMDParityWithScalar(t *testing.T) {
	dir := os.Getenv("CCDX_TEST_PRIVACY_MODEL")
	if dir == "" {
		t.Skip("verified model files are supplied by native integration checks")
	}
	tok, err := loadTokenizer(filepath.Join(dir, "tokenizer.json"))
	if err != nil {
		t.Fatal(err)
	}
	nt, err := loadNet(filepath.Join(dir, "model_int8.onnx"))
	if err != nil {
		t.Fatal(err)
	}
	text := "The password is my-private-passphrase. 张三的邮箱是 private.sample@example.com。"
	toks := tok.encode(text)
	ids := make([]int, len(toks)+2)
	ids[0] = 0
	for i, tk := range toks {
		ids[i+1] = tk.id
	}
	ids[len(ids)-1] = 2

	got := nt.logits(ids, 4)

	// Compare against the v1.3.12 baseline (single-row scoresT/mix32 + scalar
	// int8/softmax/gelu/quant) to guarantee bit-exact parity across all 12 layers.
	savedKernels := int8Kernels
	savedDot4 := dot4fast
	savedScores4 := scores4Fast
	savedMix2 := mix2Fast
	savedSoft := softmaxFast
	savedGelu := geluSmoothFast
	savedMM := minMaxFast
	savedQR := quantRowFast
	defer func() {
		int8Kernels = savedKernels
		dot4fast = savedDot4
		scores4Fast = savedScores4
		mix2Fast = savedMix2
		softmaxFast = savedSoft
		geluSmoothFast = savedGelu
		minMaxFast = savedMM
		quantRowFast = savedQR
	}()
	int8Kernels = nil
	dot4fast = nil
	scores4Fast = nil
	mix2Fast = nil
	softmaxFast = nil
	geluSmoothFast = nil
	minMaxFast = nil
	quantRowFast = nil
	want := nt.logits(ids, 1)

	for i := range got {
		if got[i] != want[i] {
			t.Fatalf("logit[%d] not bit-exact with baseline: got %g (%08x), want %g (%08x)",
				i, got[i], math.Float32bits(got[i]), want[i], math.Float32bits(want[i]))
		}
	}
}
