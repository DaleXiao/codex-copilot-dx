package guard

import "math"

// int8Kernel describes one architecture-specific quantized GEMM microkernel.
// Registered in priority order by kernel_*.go; selectInt8Kernel picks the
// highest-priority kernel whose kAlign divides the inner dimension k.
type int8Kernel struct {
	name    string
	u8s8    bool // true: takes raw uint8 activations (no q-128 shift)
	mr      int  // tile height in rows (1..4)
	nr      int  // tile width in columns (4 or 8)
	kAlign  int  // required multiple of k
	tileU8  func(a []uint8, b []int8, k int, out []int32)
	dot4U8  func(a []uint8, b []int8, out *[4]int32)
	tileS8  func(a []int8, b []int8, k int, out []int32)
	dot4S8  func(a []int8, b []int8, out *[4]int32)
	blockU8 func(q []uint8, w []int8, k, n, rStart, rEnd, cStart, cEnd int, xsum, zp, wsum []int32, wscale, bias, out []float32, xs float32, xz, offsetBias int32)
}

var int8Kernels []int8Kernel

func registerInt8Kernel(k int8Kernel) {
	int8Kernels = append(int8Kernels, k)
}

func selectInt8Kernel(k int) *int8Kernel {
	if k <= 0 {
		return nil
	}
	for i := range int8Kernels {
		if k%int8Kernels[i].kAlign == 0 {
			return &int8Kernels[i]
		}
	}
	return nil
}

// dot4fast, where the CPU has the instructions for it (kernel_*.go), sets
// out[j] to the dot product of a with b[j*len(a):(j+1)*len(a)], for
// len(a) a multiple of 32.
var dot4fast func(a, b []int8, out *[4]int32)

// dot4 is dot4fast, or the same in Go.
func dot4(a, b []int8, out *[4]int32) {
	k := len(a)
	if dot4fast != nil && k%32 == 0 && k > 0 {
		dot4fast(a, b, out)
		return
	}
	for j := range out {
		out[j] = dot(a, b[j*k:j*k+k])
	}
}

func dotU8S8(a []uint8, b []int8) int32 {
	b = b[:len(a)]
	var s0, s1, s2, s3 int32
	i := 0
	for ; i+4 <= len(a); i += 4 {
		s0 += int32(a[i]) * int32(b[i])
		s1 += int32(a[i+1]) * int32(b[i+1])
		s2 += int32(a[i+2]) * int32(b[i+2])
		s3 += int32(a[i+3]) * int32(b[i+3])
	}
	for ; i < len(a); i++ {
		s0 += int32(a[i]) * int32(b[i])
	}
	return s0 + s1 + s2 + s3
}

func dot(a, b []int8) int32 {
	b = b[:len(a)]
	var s0, s1, s2, s3 int32
	i := 0
	for ; i+4 <= len(a); i += 4 {
		s0 += int32(a[i]) * int32(b[i])
		s1 += int32(a[i+1]) * int32(b[i+1])
		s2 += int32(a[i+2]) * int32(b[i+2])
		s3 += int32(a[i+3]) * int32(b[i+3])
	}
	for ; i < len(a); i++ {
		s0 += int32(a[i]) * int32(b[i])
	}
	return s0 + s1 + s2 + s3
}

// Optional SIMD hooks populated by kernel_*.go.
var (
	scoresFast     func(q *[32]float32, kt []float32, out []float32)
	scores4Fast    func(q *[4][32]float32, kt []float32, np int, out []float32)
	mixFast        func(c *[32]float32, p, v []float32)
	mix2Fast       func(c *[2][32]float32, p0, p1, v []float32)
	softmaxFast    func(p []float32)
	geluSmoothFast func(x, bias, smooth []float32)
	minMaxFast   func(x []float32) (lo, hi float32)
	quantRowFast func(x []float32, scale float32, zp int32, q []uint8, s []int8) int32
)

// scores sets out[u] to Σ q[i]·kt[i*len(out)+u]: q against each key, with
// the keys transposed, len(out) of them (a multiple of 16).
func scores(q *[32]float32, kt []float32, out []float32) {
	if scoresFast != nil && len(out) > 0 {
		scoresFast(q, kt, out)
		return
	}
	np := len(out)
	clear(out)
	for i, w := range q {
		row := kt[i*np : i*np+np]
		for u, x := range row {
			out[u] += w * x
		}
	}
}

// mix adds Σ p[u]·v[u] to c, for v's rows of 32.
func mix(c *[32]float32, p, v []float32) {
	if mixFast != nil && len(p) > 0 {
		mixFast(c, p, v)
		return
	}
	for u, w := range p {
		row := v[u*32 : u*32+32]
		for i := range c {
			c[i] += w * row[i]
		}
	}
}

// softmax normalizes ps in place with expf(s - max) / sum.
func softmax(ps []float32) {
	if len(ps) == 0 {
		return
	}
	if softmaxFast != nil {
		softmaxFast(ps)
		return
	}
	softmaxScalar(ps)
}

func softmaxScalar(ps []float32) {
	mx := ps[0]
	for _, s := range ps[1:] {
		if s > mx {
			mx = s
		}
	}
	var sum float32
	for u, s := range ps {
		e := expf(s - mx)
		ps[u] = e
		sum += e
	}
	inv := 1 / sum
	for u := range ps {
		ps[u] *= inv
	}
}

// geluSmoothRow computes x[i] = gelu(x[i] + bias[i]) * smooth[i] in place.
func geluSmoothRow(x, bias, smooth []float32) {
	if geluSmoothFast != nil && len(x) > 0 {
		geluSmoothFast(x, bias, smooth)
		return
	}
	geluSmoothScalar(x, bias, smooth)
}

func geluSmoothScalar(x, bias, smooth []float32) {
	for i, v := range x {
		x[i] = gelu(v+bias[i]) * smooth[i]
	}
}

// expf is e^x in float32, to about an ulp (Cephes' expf), for the
// softmax's x ≤ 0 and the GELU's erf.
func expf(x float32) float32 {
	if x < -87.3 {
		return 0
	}
	if x > 88.7 {
		return float32(math.Inf(1))
	}
	n := float32(math.Floor(float64(x*1.44269504088896341 + 0.5)))
	x -= n * 0.693359375
	x -= n * -2.12194440e-4
	z := x * x
	y := ((((1.9875691500e-4*x+1.3981999507e-3)*x+8.3334519073e-3)*x+4.1665795894e-2)*x+1.6666665459e-1)*x + 5.0000001201e-1
	y = y*z + x + 1
	return math.Float32frombits(math.Float32bits(y) + uint32(int32(n))<<23)
}

// gelu is x·Φ(x), with erf from Abramowitz and Stegun 7.1.26 (absolute
// error under 1.5e-7, below float32's own at the values it meets).
func gelu(x float32) float32 {
	z := x * 0.70710678118654752
	a := z
	if a < 0 {
		a = -a
	}
	t := 1 / (1 + 0.3275911*a)
	e := 1 - (((((1.061405429*t-1.453152027)*t)+1.421413741)*t-0.284496736)*t+0.254829592)*t*expf(-a*a)
	if z < 0 {
		e = -e
	}
	return 0.5 * x * (1 + e)
}
