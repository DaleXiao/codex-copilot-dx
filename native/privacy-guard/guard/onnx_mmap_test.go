package guard

import (
	"bytes"
	"encoding/binary"
	"os"
	"path/filepath"
	"runtime"
	"testing"
)

func pbFieldBytes(num int, data []byte) []byte {
	var buf []byte
	buf = binary.AppendUvarint(buf, uint64(num<<3|2))
	buf = binary.AppendUvarint(buf, uint64(len(data)))
	return append(buf, data...)
}

func pbFieldVarint(num int, val uint64) []byte {
	var buf []byte
	buf = binary.AppendUvarint(buf, uint64(num<<3|0))
	return binary.AppendUvarint(buf, val)
}

func makeExternalDataEntry(key, val string) []byte {
	var entry []byte
	entry = append(entry, pbFieldBytes(1, []byte(key))...)
	entry = append(entry, pbFieldBytes(2, []byte(val))...)
	return pbFieldBytes(13, entry)
}

func makeSyntheticONNX(name, extLocation, offset, length string, dim uint64) []byte {
	var tensor []byte
	tensor = append(tensor, pbFieldVarint(1, dim)...)
	tensor = append(tensor, pbFieldVarint(2, tUint8)...)
	tensor = append(tensor, pbFieldBytes(8, []byte(name))...)
	tensor = append(tensor, makeExternalDataEntry("location", extLocation)...)
	tensor = append(tensor, makeExternalDataEntry("offset", offset)...)
	tensor = append(tensor, makeExternalDataEntry("length", length)...)
	tensor = append(tensor, pbFieldVarint(14, 1)...)
	graph := pbFieldBytes(5, tensor)
	return pbFieldBytes(7, graph)
}

func TestReadONNXExternalDataMappingAndRelease(t *testing.T) {
	dir := t.TempDir()
	extData := []byte{0, 1, 10, 20, 30, 40, 2, 3}
	if err := os.WriteFile(filepath.Join(dir, "weights.bin"), extData, 0o600); err != nil {
		t.Fatal(err)
	}
	modelPath := filepath.Join(dir, "model.onnx")
	if err := os.WriteFile(modelPath, makeSyntheticONNX("w", "weights.bin", "2", "4", 4), 0o600); err != nil {
		t.Fatal(err)
	}
	ts, release, err := readONNX(modelPath)
	if err != nil {
		t.Fatalf("readONNX failed: %v", err)
	}
	got := append([]byte(nil), ts["w"].raw...)
	if (runtime.GOOS == "darwin" || runtime.GOOS == "linux") && !ts["w"].mapped {
		t.Fatal("expected external tensor to be backed by read-only mmap on Unix")
	}
	release()
	// Repeated release must be idempotent.
	release()
	if !bytes.Equal(got, []byte{10, 20, 30, 40}) {
		t.Fatalf("readONNX external tensor = %v, want [10 20 30 40]", got)
	}

	// Error case when external data file is missing must fail cleanly.
	badPath := filepath.Join(dir, "missing.onnx")
	if err := os.WriteFile(badPath, makeSyntheticONNX("w", "nope.bin", "0", "4", 4), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := readONNX(badPath); err == nil {
		t.Fatal("expected error for missing external data file")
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
