//go:build windows

package imgmask

import (
	"encoding/hex"
	"errors"
	"fmt"
	"image"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
	"unsafe"
)

// platform is Windows' own reader, Windows.Media.Ocr (Windows 10+), called
// directly through WinRT's COM ABI with zero cgo and zero external packages.
func platform() Engine {
	w := &winOCR{work: make(chan winJob)}
	ready := make(chan error)
	go w.loop(ready)
	if err := <-ready; err != nil {
		return nil
	}
	return w
}

type winOCR struct {
	work   chan winJob
	detail string
}

type winJob struct {
	img  *image.RGBA
	done chan winDone
}

type winDone struct {
	lines []Line
	err   error
}

func (w *winOCR) Name() string { return "winocr" }

func (w *winOCR) Read(img *image.RGBA) ([]Line, error) {
	done := make(chan winDone, 1)
	w.work <- winJob{img, done}
	d := <-done
	return d.lines, d.err
}

const loadLibrarySearchSystem32 = 0x00000800

type combaseProcs struct {
	once                   sync.Once
	err                    error
	roInitialize           uintptr
	roGetActivationFactory uintptr
	windowsCreateString    uintptr
	windowsDeleteString    uintptr
	windowsGetStringRaw    uintptr
}

var combase combaseProcs

func (c *combaseProcs) load() error {
	c.once.Do(func() {
		k32 := syscall.NewLazyDLL("kernel32.dll")
		loadEx := k32.NewProc("LoadLibraryExW")
		if err := loadEx.Find(); err != nil {
			c.err = err
			return
		}
		name, err := syscall.UTF16PtrFromString("combase.dll")
		if err != nil {
			c.err = err
			return
		}
		h, _, callErr := loadEx.Call(uintptr(unsafe.Pointer(name)), 0, loadLibrarySearchSystem32)
		if h == 0 {
			c.err = callErr
			return
		}
		mod := syscall.Handle(h)
		resolve := func(sym string) (uintptr, error) {
			p, err := syscall.GetProcAddress(mod, sym)
			if err != nil {
				return 0, fmt.Errorf("combase.dll %s: %w", sym, err)
			}
			return p, nil
		}
		if c.roInitialize, c.err = resolve("RoInitialize"); c.err != nil {
			return
		}
		if c.roGetActivationFactory, c.err = resolve("RoGetActivationFactory"); c.err != nil {
			return
		}
		if c.windowsCreateString, c.err = resolve("WindowsCreateString"); c.err != nil {
			return
		}
		if c.windowsDeleteString, c.err = resolve("WindowsDeleteString"); c.err != nil {
			return
		}
		c.windowsGetStringRaw, c.err = resolve("WindowsGetStringRawBuffer")
	})
	return c.err
}

type winGUID struct {
	Data1 uint32
	Data2 uint16
	Data3 uint16
	Data4 [8]byte
}

func parseGUID(s string) winGUID {
	parts := strings.Split(s, "-")
	if len(parts) != 5 {
		panic("invalid GUID: " + s)
	}
	d1, err1 := strconv.ParseUint(parts[0], 16, 32)
	d2, err2 := strconv.ParseUint(parts[1], 16, 16)
	d3, err3 := strconv.ParseUint(parts[2], 16, 16)
	b4, err4 := hex.DecodeString(parts[3] + parts[4])
	if err1 != nil || err2 != nil || err3 != nil || err4 != nil || len(b4) != 8 {
		panic("invalid GUID: " + s)
	}
	var g winGUID
	g.Data1 = uint32(d1)
	g.Data2 = uint16(d2)
	g.Data3 = uint16(d3)
	copy(g.Data4[:], b4)
	return g
}

var (
	iidOcrEngineStatics          = parseGUID("5bffa85a-3384-3540-9940-699120d428a8")
	iidLanguageFactory           = parseGUID("9b0252ac-0c27-44f8-b792-9793fb66c63e")
	iidSoftwareBitmapStatics     = parseGUID("df0385db-672f-4a9d-806e-c2442f343e86")
	iidCryptographicBufferStatic = parseGUID("320b7e22-3cb0-4cdf-8663-1d28910065eb")
	iidAsyncInfo                 = parseGUID("00000036-0000-0000-c000-000000000046")
	iidClosable                  = parseGUID("30d5a829-7fa4-4026-83bb-d75bae4ea99e")
)

const (
	qi      = 0
	release = 2

	ocrMaxImageDimension    = 6 // IOcrEngineStatics
	ocrIsLanguageSupported  = 8
	ocrTryCreateFromLang    = 9
	ocrTryCreateFromProfile = 10
	ocrRecognizeAsync       = 6 // IOcrEngine
	ocrRecognizerLanguage   = 7
	langCreate              = 6  // ILanguageFactory
	langTag                 = 6  // ILanguage
	bitmapCopyFromBuffer    = 9  // ISoftwareBitmapStatics
	bufferFromByteArray     = 9  // ICryptographicBufferStatics
	asyncStatus             = 7  // IAsyncInfo
	asyncErrorCode          = 8  // IAsyncInfo
	asyncCancel             = 9  // IAsyncInfo
	asyncGetResults         = 8  // IAsyncOperation<T>
	resultLines             = 6  // IOcrResult
	lineWords               = 6  // IOcrLine
	wordRect                = 6  // IOcrWord
	wordText                = 7  // IOcrWord
	vectorGetAt             = 6  // IVectorView<T>
	vectorSize              = 7  // IVectorView<T>
	pixelBgra8              = 87 // BitmapPixelFormat
	asyncStarted            = 0
	asyncCompleted          = 1
)

func addr(a uintptr) unsafe.Pointer { return *(*unsafe.Pointer)(unsafe.Pointer(&a)) }

//go:uintptrescapes
func comCall(obj uintptr, idx int, args ...uintptr) error {
	vtbl := *(*uintptr)(addr(obj))
	fn := *(*uintptr)(unsafe.Add(addr(vtbl), uintptr(idx)*unsafe.Sizeof(uintptr(0))))
	hr, _, _ := syscall.SyscallN(fn, append([]uintptr{obj}, args...)...)
	if int32(hr) < 0 {
		return fmt.Errorf("WinRT error 0x%08x", uint32(hr))
	}
	return nil
}

func comFree(obj uintptr) {
	if obj != 0 {
		_ = comCall(obj, release)
	}
}

func hstring(s string) (uintptr, error) {
	u, err := syscall.UTF16FromString(s)
	if err != nil {
		return 0, err
	}
	var h uintptr
	hr, _, _ := syscall.SyscallN(combase.windowsCreateString, uintptr(unsafe.Pointer(&u[0])), uintptr(len(u)-1), uintptr(unsafe.Pointer(&h)))
	if int32(hr) < 0 {
		return 0, fmt.Errorf("WindowsCreateString: 0x%08x", uint32(hr))
	}
	return h, nil
}

func deleteHString(h uintptr) {
	if h != 0 {
		syscall.SyscallN(combase.windowsDeleteString, h)
	}
}

func gostring(h uintptr) string {
	if h == 0 {
		return ""
	}
	var n uint32
	p, _, _ := syscall.SyscallN(combase.windowsGetStringRaw, h, uintptr(unsafe.Pointer(&n)))
	if p == 0 || n == 0 {
		return ""
	}
	return syscall.UTF16ToString(unsafe.Slice((*uint16)(addr(p)), n))
}

func factory(class string, iid winGUID) (uintptr, error) {
	h, err := hstring(class)
	if err != nil {
		return 0, err
	}
	defer deleteHString(h)
	var f uintptr
	hr, _, _ := syscall.SyscallN(combase.roGetActivationFactory, h, uintptr(unsafe.Pointer(&iid)), uintptr(unsafe.Pointer(&f)))
	if int32(hr) < 0 {
		return 0, fmt.Errorf("%s: WinRT error 0x%08x", class, uint32(hr))
	}
	return f, nil
}

type winState struct {
	engines []uintptr
	names   []string
	max     int
	bitmaps uintptr
	buffers uintptr
}

func (w *winOCR) loop(ready chan<- error) {
	runtime.LockOSThread()
	if err := combase.load(); err != nil {
		ready <- err
		return
	}
	// RoInitialize(RO_INIT_MULTITHREADED); RPC_E_CHANGED_MODE (0x80010106) is acceptable.
	if hr, _, _ := syscall.SyscallN(combase.roInitialize, 1); int32(hr) < 0 && uint32(hr) != 0x80010106 {
		ready <- fmt.Errorf("RoInitialize: 0x%08x", uint32(hr))
		return
	}
	st, err := winStart()
	if err != nil {
		ready <- err
		return
	}
	w.detail = "Windows OCR (" + strings.Join(st.names, ", ") + ")"
	ready <- nil
	for j := range w.work {
		lines, err := st.read(j.img)
		j.done <- winDone{lines, err}
	}
}

func winStart() (*winState, error) {
	statics, err := factory("Windows.Media.Ocr.OcrEngine", iidOcrEngineStatics)
	if err != nil {
		return nil, err
	}
	defer comFree(statics)
	st := &winState{}
	var maxDim uint32
	if comCall(statics, ocrMaxImageDimension, uintptr(unsafe.Pointer(&maxDim))) == nil && maxDim > 0 {
		st.max = int(maxDim)
	} else {
		st.max = 10000
	}
	add := func(e uintptr) {
		if e == 0 {
			return
		}
		name := ""
		var lang uintptr
		if comCall(e, ocrRecognizerLanguage, uintptr(unsafe.Pointer(&lang))) == nil && lang != 0 {
			var tag uintptr
			if comCall(lang, langTag, uintptr(unsafe.Pointer(&tag))) == nil {
				name = gostring(tag)
				deleteHString(tag)
			}
			comFree(lang)
		}
		for _, n := range st.names {
			if strings.EqualFold(n, name) {
				comFree(e)
				return
			}
		}
		if strings.HasPrefix(strings.ToLower(name), "en") {
			for _, n := range st.names {
				if strings.HasPrefix(strings.ToLower(n), "en") {
					comFree(e)
					return
				}
			}
		}
		st.engines, st.names = append(st.engines, e), append(st.names, name)
	}
	if langs, err := factory("Windows.Globalization.Language", iidLanguageFactory); err == nil {
		if h, err := hstring("en-US"); err == nil {
			var lang uintptr
			if comCall(langs, langCreate, h, uintptr(unsafe.Pointer(&lang))) == nil {
				var ok byte
				if comCall(statics, ocrIsLanguageSupported, lang, uintptr(unsafe.Pointer(&ok))) == nil && ok != 0 {
					var e uintptr
					if comCall(statics, ocrTryCreateFromLang, lang, uintptr(unsafe.Pointer(&e))) == nil {
						add(e)
					}
				}
				comFree(lang)
			}
			deleteHString(h)
		}
		comFree(langs)
	}
	var e uintptr
	if comCall(statics, ocrTryCreateFromProfile, uintptr(unsafe.Pointer(&e))) == nil {
		add(e)
	}
	if len(st.engines) == 0 {
		return nil, errors.New("Windows has no OCR language installed")
	}
	if st.bitmaps, err = factory("Windows.Graphics.Imaging.SoftwareBitmap", iidSoftwareBitmapStatics); err != nil {
		return nil, err
	}
	if st.buffers, err = factory("Windows.Security.Cryptography.CryptographicBuffer", iidCryptographicBufferStatic); err != nil {
		comFree(st.bitmaps)
		return nil, err
	}
	return st, nil
}

// scaleBilinearRGBA downscales src into w x h using pure-Go bilinear sampling.
func scaleBilinearRGBA(src *image.RGBA, w, h int) *image.RGBA {
	dst := image.NewRGBA(image.Rect(0, 0, w, h))
	sw, sh := src.Rect.Dx(), src.Rect.Dy()
	sx := float64(sw) / float64(w)
	sy := float64(sh) / float64(h)
	for y := 0; y < h; y++ {
		fy := (float64(y)+0.5)*sy - 0.5
		if fy < 0 {
			fy = 0
		}
		y0 := int(fy)
		y1 := min(y0+1, sh-1)
		wy := fy - float64(y0)
		for x := 0; x < w; x++ {
			fx := (float64(x)+0.5)*sx - 0.5
			if fx < 0 {
				fx = 0
			}
			x0 := int(fx)
			x1 := min(x0+1, sw-1)
			wx := fx - float64(x0)
			o00 := y0*src.Stride + x0*4
			o01 := y0*src.Stride + x1*4
			o10 := y1*src.Stride + x0*4
			o11 := y1*src.Stride + x1*4
			do := y*dst.Stride + x*4
			w00 := (1 - wx) * (1 - wy)
			w01 := wx * (1 - wy)
			w10 := (1 - wx) * wy
			w11 := wx * wy
			for c := 0; c < 4; c++ {
				v := float64(src.Pix[o00+c])*w00 + float64(src.Pix[o01+c])*w01 +
					float64(src.Pix[o10+c])*w10 + float64(src.Pix[o11+c])*w11
				dst.Pix[do+c] = uint8(v + 0.5)
			}
		}
	}
	return dst
}

func (st *winState) read(img *image.RGBA) ([]Line, error) {
	b := img.Rect
	if b.Empty() {
		return nil, nil
	}
	scale := 1.0
	src := img
	if d := max(b.Dx(), b.Dy()); d > st.max {
		scale = float64(d) / float64(st.max)
		w, h := max(1, int(float64(b.Dx())/scale)), max(1, int(float64(b.Dy())/scale))
		src = scaleBilinearRGBA(img, w, h)
	}
	bgra := make([]byte, len(src.Pix))
	for i := 0; i+3 < len(src.Pix); i += 4 {
		bgra[i], bgra[i+1], bgra[i+2], bgra[i+3] = src.Pix[i+2], src.Pix[i+1], src.Pix[i], src.Pix[i+3]
	}
	var buf uintptr
	if err := comCall(st.buffers, bufferFromByteArray, uintptr(len(bgra)), uintptr(unsafe.Pointer(&bgra[0])), uintptr(unsafe.Pointer(&buf))); err != nil {
		return nil, fmt.Errorf("CryptographicBuffer: %w", err)
	}
	defer comFree(buf)
	var bmp uintptr
	if err := comCall(st.bitmaps, bitmapCopyFromBuffer, buf, pixelBgra8, uintptr(src.Rect.Dx()), uintptr(src.Rect.Dy()), uintptr(unsafe.Pointer(&bmp))); err != nil {
		return nil, fmt.Errorf("SoftwareBitmap: %w", err)
	}
	defer func() {
		var c uintptr
		if comCall(bmp, qi, uintptr(unsafe.Pointer(&iidClosable)), uintptr(unsafe.Pointer(&c))) == nil {
			_ = comCall(c, 6)
			comFree(c)
		}
		comFree(bmp)
	}()
	var all []Line
	for _, e := range st.engines {
		lines, err := recognize(e, bmp, scale)
		if err != nil {
			return nil, err
		}
		all = append(all, lines...)
	}
	return all, nil
}

func recognize(engine, bmp uintptr, scale float64) ([]Line, error) {
	var op uintptr
	if err := comCall(engine, ocrRecognizeAsync, bmp, uintptr(unsafe.Pointer(&op))); err != nil {
		return nil, fmt.Errorf("RecognizeAsync: %w", err)
	}
	defer comFree(op)
	var info uintptr
	if err := comCall(op, qi, uintptr(unsafe.Pointer(&iidAsyncInfo)), uintptr(unsafe.Pointer(&info))); err != nil {
		return nil, err
	}
	defer comFree(info)
	deadline := time.Now().Add(time.Minute)
	for {
		var status int32
		if err := comCall(info, asyncStatus, uintptr(unsafe.Pointer(&status))); err != nil {
			return nil, err
		}
		if status == asyncCompleted {
			break
		}
		if status != asyncStarted {
			var code int32
			_ = comCall(info, asyncErrorCode, uintptr(unsafe.Pointer(&code)))
			return nil, fmt.Errorf("RecognizeAsync ended with status %d (0x%08x)", status, uint32(code))
		}
		if time.Now().After(deadline) {
			_ = comCall(info, asyncCancel)
			return nil, errors.New("RecognizeAsync took over a minute")
		}
		time.Sleep(2 * time.Millisecond)
	}
	var res uintptr
	if err := comCall(op, asyncGetResults, uintptr(unsafe.Pointer(&res))); err != nil {
		return nil, err
	}
	defer comFree(res)
	var lv uintptr
	if err := comCall(res, resultLines, uintptr(unsafe.Pointer(&lv))); err != nil {
		return nil, err
	}
	defer comFree(lv)
	var out []Line
	err := each(lv, func(line uintptr) error {
		var wv uintptr
		if err := comCall(line, lineWords, uintptr(unsafe.Pointer(&wv))); err != nil {
			return err
		}
		defer comFree(wv)
		var l Line
		err := each(wv, func(word uintptr) error {
			var r struct{ X, Y, W, H float32 }
			if err := comCall(word, wordRect, uintptr(unsafe.Pointer(&r))); err != nil {
				return err
			}
			var h uintptr
			if err := comCall(word, wordText, uintptr(unsafe.Pointer(&h))); err != nil {
				return err
			}
			t := gostring(h)
			deleteHString(h)
			if t == "" {
				return nil
			}
			box := image.Rect(int(float64(r.X)*scale), int(float64(r.Y)*scale), int(float64(r.X+r.W)*scale+0.999), int(float64(r.Y+r.H)*scale+0.999))
			l = append(l, Word{Text: t, Box: box, Space: len(l) > 0 && spaced(l[len(l)-1].Text, t)})
			return nil
		})
		if len(l) > 0 {
			out = append(out, l)
		}
		return err
	})
	return out, err
}

func each(v uintptr, fn func(uintptr) error) error {
	var n uint32
	if err := comCall(v, vectorSize, uintptr(unsafe.Pointer(&n))); err != nil {
		return err
	}
	for i := uint32(0); i < n; i++ {
		var it uintptr
		if err := comCall(v, vectorGetAt, uintptr(i), uintptr(unsafe.Pointer(&it))); err != nil {
			return err
		}
		err := fn(it)
		comFree(it)
		if err != nil {
			return err
		}
	}
	return nil
}
