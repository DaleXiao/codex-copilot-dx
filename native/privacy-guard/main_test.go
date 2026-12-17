package main

import (
	"bufio"
	"bytes"
	"errors"
	"io"
	"strings"
	"testing"
)

func TestReadIPCMessage(t *testing.T) {
	t.Run("short_lf_and_crlf", func(t *testing.T) {
		r := bufio.NewReaderSize(strings.NewReader("{\"id\":1}\n{\"id\":2}\r\n{\"id\":3}"), ipcReaderBufBytes)
		want := []string{`{"id":1}`, `{"id":2}`, `{"id":3}`}
		for i, w := range want {
			got, err := readIPCMessage(r, maxIPCRequestBytes)
			if err != nil {
				t.Fatalf("frame %d err = %v", i, err)
			}
			if string(got) != w {
				t.Fatalf("frame %d = %q, want %q", i, got, w)
			}
		}
		if _, err := readIPCMessage(r, maxIPCRequestBytes); !errors.Is(err, io.EOF) {
			t.Fatalf("expected EOF, got %v", err)
		}
	})

	t.Run("large_frame_above_reader_buffer", func(t *testing.T) {
		large := strings.Repeat("a", ipcReaderBufBytes+12345)
		input := large + "\r\n" + `{"id":9}` + "\n"
		r := bufio.NewReaderSize(strings.NewReader(input), ipcReaderBufBytes)

		gotLarge, err := readIPCMessage(r, len(large))
		if err != nil {
			t.Fatalf("large frame err = %v", err)
		}
		if string(gotLarge) != large {
			t.Fatalf("large frame len = %d, want %d", len(gotLarge), len(large))
		}

		gotNext, err := readIPCMessage(r, maxIPCRequestBytes)
		if err != nil {
			t.Fatalf("next frame err = %v", err)
		}
		if string(gotNext) != `{"id":9}` {
			t.Fatalf("next frame = %q, want %q", gotNext, `{"id":9}`)
		}
	})

	t.Run("oversized_frame_drained_cleanly", func(t *testing.T) {
		var buf bytes.Buffer
		buf.Write(bytes.Repeat([]byte("x"), 200*1024))
		buf.WriteByte('\n')
		buf.WriteString(`{"id":42}`)
		buf.WriteByte('\n')
		r := bufio.NewReaderSize(&buf, ipcReaderBufBytes)

		if _, err := readIPCMessage(r, 100*1024); !errors.Is(err, errIPCFrameTooLarge) {
			t.Fatalf("expected errIPCFrameTooLarge, got %v", err)
		}
		got, err := readIPCMessage(r, 100*1024)
		if err != nil {
			t.Fatalf("frame after oversized err = %v", err)
		}
		if string(got) != `{"id":42}` {
			t.Fatalf("frame after oversized = %q, want %q", got, `{"id":42}`)
		}
	})

	t.Run("oversized_short_frame", func(t *testing.T) {
		r := bufio.NewReaderSize(strings.NewReader("0123456789abcdefX\nok\n"), ipcReaderBufBytes)
		if _, err := readIPCMessage(r, 16); !errors.Is(err, errIPCFrameTooLarge) {
			t.Fatalf("expected errIPCFrameTooLarge, got %v", err)
		}
		got, err := readIPCMessage(r, 16)
		if err != nil || string(got) != "ok" {
			t.Fatalf("following frame = (%q, %v), want (\"ok\", nil)", got, err)
		}
	})
}
