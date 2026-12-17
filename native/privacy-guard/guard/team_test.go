package guard

import (
	"runtime"
	"testing"
	"time"
)

func TestEncodeTeamMatchesParallelAcrossPartitions(t *testing.T) {
	for _, procs := range []int{2, 3, 4} {
		team := startEncodeTeam(procs)
		for _, n := range []int{0, 1, 2, 3, 5, 7, 16, 96, 288, 384} {
			for _, reqT := range []int{1, 2, procs, procs + 1} {
				want := make([]int, n)
				got := make([]int, n)
				parallel(reqT, n, func(a, b int) {
					for i := a; i < b; i++ {
						want[i] = i*3 + 1
					}
				})
				team.run(reqT, n, func(a, b int) {
					for i := a; i < b; i++ {
						got[i] = i*3 + 1
					}
				})
				for i := range want {
					if got[i] != want[i] {
						t.Fatalf("procs=%d reqT=%d n=%d index=%d: got=%d want=%d", procs, reqT, n, i, got[i], want[i])
					}
				}
			}
		}
		// Pause briefly so workers park on sync.Cond before the next wave and close.
		time.Sleep(2 * time.Millisecond)
		afterPark := make([]int, 64)
		team.run(procs, len(afterPark), func(a, b int) {
			for i := a; i < b; i++ {
				afterPark[i] = i + 1
			}
		})
		for i, v := range afterPark {
			if v != i+1 {
				t.Fatalf("post-park wave missed index %d: got=%d", i, v)
			}
		}
		team.close()
	}
}

func TestEncodeTeamCloseWithoutWaves(t *testing.T) {
	team := startEncodeTeam(4)
	time.Sleep(2 * time.Millisecond)
	team.close()
}

func TestEncodeTeamSingleCoreNoDeadlock(t *testing.T) {
	prev := runtime.GOMAXPROCS(1)
	defer runtime.GOMAXPROCS(prev)

	team := startEncodeTeam(4)
	defer team.close()

	buf := make([]int, 96)
	for wave := 0; wave < 48; wave++ {
		team.run(4, len(buf), func(a, b int) {
			for i := a; i < b; i++ {
				buf[i] += 1
			}
		})
	}
	for i, v := range buf {
		if v != 48 {
			t.Fatalf("index %d = %d, want 48", i, v)
		}
	}
}

func TestPrefaultReadOnly(t *testing.T) {
	if got := prefaultReadOnly(nil); got != 0 {
		t.Fatalf("prefaultReadOnly(nil) = %d, want 0", got)
	}
	if got := prefaultReadOnly([]byte{0x5a}); got != 0x5a {
		t.Fatalf("prefaultReadOnly([0x5a]) = %#x, want 0x5a", got)
	}
	for _, size := range []int{65536, 65537} {
		buf := make([]byte, size)
		buf[0] = 0x5a
		buf[len(buf)-1] = 0x3c
		if got := prefaultReadOnly(buf); got != (0x5a ^ 0x3c) {
			t.Fatalf("prefaultReadOnly(len=%d) = %#x, want %#x", size, got, 0x5a^0x3c)
		}
	}
}
