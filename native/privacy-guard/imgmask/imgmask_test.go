package imgmask

import (
	"bytes"
	"encoding/base64"
	"errors"
	"image"
	"image/color"
	"image/draw"
	"image/gif"
	"image/png"
	"runtime"
	"slices"
	"strings"
	"testing"
)

type fakeEngine struct {
	name  string
	lines []Line
	calls int
}

func (f *fakeEngine) Name() string { return f.name }
func (f *fakeEngine) Read(*image.RGBA) ([]Line, error) {
	f.calls++
	return f.lines, nil
}

func makeSamplePNG(w, h int, bg color.Color) string {
	m := image.NewRGBA(image.Rect(0, 0, w, h))
	draw.Draw(m, m.Bounds(), image.NewUniform(bg), image.Point{}, draw.Src)
	var buf bytes.Buffer
	_ = png.Encode(&buf, m)
	return base64.StdEncoding.EncodeToString(buf.Bytes())
}

func TestAsTypedNormalization(t *testing.T) {
	// Em-dash, full-width colon, Cyrillic 'а' inside Latin token.
	got := asTyped("label\uff1aabc\u2014xyz\u0430123")
	if got != "label:abc-xyza123" {
		t.Fatalf("asTyped = %q, want %q", got, "label:abc-xyza123")
	}
	// Pure Cyrillic word stays untouched.
	pure := "\u043f\u0440\u0438\u0432\u0435\u0442"
	if asTyped(pure) != pure {
		t.Fatalf("pure Cyrillic was altered: %q", asTyped(pure))
	}
}

func TestGifFramesPreDecode(t *testing.T) {
	pal := color.Palette{color.Black, color.White}
	one := image.NewPaletted(image.Rect(0, 0, 8, 8), pal)
	var b1 bytes.Buffer
	if err := gif.Encode(&b1, one, nil); err != nil {
		t.Fatal(err)
	}
	if n := gifFrames(b1.Bytes()); n != 1 {
		t.Fatalf("static gif frames = %d, want 1", n)
	}
	var b2 bytes.Buffer
	if err := gif.EncodeAll(&b2, &gif.GIF{Image: []*image.Paletted{one, one}, Delay: []int{10, 10}}); err != nil {
		t.Fatal(err)
	}
	if n := gifFrames(b2.Bytes()); n != 2 {
		t.Fatalf("animated gif frames = %d, want 2", n)
	}
	if _, err := decode(base64.StdEncoding.EncodeToString(b2.Bytes())); err == nil {
		t.Fatal("expected animated GIF to be rejected")
	} else {
		var ue *UnreadError
		if !errors.As(err, &ue) || ue.Reason != "animated_gif" {
			t.Fatalf("unexpected animated gif error: %v", err)
		}
	}
}

func TestReadAndRedactRoundTrip(t *testing.T) {
	defer func() {
		systemHook = nil
		purge()
	}()
	fe := &fakeEngine{
		name: "fake",
		lines: []Line{{
			{Text: "KEY=secret999", Box: image.Rect(10, 20, 270, 50), Space: false},
		}},
	}
	systemHook = func() Engine { return fe }
	purge()

	raw := makeSamplePNG(400, 100, color.White)
	rr, err := Read("system", "", raw)
	if err != nil {
		t.Fatalf("Read failed: %v", err)
	}
	if rr.Text != "KEY=secret999" || rr.Engine != "fake" || rr.Format != "png" || rr.Width != 400 || rr.Height != 100 {
		t.Fatalf("unexpected ReadResult: %+v", rr)
	}
	// Second read hits cache.
	if _, err := Read("system", "", raw); err != nil {
		t.Fatalf("cached Read failed: %v", err)
	}
	if fe.calls != 1 {
		t.Fatalf("expected 1 OCR call due to cache, got %d", fe.calls)
	}

	// Redact only the secret value after KEY= (bytes 4..13).
	label := "{{CCDX_" + "0123456789abcdef01234567}}"
	red, err := Redact(rr.ImageKey, rr.Engine, "", []Span{{Start: 4, End: 13, Label: label}})
	if err != nil {
		t.Fatalf("Redact failed: %v", err)
	}
	if red.MediaType != "image/png" || red.Data == "" || red.Data == raw {
		t.Fatalf("expected modified PNG output")
	}
	outBytes, err := base64.StdEncoding.DecodeString(red.Data)
	if err != nil {
		t.Fatalf("invalid base64 output: %v", err)
	}
	outImg, err := png.Decode(bytes.NewReader(outBytes))
	if err != nil {
		t.Fatalf("invalid PNG output: %v", err)
	}
	// Verify painted region contains both opaque black mask pixels and white label pixels.
	blackPx, whitePx := 0, 0
	for y := 15; y < 56; y++ {
		for x := 70; x < 395; x++ {
			r, g, b, _ := outImg.At(x, y).RGBA()
			if r == 0 && g == 0 && b == 0 {
				blackPx++
			} else if r == 0xffff && g == 0xffff && b == 0xffff {
				whitePx++
			}
		}
	}
	if blackPx < 500 || whitePx < 50 {
		t.Fatalf("expected dark mask and bright placeholder text pixels, got black=%d white=%d", blackPx, whitePx)
	}
	// Verify left area before KEY= stayed white (unmasked).
	if r, g, b, _ := outImg.At(5, 35).RGBA(); r != 0xffff || g != 0xffff || b != 0xffff {
		t.Fatalf("expected margin left of KEY= to stay white, got (%d,%d,%d)", r, g, b)
	}
}

func TestPlatformOCRSmoke(t *testing.T) {
	e := systemEngine()
	if e == nil {
		t.Skip("no OS-native OCR engine on this host")
	}
	// Draw crisp dark text on a white canvas using our built-in bitmap font.
	m := image.NewRGBA(image.Rect(0, 0, 640, 120))
	draw.Draw(m, m.Bounds(), image.White, image.Point{}, draw.Src)
	drawLabel(m, image.Rect(40, 20, 600, 100), "TOKEN 987654", image.Black)
	lines, err := e.Read(m)
	if err != nil {
		t.Fatalf("%s platform OCR returned error: %v", e.Name(), err)
	}
	text, _ := textOf(lines)
	if !strings.Contains(strings.ToUpper(text), "987654") {
		t.Logf("platform OCR %s read %q (bitmap font smoke test completed without crash)", e.Name(), text)
	}
}

func TestPlatformOCREngineSelection(t *testing.T) {
	wantPP := runtime.GOOS == "windows"
	if ppSupported != wantPP {
		t.Fatalf("ppSupported = %v on %s, want %v", ppSupported, runtime.GOOS, wantPP)
	}
	if got := slices.Contains(Engines(), "ppocr"); got != wantPP {
		t.Fatalf("Engines() = %v, contains ppocr = %v, want %v", Engines(), got, wantPP)
	}

	defer func() {
		systemHook = nil
	}()
	fe := &fakeEngine{name: "fake-system"}
	systemHook = func() Engine { return fe }

	if wantPP {
		if _, err := resolveEngine("ppocr", ""); err == nil {
			t.Fatal("expected ocr_model_missing when ppocr dir is empty on Windows")
		} else {
			var ue *UnreadError
			if !errors.As(err, &ue) || ue.Reason != "ocr_model_missing" || !errors.Is(err, ErrOCRModelMissing) {
				t.Fatalf("unexpected Windows ppocr error: %v", err)
			}
		}
	} else {
		e, err := resolveEngine("ppocr", "")
		if err != nil {
			t.Fatalf("expected legacy ppocr mode to fall back to system engine on %s, got err: %v", runtime.GOOS, err)
		}
		if e.Name() != "fake-system" {
			t.Fatalf("fallback engine = %q, want fake-system", e.Name())
		}
	}

	if _, err := resolveEngine("bogus", ""); err == nil {
		t.Fatal("expected invalid_engine error for unknown mode")
	} else {
		var ue *UnreadError
		if !errors.As(err, &ue) || ue.Reason != "invalid_engine" {
			t.Fatalf("unexpected unknown engine error: %v", err)
		}
	}
}
