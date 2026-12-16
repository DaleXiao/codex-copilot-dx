//go:build unix

package guard

import (
	"math"
	"os"
	"sync"
	"syscall"
)

// mapFileReadOnly maps path into read-only memory so large external ONNX weight
// files avoid duplicating 37+ MB onto the Go heap during startup. Callers must
// invoke the returned release function once weight decoding has copied out all
// required slices.
func mapFileReadOnly(path string) ([]byte, func(), error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, nil, err
	}
	fi, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, nil, err
	}
	size := fi.Size()
	if size == 0 {
		_ = f.Close()
		return []byte{}, func() {}, nil
	}
	if size < 0 || size > math.MaxInt {
		_ = f.Close()
		b, rerr := os.ReadFile(path)
		if rerr != nil {
			return nil, nil, rerr
		}
		return b, func() {}, nil
	}
	data, err := syscall.Mmap(int(f.Fd()), 0, int(size), syscall.PROT_READ, syscall.MAP_SHARED)
	_ = f.Close()
	if err != nil {
		b, rerr := os.ReadFile(path)
		if rerr != nil {
			return nil, nil, rerr
		}
		return b, func() {}, nil
	}
	var once sync.Once
	return data, func() {
		once.Do(func() {
			_ = syscall.Munmap(data)
		})
	}, nil
}
