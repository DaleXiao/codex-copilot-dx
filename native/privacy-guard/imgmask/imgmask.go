package imgmask

import (
	"bytes"
	"container/list"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"image"
	"image/color"
	"image/draw"
	"image/gif"
	"image/jpeg"
	"image/png"
	"math"
	"runtime/debug"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"
)

// Word is a single OCR word and its bounding box in image pixel coordinates.
type Word struct {
	Text  string
	Box   image.Rectangle
	Space bool
	Edges []int
}

// Line is a single OCR text line in reading order.
type Line []Word

// Engine recognizes text lines inside an RGBA image.
type Engine interface {
	Name() string
	Read(img *image.RGBA) ([]Line, error)
}

// Span marks a sensitive UTF-8 byte range inside the text returned by Read
// together with its placeholder label (e.g. {{CCDX_...}}).
type Span struct {
	Start int    `json:"start"`
	End   int    `json:"end"`
	Label string `json:"label"`
}

// UnreadError classifies why an image could not be read or masked.
type UnreadError struct {
	Reason string
	Err    error
}

func (e *UnreadError) Error() string {
	if e.Err != nil {
		return e.Err.Error()
	}
	return e.Reason
}

func (e *UnreadError) Unwrap() error { return e.Err }

// ReadResult is returned by Read for unified detection in the host process.
type ReadResult struct {
	Text     string
	Engine   string
	Format   string
	Width    int
	Height   int
	ImageKey string
}

// RedactResult is returned by Redact after masking sensitive spans.
type RedactResult struct {
	MediaType string
	Data      string
}

// MaxPixels caps decoded image size (64 MP) before allocating pixel memory.
const MaxPixels = 64 << 20

// ErrOCRModelMissing indicates the optional PP-OCRv6 files are not installed.
var ErrOCRModelMissing = errors.New("optional PP-OCR model is not installed")

var (
	systemOnce = sync.OnceValue(platform)
	systemHook func() Engine
)

func systemEngine() Engine {
	if systemHook != nil {
		return systemHook()
	}
	return systemOnce()
}

// System returns the OS-native OCR engine identifier ("vision", "winocr") or "".
func System() string {
	if e := systemEngine(); e != nil {
		return e.Name()
	}
	return ""
}

// Engines returns all OCR engines supported by this binary ("vision" on macOS,
// "winocr" and "ppocr" on Windows).
func Engines() []string {
	out := make([]string, 0, 2)
	if name := System(); name != "" {
		out = append(out, name)
	}
	if ppSupported {
		out = append(out, "ppocr")
	}
	return out
}

// OCRModelLoaded reports whether optional PP-OCR weights are currently resident in memory.
func OCRModelLoaded() bool { return ppLoaded() }

// Unload releases optional PP-OCR weights, clears in-memory image caches, and
// returns freed heap pages to the OS.
func Unload() {
	ppUnload()
	purge()
	debug.FreeOSMemory()
}

func resolveEngine(mode, ocrDir string) (Engine, error) {
	switch mode {
	case "", "auto":
		if ppSupported && ppFilesExist(ocrDir) {
			return ppEngineFor(ocrDir), nil
		}
		if e := systemEngine(); e != nil {
			return e, nil
		}
		return nil, &UnreadError{Reason: "no_reader", Err: errors.New("no OCR engine is available on this system")}
	case "system":
		if e := systemEngine(); e != nil {
			return e, nil
		}
		return nil, &UnreadError{Reason: "no_reader", Err: errors.New("system OCR is not available on this platform")}
	case "ppocr":
		if !ppSupported {
			// On macOS, Apple Vision handles OCR natively; map any legacy
			// "ppocr" preference to the system engine instead of failing.
			if e := systemEngine(); e != nil {
				return e, nil
			}
			return nil, &UnreadError{Reason: "no_reader", Err: errors.New("PP-OCR is only bundled on Windows and no system OCR engine is available")}
		}
		if !ppFilesExist(ocrDir) {
			return nil, &UnreadError{Reason: "ocr_model_missing", Err: ErrOCRModelMissing}
		}
		return ppEngineFor(ocrDir), nil
	default:
		return nil, &UnreadError{Reason: "invalid_engine", Err: fmt.Errorf("unknown OCR engine %q", mode)}
	}
}

// Limit concurrent OCR executions to avoid saturating CPU/memory.
var busy = make(chan struct{}, 2)

type decoded struct {
	img    image.Image
	format string
	width  int
	height int
}

type readEntry struct {
	lines  []Line
	text   string
	pos    []at
	format string
	width  int
	height int
}

type covered struct {
	mediaType string
	data      string
}

type readKey struct {
	sum    [32]byte
	engine string
}

var (
	reads   = newLRU[readKey, readEntry](512, func(readEntry) int { return 1 })
	decodedLRU = newLRU[[32]byte, decoded](64<<20, func(d decoded) int { return max(1, d.width*d.height*4) })
	outs    = newLRU[[32]byte, covered](64<<20, func(c covered) int { return len(c.data) + 64 })
)

func purge() {
	reads.clear()
	decodedLRU.clear()
	outs.clear()
}

// Read decodes and runs OCR on base64 image data, caching recognized words and
// decoded pixels so a subsequent Redact call needs no re-decode or re-transfer.
func Read(engineMode, ocrDir, data string) (ReadResult, error) {
	e, err := resolveEngine(engineMode, ocrDir)
	if err != nil {
		return ReadResult{}, err
	}
	sum := sha256.Sum256([]byte(data))
	keyHex := hex.EncodeToString(sum[:])
	rk := readKey{sum: sum, engine: e.Name()}
	if cached, ok := reads.get(rk); ok {
		return ReadResult{
			Text:     cached.text,
			Engine:   e.Name(),
			Format:   cached.format,
			Width:    cached.width,
			Height:   cached.height,
			ImageKey: keyHex,
		}, nil
	}
	img, err := decode(data)
	if err != nil {
		return ReadResult{}, err
	}
	busy <- struct{}{}
	lines, readErr := e.Read(toRGBA(img.img))
	<-busy
	if readErr != nil {
		return ReadResult{}, &UnreadError{Reason: "ocr_failed", Err: fmt.Errorf("%s OCR failed: %w", e.Name(), readErr)}
	}
	text, pos := textOf(lines)
	entry := readEntry{
		lines:  lines,
		text:   text,
		pos:    pos,
		format: img.format,
		width:  img.width,
		height: img.height,
	}
	reads.put(rk, entry)
	decodedLRU.put(sum, img)
	return ReadResult{
		Text:     text,
		Engine:   e.Name(),
		Format:   img.format,
		Width:    img.width,
		Height:   img.height,
		ImageKey: keyHex,
	}, nil
}

// Redact paints opaque boxes and placeholder labels over spans inside a
// previously read image and re-encodes it in its original format.
func Redact(imageKey, engineName, fallbackData string, spans []Span) (RedactResult, error) {
	rawSum, err := hex.DecodeString(imageKey)
	if err != nil || len(rawSum) != 32 {
		return RedactResult{}, &UnreadError{Reason: "invalid_image_key", Err: errors.New("invalid image key")}
	}
	var sum [32]byte
	copy(sum[:], rawSum)
	rk := readKey{sum: sum, engine: engineName}
	entry, ok := reads.get(rk)
	if !ok {
		return RedactResult{}, &UnreadError{Reason: "cache_miss", Err: errors.New("OCR reading evicted from cache")}
	}
	var boxes []patch
	for _, sp := range spans {
		if sp.Start < 0 || sp.End <= sp.Start || sp.End > len(entry.text) {
			continue
		}
		boxes = append(boxes, patchesOf(entry.lines, entry.pos, entry.text, sp)...)
	}
	if len(boxes) == 0 {
		return RedactResult{}, nil
	}
	okKey := outKey(sum, boxes)
	if cached, ok := outs.get(okKey); ok {
		return RedactResult{MediaType: cached.mediaType, Data: cached.data}, nil
	}
	img, ok := decodedLRU.get(sum)
	if !ok {
		if fallbackData == "" {
			return RedactResult{}, &UnreadError{Reason: "cache_miss", Err: errors.New("decoded image evicted from cache")}
		}
		img, err = decode(fallbackData)
		if err != nil {
			return RedactResult{}, err
		}
		decodedLRU.put(sum, img)
	}
	mediaType, outBytes, err := cover(img, boxes)
	if err != nil {
		return RedactResult{}, &UnreadError{Reason: "encode_failed", Err: err}
	}
	encoded := base64.StdEncoding.EncodeToString(outBytes)
	outs.put(okKey, covered{mediaType: mediaType, data: encoded})
	return RedactResult{MediaType: mediaType, Data: encoded}, nil
}

func detectFormat(b []byte) string {
	switch {
	case len(b) >= 8 && bytes.Equal(b[:8], []byte{0x89, 'P', 'N', 'G', '\r', '\n', 0x1a, '\n'}):
		return "png"
	case len(b) >= 3 && b[0] == 0xff && b[1] == 0xd8 && b[2] == 0xff:
		return "jpeg"
	case len(b) >= 6 && (bytes.Equal(b[:6], []byte("GIF87a")) || bytes.Equal(b[:6], []byte("GIF89a"))):
		return "gif"
	default:
		return ""
	}
}

func decode(data string) (decoded, error) {
	b, err := unbase64(data)
	if err != nil {
		return decoded{}, &UnreadError{Reason: "decode_failed", Err: fmt.Errorf("invalid base64: %w", err)}
	}
	format := detectFormat(b)
	var cfg image.Config
	switch format {
	case "png":
		cfg, err = png.DecodeConfig(bytes.NewReader(b))
	case "jpeg":
		cfg, err = jpeg.DecodeConfig(bytes.NewReader(b))
	case "gif":
		cfg, err = gif.DecodeConfig(bytes.NewReader(b))
	default:
		return decoded{}, &UnreadError{Reason: "unsupported_format", Err: errors.New("unsupported image format")}
	}
	if err != nil {
		return decoded{}, &UnreadError{Reason: "decode_failed", Err: fmt.Errorf("failed to read %s header: %w", format, err)}
	}
	if cfg.Width <= 0 || cfg.Height <= 0 || int64(cfg.Width)*int64(cfg.Height) > MaxPixels {
		return decoded{}, &UnreadError{Reason: "too_large", Err: fmt.Errorf("image %dx%d exceeds maximum pixel limit", cfg.Width, cfg.Height)}
	}
	var img image.Image
	switch format {
	case "png":
		img, err = png.Decode(bytes.NewReader(b))
	case "jpeg":
		img, err = jpeg.Decode(bytes.NewReader(b))
	case "gif":
		switch gifFrames(b) {
		case 0:
			return decoded{}, &UnreadError{Reason: "decode_failed", Err: errors.New("malformed GIF structure")}
		case 2:
			return decoded{}, &UnreadError{Reason: "animated_gif", Err: errors.New("animated GIF cannot be masked")}
		}
		if img, err = gif.Decode(bytes.NewReader(b)); err == nil {
			p, ok := img.(*image.Paletted)
			if !ok {
				return decoded{}, &UnreadError{Reason: "decode_failed", Err: errors.New("unexpected GIF image type")}
			}
			if p.Rect != image.Rect(0, 0, cfg.Width, cfg.Height) {
				full := image.NewPaletted(image.Rect(0, 0, cfg.Width, cfg.Height), p.Palette)
				draw.Draw(full, p.Rect, p, p.Rect.Min, draw.Src)
				img = full
			}
		}
	}
	if err != nil {
		return decoded{}, &UnreadError{Reason: "decode_failed", Err: fmt.Errorf("failed to decode %s: %w", format, err)}
	}
	return decoded{img: img, format: format, width: cfg.Width, height: cfg.Height}, nil
}

// gifFrames counts GIF image descriptors before decoding any frame (0 invalid,
// 1 static, 2 animated >1 frame) to avoid LZW memory bombs.
func gifFrames(b []byte) int {
	if len(b) < 13 {
		return 0
	}
	i := 13
	if b[10]&0x80 != 0 {
		i += 3 << (b[10]&7 + 1)
	}
	blocks := func() bool {
		for i < len(b) {
			n := int(b[i])
			i += 1 + n
			if n == 0 {
				return i <= len(b)
			}
		}
		return false
	}
	frames := 0
	for i < len(b) {
		switch b[i] {
		case 0x21:
			i += 2
			if !blocks() {
				return 0
			}
		case 0x2c:
			if frames++; frames > 1 {
				return 2
			}
			if i+10 > len(b) {
				return 0
			}
			if f := b[i+9]; f&0x80 != 0 {
				i += 3 << (f&7 + 1)
			}
			i += 11
			if !blocks() {
				return 0
			}
		case 0x3b:
			return frames
		default:
			return 0
		}
	}
	return frames
}

func unbase64(data string) ([]byte, error) {
	if strings.ContainsAny(data, "\r\n \t") {
		data = strings.NewReplacer("\r", "", "\n", "", " ", "", "\t", "").Replace(data)
	}
	data = strings.TrimRight(data, "=")
	if strings.ContainsAny(data, "-_") {
		return base64.RawURLEncoding.DecodeString(data)
	}
	return base64.RawStdEncoding.DecodeString(data)
}

func toRGBA(img image.Image) *image.RGBA {
	if m, ok := img.(*image.RGBA); ok && m.Rect.Min == (image.Point{}) {
		return m
	}
	b := img.Bounds()
	m := image.NewRGBA(image.Rect(0, 0, b.Dx(), b.Dy()))
	draw.Draw(m, m.Rect, img, b.Min, draw.Src)
	return m
}

type at struct {
	start, end, line, word int
}

func textOf(lines []Line) (string, []at) {
	var b strings.Builder
	var out []at
	for li, l := range lines {
		if li > 0 {
			b.WriteByte('\n')
		}
		for wi, w := range l {
			if wi > 0 && w.Space {
				b.WriteByte(' ')
			}
			start := b.Len()
			b.WriteString(asTyped(w.Text))
			out = append(out, at{start, b.Len(), li, wi})
		}
	}
	return b.String(), out
}

// asTyped normalizes common OCR artifacts (unicode dashes, full-width ASCII,
// and Cyrillic/Greek homoglyphs inside Latin tokens) while preserving rune count 1:1.
func asTyped(s string) string {
	if !strings.ContainsFunc(s, func(r rune) bool { return r >= 0x2010 || (r >= 0x370 && r < 0x530) }) {
		return s
	}
	latin := strings.ContainsFunc(s, func(r rune) bool { return r < 0x80 && (unicode.IsLetter(r) || unicode.IsDigit(r)) })
	return strings.Map(func(r rune) rune {
		switch {
		case r >= 0x2010 && r <= 0x2015, r == 0x2212, r == 0xfe58, r == 0xfe63:
			return '-'
		case r >= 0xff01 && r <= 0xff5e:
			return r - 0xff01 + '!'
		case latin:
			if l, ok := lookAlike[r]; ok {
				return l
			}
		}
		return r
	}, s)
}

var lookAlike = map[rune]rune{
	// Cyrillic
	'а': 'a', 'с': 'c', 'ԁ': 'd', 'е': 'e', 'һ': 'h', 'і': 'i', 'ј': 'j', 'ӏ': 'l',
	'о': 'o', 'р': 'p', 'ԛ': 'q', 'ѕ': 's', 'у': 'y', 'ԝ': 'w', 'х': 'x',
	'А': 'A', 'В': 'B', 'С': 'C', 'Е': 'E', 'Н': 'H', 'І': 'I', 'Ј': 'J', 'К': 'K',
	'М': 'M', 'О': 'O', 'Р': 'P', 'Ѕ': 'S', 'Т': 'T', 'Х': 'X', 'У': 'Y', 'Ԛ': 'Q', 'Ԝ': 'W',
	// Greek
	'ο': 'o', 'ρ': 'p', 'ν': 'v', 'ι': 'i', 'α': 'a', 'κ': 'k', 'χ': 'x', 'υ': 'u',
	'Α': 'A', 'Β': 'B', 'Ε': 'E', 'Ζ': 'Z', 'Η': 'H', 'Ι': 'I', 'Κ': 'K', 'Μ': 'M',
	'Ν': 'N', 'Ο': 'O', 'Ρ': 'P', 'Τ': 'T', 'Υ': 'Y', 'Χ': 'X',
}

func unspaced(r rune) bool {
	return unicode.In(r, unicode.Han, unicode.Hiragana, unicode.Katakana, unicode.Hangul)
}

func spaced(a, b string) bool {
	last, _ := utf8.DecodeLastRuneInString(a)
	first, _ := utf8.DecodeRuneInString(b)
	return !unspaced(last) || !unspaced(first)
}

const pad = 0.2

type patch struct {
	box    image.Rectangle
	label  string
	lo, hi int
}

func patchesOf(lines []Line, pos []at, text string, sp Span) []patch {
	var out []patch
	line := -1
	for _, w := range pos {
		if w.start >= sp.End || w.end <= sp.Start {
			continue
		}
		word := lines[w.line][w.word]
		r := word.part(text[w.start:w.end], max(sp.Start, w.start)-w.start, min(sp.End, w.end)-w.start)
		if r.Empty() {
			continue
		}
		if w.line == line {
			out[len(out)-1].box = out[len(out)-1].box.Union(r)
			continue
		}
		line = w.line
		out = append(out, patch{box: r})
	}
	widest := 0
	for i, q := range out {
		if q.box.Dx() > out[widest].box.Dx() {
			widest = i
		}
	}
	if len(out) > 0 {
		q := &out[widest]
		q.label = sp.Label
		q.lo, q.hi = room(lines, q.box)
	}
	return out
}

func room(lines []Line, box image.Rectangle) (lo, hi int) {
	lo, hi = math.MinInt32, math.MaxInt32
	for _, l := range lines {
		for _, w := range l {
			b := w.Box
			if mid := (b.Min.Y + b.Max.Y) / 2; mid < box.Min.Y || mid >= box.Max.Y {
				if mid = (box.Min.Y + box.Max.Y) / 2; mid < b.Min.Y || mid >= b.Max.Y {
					continue
				}
			}
			switch {
			case b.Max.X <= box.Min.X:
				lo = max(lo, b.Max.X)
			case b.Min.X >= box.Max.X:
				hi = min(hi, b.Min.X)
			default:
				if b.Min.X < box.Min.X {
					lo = max(lo, box.Min.X)
				}
				if b.Max.X > box.Max.X {
					hi = min(hi, box.Max.X)
				}
			}
		}
	}
	return lo, hi
}

func (w Word) part(typed string, a, b int) image.Rectangle {
	n := utf8.RuneCountInString(typed)
	if (a <= 0 && b >= len(typed)) || n == 0 {
		return w.Box
	}
	i := utf8.RuneCountInString(typed[:a])
	j := i + utf8.RuneCountInString(typed[a:b])
	edges, guessed := w.Edges, false
	if !edgesFit(edges, n, w.Box) {
		edges, guessed = guessEdges(typed, w.Box), true
	}
	x0, x1 := edges[i], edges[j]
	if guessed {
		mono := func(k int) int { return w.Box.Min.X + (w.Box.Dx()*k+n/2)/n }
		x0, x1 = min(x0, mono(i)), max(x1, mono(j))
		m := (w.Box.Dx() + n - 1) / n
		if i > 0 {
			x0 -= m
		}
		if j < n {
			x1 += m
		}
	}
	return image.Rect(max(x0, w.Box.Min.X), w.Box.Min.Y, min(x1, w.Box.Max.X), w.Box.Max.Y)
}

func edgesFit(e []int, n int, box image.Rectangle) bool {
	if len(e) != n+1 || e[0] < box.Min.X-1 || e[n] > box.Max.X+1 {
		return false
	}
	for k := 1; k <= n; k++ {
		if e[k] <= e[k-1] {
			return false
		}
	}
	return true
}

func guessEdges(typed string, box image.Rectangle) []int {
	var ws []float64
	total := 0.0
	for _, r := range typed {
		w := 1.0
		switch {
		case strings.ContainsRune("ijlI.,:;'|!`", r):
			w = 0.5
		case strings.ContainsRune("frt()[]{}-/\\\"", r):
			w = 0.7
		case strings.ContainsRune("mwMW@", r):
			w = 1.5
		case unicode.IsUpper(r):
			w = 1.2
		case r >= 0x1100 && (unspaced(r) || (r >= 0xff00 && r <= 0xffef)):
			w = 2
		}
		ws = append(ws, w)
		total += w
	}
	e := make([]int, len(ws)+1)
	e[0] = box.Min.X
	sum := 0.0
	for k, w := range ws {
		sum += w
		e[k+1] = box.Min.X + int(float64(box.Dx())*sum/total+0.5)
	}
	return e
}

func widen(r image.Rectangle, textHeight int, s string, lo, hi int) image.Rectangle {
	h, w, ok := labelEm(s)
	if !ok {
		return r
	}
	size := max(float64(minLabelPx), min(0.84*float64(r.Dy())/h, 0.84*float64(textHeight)/h))
	if size > 0.84*float64(r.Dy())/h || labelSize(r, h, w) >= size {
		return r
	}
	more := int(math.Ceil(size*w/0.94)) - r.Dx()
	if more <= 0 {
		return r
	}
	right := min(more, max(0, hi-r.Max.X))
	r.Max.X += right
	r.Min.X -= min(more-right, max(0, r.Min.X-lo))
	return r
}

func cover(img decoded, boxes []patch) (mediaType string, out []byte, err error) {
	b := img.img.Bounds()
	var m draw.Image
	ink, paper := image.Image(image.Black), image.Image(image.White)
	switch src := img.img.(type) {
	case *image.Paletted:
		p := image.NewPaletted(src.Rect, append(color.Palette(nil), src.Palette...))
		copy(p.Pix, src.Pix)
		ink = image.NewUniform(p.Palette[inkIndex(&p.Palette)])
		paper = image.NewUniform(p.Palette[paperIndex(&p.Palette)])
		m = p
	case *image.RGBA, *image.NRGBA, *image.Gray, *image.RGBA64, *image.NRGBA64, *image.Gray16:
		m = cloneDraw(src)
	default:
		n := image.NewNRGBA(b)
		draw.Draw(n, b, src, b.Min, draw.Src)
		m = n
	}
	labels := make([]image.Rectangle, len(boxes))
	for i, p := range boxes {
		r := p.box
		grow := max(2, int(float64(r.Dy())*pad+0.5))
		r = r.Inset(-grow)
		if p.label != "" {
			r = widen(r, p.box.Dy(), p.label, max(p.lo+grow, 0), min(p.hi-grow, b.Dx()))
		}
		r = r.Add(b.Min).Intersect(b)
		draw.Draw(m, r, ink, image.Point{}, draw.Src)
		labels[i] = r
	}
	for i, p := range boxes {
		if p.label != "" {
			drawLabel(m, labels[i], p.label, paper)
		}
	}
	var w bytes.Buffer
	switch img.format {
	case "png":
		mediaType = "image/png"
		err = (&png.Encoder{CompressionLevel: png.DefaultCompression}).Encode(&w, m)
	case "jpeg":
		mediaType = "image/jpeg"
		err = jpeg.Encode(&w, m, &jpeg.Options{Quality: 92})
	case "gif":
		mediaType = "image/gif"
		err = gif.Encode(&w, m, &gif.Options{NumColors: 256})
	default:
		mediaType = "image/png"
		err = png.Encode(&w, m)
	}
	return mediaType, w.Bytes(), err
}

func inkIndex(p *color.Palette) int {
	best, dark := -1, uint32(1<<32-1)
	for i, c := range *p {
		r, g, b, a := c.RGBA()
		if a != 0xffff {
			continue
		}
		if y := 299*r + 587*g + 114*b; y < dark {
			best, dark = i, y
		}
	}
	if dark == 0 {
		return best
	}
	if len(*p) < 256 {
		*p = append(*p, color.Black)
		return len(*p) - 1
	}
	if best < 0 {
		return 0
	}
	return best
}

func paperIndex(p *color.Palette) int {
	best, light := -1, -1
	for i, c := range *p {
		r, g, b, a := c.RGBA()
		if a != 0xffff {
			continue
		}
		if y := int(299*r + 587*g + 114*b); y > light {
			best, light = i, y
		}
	}
	if light == 1000*0xffff {
		return best
	}
	if len(*p) < 256 {
		*p = append(*p, color.White)
		return len(*p) - 1
	}
	return max(best, 0)
}

func cloneDraw(img image.Image) draw.Image {
	switch src := img.(type) {
	case *image.RGBA:
		return &image.RGBA{Pix: bytes.Clone(src.Pix), Stride: src.Stride, Rect: src.Rect}
	case *image.NRGBA:
		return &image.NRGBA{Pix: bytes.Clone(src.Pix), Stride: src.Stride, Rect: src.Rect}
	case *image.Gray:
		return &image.Gray{Pix: bytes.Clone(src.Pix), Stride: src.Stride, Rect: src.Rect}
	case *image.RGBA64:
		return &image.RGBA64{Pix: bytes.Clone(src.Pix), Stride: src.Stride, Rect: src.Rect}
	case *image.NRGBA64:
		return &image.NRGBA64{Pix: bytes.Clone(src.Pix), Stride: src.Stride, Rect: src.Rect}
	case *image.Gray16:
		return &image.Gray16{Pix: bytes.Clone(src.Pix), Stride: src.Stride, Rect: src.Rect}
	}
	b := img.Bounds()
	n := image.NewNRGBA(b)
	draw.Draw(n, b, img, b.Min, draw.Src)
	return n
}

func outKey(sum [32]byte, boxes []patch) [32]byte {
	h := sha256.New()
	h.Write(sum[:])
	for _, p := range boxes {
		r := p.box
		fmt.Fprintf(h, "%d,%d,%d,%d,%q,%d,%d;", r.Min.X, r.Min.Y, r.Max.X, r.Max.Y, p.label, p.lo, p.hi)
	}
	var k [32]byte
	h.Sum(k[:0])
	return k
}

type lru[K comparable, V any] struct {
	mu   sync.Mutex
	max  int
	n    int
	size func(V) int
	ll   *list.List
	at   map[K]*list.Element
}

type lruEntry[K comparable, V any] struct {
	k K
	v V
}

func newLRU[K comparable, V any](max int, size func(V) int) *lru[K, V] {
	return &lru[K, V]{max: max, size: size, ll: list.New(), at: map[K]*list.Element{}}
}

func (c *lru[K, V]) get(k K) (V, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e, ok := c.at[k]; ok {
		c.ll.MoveToFront(e)
		return e.Value.(lruEntry[K, V]).v, true
	}
	var zero V
	return zero, false
}

func (c *lru[K, V]) put(k K, v V) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if e, ok := c.at[k]; ok {
		c.n -= c.size(e.Value.(lruEntry[K, V]).v)
		c.ll.Remove(e)
	}
	c.at[k] = c.ll.PushFront(lruEntry[K, V]{k, v})
	c.n += c.size(v)
	for c.n > c.max && c.ll.Len() > 1 {
		e := c.ll.Back()
		c.n -= c.size(e.Value.(lruEntry[K, V]).v)
		delete(c.at, e.Value.(lruEntry[K, V]).k)
		c.ll.Remove(e)
	}
}

func (c *lru[K, V]) clear() {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.ll.Init()
	c.at = map[K]*list.Element{}
	c.n = 0
}
