package guard

import (
	"runtime"
	"sync"
	"sync/atomic"
)

type parallelJob struct {
	n     int
	step  int
	parts int
	fn    func(a, b int)
}

type paddedGen struct {
	gen atomic.Uint64
	_   [56]byte
}

// encodeTeam keeps procs-1 worker goroutines alive across the 48+ matmul and
// encoder barriers of a single encode() call instead of spawning fresh
// goroutines and waking a WaitGroup on every layer projection.
//
// Ownership contract: startEncodeTeam, run, and close are called strictly from
// a single owner goroutine (never concurrently).
type encodeTeam struct {
	workers int
	curGen  uint64
	curJob  parallelJob
	gen     atomic.Uint64
	done    []paddedGen
	mu      sync.Mutex
	cond    *sync.Cond
	waiting atomic.Int32
	wg      sync.WaitGroup
}

func startEncodeTeam(procs int) *encodeTeam {
	if procs <= 1 {
		return nil
	}
	workers := procs - 1
	team := &encodeTeam{
		workers: workers,
		done:    make([]paddedGen, workers),
	}
	team.cond = sync.NewCond(&team.mu)
	team.wg.Add(workers)
	for w := 0; w < workers; w++ {
		go team.worker(w)
	}
	return team
}

func (team *encodeTeam) worker(w int) {
	defer team.wg.Done()
	var seen uint64
	for {
		target := seen + 1
		g := team.gen.Load()
		if g < target {
			// Spin briefly so back-to-back BERT matmuls (typically <25us apart
			// across scalar attention/layernorm on short sequences) resume
			// without OS thread park/unpark latency, then park cleanly on cond
			// when the owner is preempted or running a longer phase.
			for spin := 0; spin < 2048 && g < target; spin++ {
				if spin&63 == 63 {
					runtime.Gosched()
				}
				g = team.gen.Load()
			}
			if g < target {
				team.mu.Lock()
				team.waiting.Add(1)
				for {
					g = team.gen.Load()
					if g >= target {
						break
					}
					team.cond.Wait()
				}
				team.waiting.Add(-1)
				team.mu.Unlock()
			}
		}
		if g == ^uint64(0) {
			return
		}
		job := team.curJob
		if id := w + 1; id < job.parts {
			a := id * job.step
			b := min(job.n, a+job.step)
			if a < b {
				job.fn(a, b)
			}
		}
		seen = target
		team.done[w].gen.Store(target)
	}
}

func (team *encodeTeam) run(t, n int, f func(a, b int)) {
	t = min(t, n)
	if t <= 1 {
		f(0, n)
		return
	}
	if team == nil || t > team.workers+1 {
		parallel(t, n, f)
		return
	}
	step := (n + t - 1) / t
	parts := (n + step - 1) / step
	if parts <= 1 {
		f(0, n)
		return
	}
	nextGen := team.curGen + 1
	team.curGen = nextGen
	team.curJob = parallelJob{n: n, step: step, parts: parts, fn: f}
	team.gen.Store(nextGen)
	if team.waiting.Load() > 0 {
		team.mu.Lock()
		team.cond.Broadcast()
		team.mu.Unlock()
	}
	f(0, min(n, step))
	for w := 0; w < team.workers; w++ {
		for spin := 0; team.done[w].gen.Load() < nextGen; spin++ {
			if spin >= 64 {
				runtime.Gosched()
			}
		}
	}
}

func (team *encodeTeam) close() {
	if team == nil {
		return
	}
	team.gen.Store(^uint64(0))
	team.mu.Lock()
	team.cond.Broadcast()
	team.mu.Unlock()
	team.wg.Wait()
}
