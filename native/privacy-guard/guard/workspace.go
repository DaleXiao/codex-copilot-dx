package guard

import "sync"

// inferWorkspace holds reusable scratch buffers for a single encode() call.
// Buffers are cleared over their written prefix before returning to the pool
// so transient activations do not linger between requests.
type inferWorkspace struct {
	qkv  []float32
	ctx  []float32
	attn []float32
	hid  []float32
	out  []float32

	q    []uint8
	s    []int8
	xsum []int32

	aq  []float32
	akt []float32
	av  []float32

	// High-water written lengths for the current encode() call so release
	// only clears touched prefixes.
	usedF32 [8]int
	usedQ   int
	usedS   int
	usedXS  int

	// Scoped worker team attached only for the duration of an active encode()
	// call and always cleared before returning ws to workspacePool.
	team *encodeTeam
}

func (ws *inferWorkspace) parallel(t, n int, f func(a, b int)) {
	if ws != nil && ws.team != nil {
		ws.team.run(t, n, f)
		return
	}
	parallel(t, n, f)
}

var workspacePool = sync.Pool{
	New: func() any { return &inferWorkspace{} },
}

func acquireWorkspace() *inferWorkspace {
	return workspacePool.Get().(*inferWorkspace)
}

func releaseWorkspace(ws *inferWorkspace) {
	clearPrefix(ws.qkv, ws.usedF32[0])
	clearPrefix(ws.ctx, ws.usedF32[1])
	clearPrefix(ws.attn, ws.usedF32[2])
	clearPrefix(ws.hid, ws.usedF32[3])
	clearPrefix(ws.out, ws.usedF32[4])
	clearPrefix(ws.aq, ws.usedF32[5])
	clearPrefix(ws.akt, ws.usedF32[6])
	clearPrefix(ws.av, ws.usedF32[7])
	clearPrefix(ws.q, ws.usedQ)
	clearPrefix(ws.s, ws.usedS)
	clearPrefix(ws.xsum, ws.usedXS)
	ws.usedF32 = [8]int{}
	ws.usedQ, ws.usedS, ws.usedXS = 0, 0, 0
	ws.team = nil
	workspacePool.Put(ws)
}

func clearPrefix[T any](buf []T, n int) {
	if n > cap(buf) {
		n = cap(buf)
	}
	if n > 0 {
		clear(buf[:n])
	}
}

func ensureSlice[T any](buf *[]T, n int) []T {
	if cap(*buf) < n {
		clear((*buf)[:cap(*buf)])
		*buf = make([]T, n)
	}
	*buf = (*buf)[:n]
	return *buf
}

func (ws *inferWorkspace) f32(slot int, dst *[]float32, n int) []float32 {
	if n > ws.usedF32[slot] {
		ws.usedF32[slot] = n
	}
	return ensureSlice(dst, n)
}

func (ws *inferWorkspace) quantBufs(rows, k int, needS bool) ([]uint8, []int8, []int32) {
	total := rows * k
	if total > ws.usedQ {
		ws.usedQ = total
	}
	q := ensureSlice(&ws.q, total)
	var s []int8
	if needS {
		if total > ws.usedS {
			ws.usedS = total
		}
		s = ensureSlice(&ws.s, total)
	}
	if rows > ws.usedXS {
		ws.usedXS = rows
	}
	xsum := ensureSlice(&ws.xsum, rows)
	return q, s, xsum
}

type embedBuf struct {
	data []float32
}

var embedPool = sync.Pool{
	New: func() any { return &embedBuf{} },
}

func acquireEmbedBuf(n int) (*embedBuf, []float32) {
	eb := embedPool.Get().(*embedBuf)
	if cap(eb.data) < n {
		clear(eb.data[:cap(eb.data)])
		eb.data = make([]float32, n)
	}
	eb.data = eb.data[:n]
	return eb, eb.data
}

func releaseEmbedBuf(eb *embedBuf, n int) {
	clearPrefix(eb.data, n)
	embedPool.Put(eb)
}
