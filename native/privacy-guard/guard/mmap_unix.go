//go:build unix

package guard

import (
	"math"
	"os"
	"sync"
	"syscall"
)

// mapFileReadOnly maps path into read-only memory so large external ONNX weight
// files avoid duplicating 37+ MB onto the Go heap during startup. When mapped
// is true, the returned slice points directly into a read-only file mapping
// that remains valid until release is called; otherwise it is heap-backed.
func mapFileReadOnly(path string) ([]byte, bool, func(), error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, false, nil, err
	}
	fi, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, false, nil, err
	}
	size := fi.Size()
	if size == 0 {
		_ = f.Close()
		return []byte{}, false, func() {}, nil
	}
	if size < 0 || size > math.MaxInt {
		_ = f.Close()
		b, rerr := os.ReadFile(path)
		if rerr != nil {
			return nil, false, nil, rerr
		}
		return b, false, func() {}, nil
	}
	data, err := syscall.Mmap(int(f.Fd()), 0, int(size), syscall.PROT_READ, syscall.MAP_SHARED)
	_ = f.Close()
	if err != nil {
		b, rerr := os.ReadFile(path)
		if rerr != nil {
			return nil, false, nil, rerr
		}
		return b, false, func() {}, nil
	}
	var once sync.Once
	return data, true, func() {
		once.Do(func() {
			_ = syscall.Munmap(data)
		})
	}, nil
}
