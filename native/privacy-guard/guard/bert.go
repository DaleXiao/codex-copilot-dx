package guard

import (
	"fmt"
	"math"
	"os"
	"runtime"
	"slices"
	"sync"
	"sync/atomic"
)

// The network: a 12-layer BERT (Multilingual-MiniLM, 384 wide, 12
// heads) with a token classifier, as the publisher quantized it to int8
// for ONNX Runtime. Its weights are int8 (per column, with a scale and a
// zero point), and each matmul's input is quantized as it comes, to uint8
// over its own range (DynamicQuantizeLinear). This does what ONNX Runtime
// does with the same weights: the integer sums exactly, the rest in
// float32, so what it labels is what the publisher's int8 model labels.

const (
	hidden = 384
	heads  = 12
	inter  = 1536
	layers = 12
	maxPos = 512
)

// qmat is a quantized weight [k, n], kept by column (w[c*k : c*k+k]) so
// that each output is one contiguous dot product.
type qmat struct {
	k, n  int
	w     []int8
	scale []float32
	zp    []int32
	sum   []int32 // each column's sum of w
}

type layer struct {
	qkv        qmat
	qkvBias    []float32
	attnOut    qmat
	attnBias   []float32
	ln1w, ln1b []float32
	up         qmat
	upBias     []float32
	smooth     []float32
	down       qmat
	downBias   []float32
	ln2w, ln2b []float32
}

type net struct {
	// the word embeddings as the model has them, [vocabSize, hidden]
	// uint8 with a scale and zero point per column (15 MB, where
	// dequantized they would be 61), and the position and type ones
	// dequantized
	word           []uint8
	wordScale      []float32
	wordZP         []int32
	pos, typ       []float32
	posIDs         []int64
	embLNw, embLNb []float32
	layers         [layers]layer
	cls            qmat
	clsBias        []float32
	labels         int
}

func loadNet(path string) (*net, error) {
	ts, release, err := readONNX(path)
	if err != nil {
		return nil, err
	}
	keepMapping := false
	defer func() {
		if !keepMapping {
			release()
		}
	}()
	var missing error
	get := func(name string, dtype int, dims ...int64) *tensor {
		t := ts[name]
		if missing != nil {
			return t
		}
		if t == nil {
			missing = fmt.Errorf("the model has no %s", name)
			return nil
		}
		if t.dtype != dtype || len(t.dims) != len(dims) {
			missing = fmt.Errorf("%s is %d %v", name, t.dtype, t.dims)
			return nil
		}
		for i, d := range dims {
			if d >= 0 && t.dims[i] != d {
				missing = fmt.Errorf("%s is %v", name, t.dims)
				return nil
			}
		}
		return t
	}
	fl := func(name string, n int64) []float32 {
		t := get(name, tFloat, n)
		if t == nil {
			return nil
		}
		return t.floats()
	}
	embQ := func(name string, rows int64) ([]uint8, []float32, []int32, bool) {
		q := get(name+".weight_quantized", tUint8, rows, hidden)
		s := get(name+".weight_scale", tFloat, hidden)
		z := get(name+".weight_zero_point", tUint8, hidden)
		if missing != nil {
			return nil, nil, nil, false
		}
		zp := make([]int32, hidden)
		for c := range zp {
			zp[c] = int32(z.raw[c])
		}
		return q.raw, s.floats(), zp, q.mapped
	}
	emb := func(name string, rows int64) []float32 {
		q, sc, zp, _ := embQ(name, rows)
		if q == nil {
			return nil
		}
		out := make([]float32, len(q))
		for i, b := range q {
			c := i % hidden
			out[i] = float32(int32(b)-zp[c]) * sc[c]
		}
		return out
	}
	type matJob struct {
		dst *qmat
		raw []byte
		z   []byte
	}
	var jobs []matJob
	mat := func(dst *qmat, prefix string, k, n int64) {
		q := get(prefix+"_quantized", tInt8, k, n)
		if missing != nil {
			return
		}
		n = q.dims[1]
		s := get(prefix+"_scale", tFloat, n)
		z := get(prefix+"_zero_point", tInt8, n)
		if missing != nil {
			return
		}
		*dst = qmat{k: int(k), n: int(n), scale: s.floats()}
		jobs = append(jobs, matJob{dst: dst, raw: q.raw, z: z.raw})
	}
	nt := &net{}
	wordRaw, wordScale, wordZP, wordMapped := embQ("inner.bert.embeddings.word_embeddings", vocabSize)
	nt.wordScale, nt.wordZP = wordScale, wordZP
	if wordRaw != nil {
		if wordMapped {
			// Keep the read-only mmap backing word embeddings directly (0 dirty
			// Go heap, 0 memcpy). Released via runtime.AddCleanup when nt is GC'd.
			nt.word = wordRaw
		} else {
			// Copy out of the heap-backed external file buffer so it can be GC'd.
			nt.word = slices.Clone(wordRaw)
		}
	}
	nt.pos = emb("inner.bert.embeddings.position_embeddings", maxPos)
	nt.typ = emb("inner.bert.embeddings.token_type_embeddings", 2)
	if t := get("onnx::Slice_206", tInt64, 1, maxPos); t != nil {
		nt.posIDs = t.int64s()
	}
	nt.embLNw = fl("inner.bert.embeddings.LayerNorm.weight", hidden)
	nt.embLNb = fl("inner.bert.embeddings.LayerNorm.bias", hidden)
	for i := range nt.layers {
		l := &nt.layers[i]
		p := fmt.Sprintf("inner.bert.encoder.layer.%d.", i)
		m := 1299 + 16*i // the exporter's names for the layer's three matmuls
		mat(&l.qkv, fmt.Sprintf("Attention_%d_qkv_weight", i), hidden, 3*hidden)
		l.qkvBias = fl(fmt.Sprintf("Attention_%d_qkv_bias", i), 3*hidden)
		mat(&l.attnOut, fmt.Sprintf("onnx::MatMul_%d", m), hidden, hidden)
		l.attnBias = fl(p+"attention.output.dense.bias", hidden)
		l.ln1w = fl(p+"attention.output.LayerNorm.weight", hidden)
		l.ln1b = fl(p+"attention.output.LayerNorm.bias", hidden)
		mat(&l.up, fmt.Sprintf("onnx::MatMul_%d", m+1), hidden, inter)
		l.upBias = fl(p+"intermediate.dense.bias", inter)
		l.smooth = fl(fmt.Sprintf("r15_smooth_inv_s_%d", i), inter)
		mat(&l.down, fmt.Sprintf("onnx::MatMul_%d", m+2), inter, hidden)
		l.downBias = fl(p+"output.dense.bias", hidden)
		l.ln2w = fl(p+"output.LayerNorm.weight", hidden)
		l.ln2b = fl(p+"output.LayerNorm.bias", hidden)
	}
	mat(&nt.cls, "onnx::MatMul_1478", hidden, -1)
	if missing == nil {
		nt.labels = nt.cls.n
		nt.clsBias = fl("inner.classifier.bias", int64(nt.labels))
	}
	if missing != nil {
		return nil, missing
	}
	// Allocate all column-major int8 weights in one 64-byte-aligned slab and
	// per-column zero-point / weight-sum metadata in one int32 slab to cut
	// startup allocator churn, eliminate false sharing during parallel
	// transpose, and keep every weight matrix cache-line aligned.
	totalW, totalCols := 0, 0
	for _, job := range jobs {
		totalW += (job.dst.k*job.dst.n + 63) &^ 63
		totalCols += ((job.dst.n + 15) &^ 15) * 2
	}
	weightSlab := make([]int8, totalW)
	colSlab := make([]int32, totalCols)
	wOff, cOff := 0, 0
	for _, job := range jobs {
		sz := job.dst.k * job.dst.n
		job.dst.w = weightSlab[wOff : wOff+sz : wOff+sz]
		wOff += (sz + 63) &^ 63
		n := job.dst.n
		alignedN := (n + 15) &^ 15
		job.dst.zp = colSlab[cOff : cOff+n : cOff+n]
		cOff += alignedN
		job.dst.sum = colSlab[cOff : cOff+n : cOff+n]
		cOff += alignedN
	}
	parallel(Cores(), len(jobs), func(a, b int) {
		for _, job := range jobs[a:b] {
			transposeQMat(job.dst, job.raw, job.z)
		}
	})
	if wordMapped {
		// Pre-fault read-only PTEs for the mmap-backed word embedding table so
		// single-field appends never incur first-touch minor page faults while
		// still keeping 0 dirty Go heap bytes.
		prefaultSink.Store(uint32(prefaultReadOnly(nt.word)))
		keepMapping = true
		runtime.AddCleanup(nt, func(fn func()) { fn() }, release)
	}
	return nt, nil
}

var prefaultSink atomic.Uint32

func prefaultReadOnly(b []byte) byte {
	if len(b) == 0 {
		return 0
	}
	step := os.Getpagesize()
	if step <= 0 {
		step = 4096
	}
	var acc byte
	for i := 0; i < len(b); i += step {
		acc ^= b[i]
	}
	if (len(b)-1)%step != 0 {
		acc ^= b[len(b)-1]
	}
	return acc
}

// transposeQMat transposes raw [k, n] into column-major m.w [n, k] in cache
// tiles while accumulating each column's exact int32 weight sum and zero point.
func transposeQMat(m *qmat, raw, z []byte) {
	k, n := m.k, m.n
	w, sum := m.w, m.sum
	for c := 0; c < n; c++ {
		m.zp[c] = int32(int8(z[c]))
	}
	const tile = 32
	for r0 := 0; r0 < k; r0 += tile {
		r1 := min(r0+tile, k)
		for c0 := 0; c0 < n; c0 += tile {
			c1 := min(c0+tile, n)
			for r := r0; r < r1; r++ {
				src := raw[r*n:]
				for c := c0; c < c1; c++ {
					v := int8(src[c])
					w[c*k+r] = v
					sum[c] += int32(v)
				}
			}
		}
	}
}

// quant is DynamicQuantizeLinear: x as uint8 over its range (0 always in
// it), with its scale and zero point, as ONNX Runtime computes them.
func quant(x []float32) (q []uint8, scale float32, zp int32) {
	q = make([]uint8, len(x))
	scale, zp = quantInto(x, 1, len(x), 1, q, nil, make([]int32, 1), false)
	return q, scale, zp
}

// quantInto quantizes x [rows, k] into q (uint8), accumulates each row's
// uint8 sum into xsum, and when needS is true also stores q-128 into s (int8).
// Arithmetic is identical to quant(x).
func quantInto(x []float32, rows, k, procs int, q []uint8, s []int8, xsum []int32, needS bool) (scale float32, zp int32) {
	return quantIntoWork(x, rows, k, procs, q, s, xsum, needS)
}

func quantIntoWork(x []float32, rows, k, procs int, q []uint8, s []int8, xsum []int32, needS bool) (scale float32, zp int32) {
	lo, hi := float32(0), float32(0)
	if procs > 1 && len(x) >= 32768 {
		parts := min(procs, rows)
		var los, his [16]float32
		if parts > len(los) {
			parts = len(los)
		}
		var wg sync.WaitGroup
		step := (rows + parts - 1) / parts
		run := func(idx, r0, r1 int) {
			sub := x[r0*k : r1*k]
			if minMaxFast != nil {
				los[idx], his[idx] = minMaxFast(sub)
				return
			}
			l, h := float32(0), float32(0)
			for _, v := range sub {
				if v < l {
					l = v
				} else if v > h {
					h = v
				}
			}
			los[idx], his[idx] = l, h
		}
		used := 0
		for idx := 0; idx*step < rows; idx++ {
			r0 := idx * step
			r1 := min(rows, r0+step)
			used++
			if idx == 0 {
				continue
			}
			wg.Add(1)
			go func(idx, r0, r1 int) {
				defer wg.Done()
				run(idx, r0, r1)
			}(idx, r0, r1)
		}
		run(0, 0, min(rows, step))
		wg.Wait()
		for i := 0; i < used; i++ {
			lo = min(lo, los[i])
			hi = max(hi, his[i])
		}
	} else if minMaxFast != nil {
		lo, hi = minMaxFast(x)
	} else {
		for _, v := range x {
			if v < lo {
				lo = v
			} else if v > hi {
				hi = v
			}
		}
	}
	scale = float32(1)
	if hi != lo {
		scale = (hi - lo) / 255
	}
	z := min(float32(255), max(float32(0), 0-lo/scale))
	zp = int32(math.RoundToEven(float64(z)))
	qProcs := 1
	if procs > 1 && len(x) >= 16384 {
		qProcs = procs
	}
	parallel(qProcs, rows, func(r0, r1 int) {
		for r := r0; r < r1; r++ {
			off := r * k
			xr := x[off : off+k]
			qr := q[off : off+k]
			if quantRowFast != nil {
				var sr []int8
				if needS {
					sr = s[off : off+k]
				}
				xsum[r] = quantRowFast(xr, scale, zp, qr, sr)
				continue
			}
			var sum int32
			if needS {
				sr := s[off : off+k]
				for i, v := range xr {
					rv := int32(math.RoundToEven(float64(v/scale))) + zp
					if rv < 0 {
						rv = 0
					} else if rv > 255 {
						rv = 255
					}
					qr[i] = uint8(rv)
					sr[i] = int8(rv - 128)
					sum += rv
				}
			} else {
				for i, v := range xr {
					rv := int32(math.RoundToEven(float64(v/scale))) + zp
					if rv < 0 {
						rv = 0
					} else if rv > 255 {
						rv = 255
					}
					qr[i] = uint8(rv)
					sum += rv
				}
			}
			xsum[r] = sum
		}
	})
	return scale, zp
}

// matmul is x [rows, m.k] quantized, times m: float32(Σ (x-xz)(w-wz)) *
// (xs*ws), as MatMulInteger, Cast and Mul do it, in out [rows, m.n], over
// t goroutines.
func (m *qmat) matmul(x []float32, rows, t int) []float32 {
	return m.matmulInto(x, rows, t, make([]float32, rows*m.n))
}

func (m *qmat) matmulInto(x []float32, rows, t int, out []float32) []float32 {
	ws := acquireWorkspace()
	defer releaseWorkspace(ws)
	return m.matmulWork(x, rows, t, out, nil, ws)
}

func (m *qmat) matmulWork(x []float32, rows, t int, out, bias []float32, ws *inferWorkspace) []float32 {
	if rows == 0 || m.n == 0 {
		return out
	}
	kern := selectInt8Kernel(m.k)
	// Legacy fallback if kernel_*.go only set dot4fast without registering.
	var legacy int8Kernel
	if kern == nil && dot4fast != nil && m.k%32 == 0 && m.k > 0 {
		legacy = int8Kernel{name: "dot4fast", u8s8: false, mr: 1, nr: 4, kAlign: 32, dot4S8: dot4fast}
		kern = &legacy
	}
	needS := kern != nil && !kern.u8s8
	q, s, xsum := ws.quantBufs(rows, m.k, needS)
	xs, xz := quantIntoWork(x[:rows*m.k], rows, m.k, t, q, s, xsum, needS)

	k := m.k
	n := m.n
	w := m.w
	hasBias := len(bias) > 0
	var offsetBias int32
	if needS {
		offsetBias = 128 - xz
	} else {
		offsetBias = -xz
	}

	// Avoid goroutine fan-out overhead on short sequences where a single core
	// finishes faster and with lower variance than multi-goroutine barriers.
	groups := (n + 3) / 4
	procs := t
	minParallelOps := 256 * 1024
	if kern != nil && kern.blockU8 != nil {
		minParallelOps = 5 * 1024 * 1024
	}
	if procs > 1 && rows*n*k < minParallelOps {
		procs = 1
	}

	const rowBlock = 64
	parallel(procs, groups, func(g0, g1 int) {
		cStart := g0 * 4
		cEnd := min(n, g1*4)
		var acc16 [16]int32
		var acc4 [4]int32
		var cConst [4]int32
		var wzArr [4]int32
		var effScale [4]float32
		var bArr [4]float32

		for rBlock := 0; rBlock < rows; rBlock += rowBlock {
			rBlockEnd := min(rows, rBlock+rowBlock)
			c0 := cStart
			if kern != nil && kern.blockU8 != nil {
				c4End := cStart + ((cEnd - cStart) &^ 3)
				if c4End > cStart {
					kern.blockU8(q, w, k, n, rBlock, rBlockEnd, cStart, c4End, xsum, m.zp, m.sum, m.scale, bias, out, xs, xz, offsetBias)
					c0 = c4End
				}
			}
			for ; c0 < cEnd; {
				// 4-column micro-tile or dot4 strip.
				if c0+4 <= cEnd {
					for j := 0; j < 4; j++ {
						c := c0 + j
						wz := m.zp[c]
						wzArr[j] = wz
						cConst[j] = offsetBias*m.sum[c] + int32(k)*xz*wz
						effScale[j] = xs * m.scale[c]
						if hasBias {
							bArr[j] = bias[c]
						}
					}
					bSlice := w[c0*k : (c0+4)*k]
					r := rBlock
					if kern != nil && kern.nr == 4 && kern.mr > 1 {
						mr := kern.mr
						for ; r+mr <= rBlockEnd; r += mr {
							if kern.u8s8 {
								kern.tileU8(q[r*k:(r+mr)*k], bSlice, k, acc16[:mr*4])
							} else {
								kern.tileS8(s[r*k:(r+mr)*k], bSlice, k, acc16[:mr*4])
							}
							for rr := 0; rr < mr; rr++ {
								xsr := xsum[r+rr]
								oRow := out[(r+rr)*n+c0 : (r+rr)*n+c0+4]
								aRow := acc16[rr*4 : rr*4+4]
								if hasBias {
									for j := 0; j < 4; j++ {
										v := aRow[j] + cConst[j] - wzArr[j]*xsr
										// Explicit float32() conversion prevents ARM64 FMA contraction
										// so fused bias matches unfused matmul + bias bit-for-bit.
										oRow[j] = float32(float32(v)*effScale[j]) + bArr[j]
									}
								} else {
									for j := 0; j < 4; j++ {
										v := aRow[j] + cConst[j] - wzArr[j]*xsr
										oRow[j] = float32(v) * effScale[j]
									}
								}
							}
						}
					}
					for ; r < rBlockEnd; r++ {
						xsr := xsum[r]
						if kern != nil {
							if kern.u8s8 {
								kern.dot4U8(q[r*k:r*k+k], bSlice, &acc4)
							} else {
								kern.dot4S8(s[r*k:r*k+k], bSlice, &acc4)
							}
						} else {
							ar := q[r*k : r*k+k]
							for j := 0; j < 4; j++ {
								acc4[j] = dotU8S8(ar, bSlice[j*k:j*k+k])
							}
						}
						oRow := out[r*n+c0 : r*n+c0+4]
						if hasBias {
							for j := 0; j < 4; j++ {
								v := acc4[j] + cConst[j] - wzArr[j]*xsr
								oRow[j] = float32(float32(v)*effScale[j]) + bArr[j]
							}
						} else {
							for j := 0; j < 4; j++ {
								v := acc4[j] + cConst[j] - wzArr[j]*xsr
								oRow[j] = float32(v) * effScale[j]
							}
						}
					}
					c0 += 4
					continue
				}

				// Remainder 1..3 columns (e.g. final column of classifier head).
				nc := cEnd - c0
				for j := 0; j < nc; j++ {
					c := c0 + j
					wz := m.zp[c]
					wzArr[j] = wz
					cConst[j] = offsetBias*m.sum[c] + int32(k)*xz*wz
					effScale[j] = xs * m.scale[c]
					if hasBias {
						bArr[j] = bias[c]
					}
				}
				for r := rBlock; r < rBlockEnd; r++ {
					xsr := xsum[r]
					for j := 0; j < nc; j++ {
						c := c0 + j
						var acc int32
						if needS {
							acc = dot(s[r*k:r*k+k], w[c*k:c*k+k])
						} else {
							acc = dotU8S8(q[r*k:r*k+k], w[c*k:c*k+k])
						}
						v := acc + cConst[j] - wzArr[j]*xsr
						val := float32(v) * effScale[j]
						if hasBias {
							val = float32(val) + bArr[j]
						}
						out[r*n+c] = val
					}
				}
				c0 += nc
			}
		}
	})
	return out
}

// parallel calls f over [0, n) in t parts at once, running the first chunk
// directly on the calling goroutine to avoid one spawn and wake per barrier.
func parallel(t, n int, f func(a, b int)) {
	t = min(t, n)
	if t <= 1 {
		f(0, n)
		return
	}
	var wg sync.WaitGroup
	step := (n + t - 1) / t
	for a := step; a < n; a += step {
		wg.Add(1)
		go func(a, b int) {
			defer wg.Done()
			f(a, b)
		}(a, min(n, a+step))
	}
	f(0, min(n, step))
	wg.Wait()
}

// layerNorm sets each row of x to its layer norm (epsilon 1e-12).
func layerNorm(x []float32, rows int, w, b []float32) {
	for r := 0; r < rows; r++ {
		row := x[r*hidden : r*hidden+hidden]
		var mean float32
		for _, v := range row {
			mean += v
		}
		mean /= hidden
		var vr float32
		for _, v := range row {
			d := v - mean
			vr += d * d
		}
		vr /= hidden
		inv := float32(1 / math.Sqrt(float64(vr)+1e-12))
		for i, v := range row {
			row[i] = (v-mean)*inv*w[i] + b[i]
		}
	}
}

// logits are the classifier's scores for each of ids, a sequence of up to
// maxPos tokens with its <s> and </s>: [len(ids), labels], read over procs
// goroutines.
func (nt *net) logits(ids []int, procs int) []float32 {
	n := len(ids)
	eb, x := acquireEmbedBuf(n * hidden)
	defer releaseEmbedBuf(eb, n*hidden)
	return nt.encode(nt.embedInto(ids, x), n, procs)
}

// embed is the layer-normed embeddings of ids, [len(ids), hidden], in a
// slice of at least rows rows (the rest zero).
func (nt *net) embed(ids []int, rows int) []float32 {
	n := len(ids)
	x := make([]float32, max(n, rows)*hidden)
	nt.embedInto(ids, x[:n*hidden])
	return x
}

func (nt *net) embedInto(ids []int, x []float32) []float32 {
	n := len(ids)
	for t, id := range ids {
		row := x[t*hidden : t*hidden+hidden]
		w := nt.word[id*hidden : id*hidden+hidden]
		p := nt.pos[int(nt.posIDs[t])*hidden:]
		for i := range row {
			row[i] = (float32(int32(w[i])-nt.wordZP[i])*nt.wordScale[i] + nt.typ[i]) + p[i]
		}
	}
	runtime.KeepAlive(nt)
	layerNorm(x, n, nt.embLNw, nt.embLNb)
	return x[:n*hidden]
}

// encode is the classifier's scores for embeddings x of n tokens, over
// procs goroutines.
func (nt *net) encode(x []float32, n, procs int) []float32 {
	ws := acquireWorkspace()
	defer releaseWorkspace(ws)

	qkvBuffer := ws.f32(0, &ws.qkv, n*3*hidden)
	contextBuffer := ws.f32(1, &ws.ctx, n*hidden)
	attentionBuffer := ws.f32(2, &ws.attn, n*hidden)
	hiddenBuffer := ws.f32(3, &ws.hid, n*inter)
	outputBuffer := ws.f32(4, &ws.out, n*hidden)

	geluProcs := procs
	if n < 8 {
		geluProcs = 1
	}
	for i := range nt.layers {
		l := &nt.layers[i]
		qkv := l.qkv.matmulWork(x, n, procs, qkvBuffer, l.qkvBias, ws)
		ctx := attentionWork(qkv, n, procs, contextBuffer, ws)
		a := l.attnOut.matmulWork(ctx, n, procs, attentionBuffer, nil, ws)
		skipNorm(a, x, n, procs, l.attnBias, l.ln1w, l.ln1b)
		x = a
		h := l.up.matmulWork(x, n, procs, hiddenBuffer, nil, ws)
		parallel(geluProcs, n, func(t0, t1 int) {
			for t := t0; t < t1; t++ {
				geluSmoothRow(h[t*inter:t*inter+inter], l.upBias, l.smooth)
			}
		})
		o := l.down.matmulWork(h, n, procs, outputBuffer, nil, ws)
		skipNorm(o, x, n, procs, l.downBias, l.ln2w, l.ln2b)
		x = o
	}
	out := make([]float32, n*nt.labels)
	return nt.cls.matmulWork(x, n, procs, out, nt.clsBias, ws)
}

// skipNorm is SkipLayerNormalization: out = norm(out + skip + bias).
func skipNorm(out, skip []float32, rows, procs int, bias, w, b []float32) {
	normProcs := procs
	if rows < 32 {
		normProcs = 1
	}
	parallel(normProcs, rows, func(r0, r1 int) {
		for r := r0; r < r1; r++ {
			o := out[r*hidden : r*hidden+hidden]
			s := skip[r*hidden : r*hidden+hidden]
			var mean float32
			for i := range o {
				v := o[i] + s[i] + bias[i]
				o[i] = v
				mean += v
			}
			mean /= hidden
			var vr float32
			for _, v := range o {
				d := v - mean
				vr += d * d
			}
			vr /= hidden
			inv := float32(1 / math.Sqrt(float64(vr)+1e-12))
			for i, v := range o {
				o[i] = (v-mean)*inv*w[i] + b[i]
			}
		}
	})
}

// attention is the self-attention of qkv [n, 3*hidden] (Q, K, V side by
// side, each head's 32 columns together), every token seeing every other.
// It runs over procs goroutines.
func attention(qkv []float32, n, procs int, ctx []float32) []float32 {
	ws := acquireWorkspace()
	defer releaseWorkspace(ws)
	return attentionWork(qkv, n, procs, ctx, ws)
}

func attentionWork(qkv []float32, n, procs int, ctx []float32, ws *inferWorkspace) []float32 {
	const d = hidden / heads
	scale := float32(1 / math.Sqrt(d))
	// Each head's q and v laid out [n][d], and its k transposed, [d][np]
	// with np = n rounded up to 16 (the rest zero), so the kernels read
	// contiguous rows.
	np := (n + 15) &^ 15
	q := ws.f32(5, &ws.aq, heads*n*d)
	kt := ws.f32(6, &ws.akt, heads*d*np)
	v := ws.f32(7, &ws.av, heads*n*d)

	transProcs := procs
	if n < 32 {
		transProcs = 1
	}
	parallel(transProcs, heads, func(h0, h1 int) {
		for h := h0; h < h1; h++ {
			qHead := q[h*n*d : (h+1)*n*d]
			vHead := v[h*n*d : (h+1)*n*d]
			ktHead := kt[h*d*np : (h+1)*d*np]
			hd := h * d
			for t := 0; t < n; t++ {
				row := qkv[t*3*hidden : t*3*hidden+3*hidden]
				o := t * d
				copy(qHead[o:o+d], row[hd:hd+d])
				copy(vHead[o:o+d], row[2*hidden+hd:2*hidden+hd+d])
				kSrc := row[hidden+hd : hidden+hd+d]
				for i, kv := range kSrc {
					ktHead[i*np+t] = kv
				}
			}
			if np > n {
				for i := 0; i < d; i++ {
					clear(ktHead[i*np+n : i*np+np])
				}
			}
		}
	})
	attnProcs := procs
	if heads*n < 128 {
		attnProcs = 1
	}
	parallel(attnProcs, heads*n, func(a, b int) {
		var pBuf [4 * maxPos]float32
		var p4 []float32
		if 4*np <= len(pBuf) {
			p4 = pBuf[:4*np]
		} else {
			p4 = make([]float32, 4*np)
		}
		p := p4[:np]
		var qs4 [4][d]float32
		var c2 [2][d]float32
		var qs, c [d]float32
		for j := a; j < b; {
			h, t := j/n, j%n
			rem := min(b-j, n-t)
			ktHead := kt[h*d*np : (h+1)*d*np]
			vHead := v[h*n*d : (h+1)*n*d]
			if scores4Fast != nil && rem >= 4 {
				for r := 0; r < 4; r++ {
					qRow := q[(h*n+t+r)*d : (h*n+t+r)*d+d]
					for i, x := range qRow {
						qs4[r][i] = x * scale
					}
				}
				scores4Fast(&qs4, ktHead, np, p4)
				p0 := p4[0:n]
				p1 := p4[np : np+n]
				p2 := p4[2*np : 2*np+n]
				p3 := p4[3*np : 3*np+n]
				softmax(p0)
				softmax(p1)
				softmax(p2)
				softmax(p3)
				if mix2Fast != nil {
					c2 = [2][d]float32{}
					mix2Fast(&c2, p0, p1, vHead)
					copy(ctx[(t+0)*hidden+h*d:(t+0)*hidden+h*d+d], c2[0][:])
					copy(ctx[(t+1)*hidden+h*d:(t+1)*hidden+h*d+d], c2[1][:])
					c2 = [2][d]float32{}
					mix2Fast(&c2, p2, p3, vHead)
					copy(ctx[(t+2)*hidden+h*d:(t+2)*hidden+h*d+d], c2[0][:])
					copy(ctx[(t+3)*hidden+h*d:(t+3)*hidden+h*d+d], c2[1][:])
				} else {
					ps := [4][]float32{p0, p1, p2, p3}
					for r := 0; r < 4; r++ {
						c = [d]float32{}
						mix(&c, ps[r], vHead)
						copy(ctx[(t+r)*hidden+h*d:(t+r)*hidden+h*d+d], c[:])
					}
				}
				j += 4
				continue
			}
			qRow := q[(h*n+t)*d : (h*n+t)*d+d]
			for i, x := range qRow {
				qs[i] = x * scale
			}
			scores(&qs, ktHead, p)
			ps := p[:n]
			softmax(ps)
			c = [d]float32{}
			mix(&c, ps, vHead)
			copy(ctx[t*hidden+h*d:t*hidden+h*d+d], c[:])
			j++
		}
	})
	return ctx
}
