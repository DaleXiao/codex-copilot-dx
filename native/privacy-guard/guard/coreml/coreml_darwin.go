//go:build darwin && cgo

// Package coreml runs a compiled CoreML program with an input x
// [1, s, h] and mask [1, 1, 1, s] and an output logits [1, s, k]: the
// part of internal/pii/guard that links CoreML, apart as a package with
// cgo can't have guard's Go assembly.
package coreml

/*
#cgo CFLAGS: -x objective-c -fobjc-arc
#cgo LDFLAGS: -framework CoreML -framework Foundation
#include <stdlib.h>
#include <string.h>
#import <CoreML/CoreML.h>

#define GML_MAX_SLOTS 2

static char *gmlErr(NSError *e, const char *what) {
	if (e == nil) return strdup(what);
	return strdup(e.localizedDescription.UTF8String ?: what);
}

// gmlCompile compiles the package at pkg into out (a .mlmodelc).
static char *gmlCompile(const char *pkg, const char *out) {
	@autoreleasepool {
		if (@available(macOS 13, *)) {
		} else {
			return strdup("CoreML programs need macOS 13");
		}
		NSError *err = nil;
		NSURL *c = [MLModel compileModelAtURL:[NSURL fileURLWithPath:@(pkg)] error:&err];
		if (c == nil) return gmlErr(err, "compiling failed");
		NSFileManager *fm = [NSFileManager defaultManager];
		NSURL *o = [NSURL fileURLWithPath:@(out)];
		[fm removeItemAtURL:o error:nil];
		if (![fm moveItemAtURL:c toURL:o error:&err]) {
			[fm removeItemAtURL:c error:nil];
			return gmlErr(err, "moving the compiled model failed");
		}
		return NULL;
	}
}

typedef struct {
	void *inputs;
	float *x;
	float *mask;
	long s;
	long h;
} gmlSlot;

typedef struct {
	void *model;
	gmlSlot slots[GML_MAX_SLOTS];
} gmlContext;

static void *gmlOpen(const char *path, int preferNE, char **errp) {
	@autoreleasepool {
		MLModelConfiguration *cfg = [MLModelConfiguration new];
		cfg.computeUnits = preferNE ? MLComputeUnitsCPUAndNeuralEngine : MLComputeUnitsAll;
		NSError *err = nil;
		MLModel *m = [MLModel modelWithContentsOfURL:[NSURL fileURLWithPath:@(path)] configuration:cfg error:&err];
		if (m == nil) {
			*errp = gmlErr(err, "loading failed");
			return NULL;
		}
		gmlContext *context = calloc(1, sizeof(gmlContext));
		if (context == NULL) { *errp = strdup("model context allocation failed"); return NULL; }
		context->model = (__bridge_retained void *)m;
		return context;
	}
}

static void gmlClose(void *p) {
	gmlContext *context = p;
	for (int i = 0; i < GML_MAX_SLOTS; i++) {
		if (context->slots[i].inputs != NULL) CFRelease(context->slots[i].inputs);
	}
	CFRelease(context->model);
	free(context);
}

// gmlWalk adds each operation's estimated cost in b, and its blocks', to
// cost by the device CoreML's plan prefers for it: the Neural Engine, the
// GPU, the CPU; ops counts the operations placed.
API_AVAILABLE(macos(14.4))
static void gmlWalk(MLComputePlan *plan, MLModelStructureProgramBlock *b, double *cost, long *ops) {
	for (MLModelStructureProgramOperation *op in b.operations) {
		MLComputePlanDeviceUsage *u = [plan computeDeviceUsageForMLProgramOperation:op];
		if (u != nil) {
			MLComputePlanCost *c = [plan estimatedCostOfMLProgramOperation:op];
			double w = c != nil ? c.weight : 0;
			id<MLComputeDeviceProtocol> d = u.preferredComputeDevice;
			int i = [(id)d isKindOfClass:[MLNeuralEngineComputeDevice class]] ? 0 : [(id)d isKindOfClass:[MLGPUComputeDevice class]] ? 1 : 2;
			cost[i] += w;
			ops[i]++;
		}
		for (MLModelStructureProgramBlock *sb in op.blocks) gmlWalk(plan, sb, cost, ops);
	}
}

// gmlPlan fills cost (and ops) by device, Neural Engine, GPU, CPU, as
// CoreML's compute plan for the compiled program at path places it.
static char *gmlPlan(const char *path, int preferNE, double *cost, long *ops) {
	@autoreleasepool {
		if (@available(macOS 14.4, *)) {
			MLModelConfiguration *cfg = [MLModelConfiguration new];
			cfg.computeUnits = preferNE ? MLComputeUnitsCPUAndNeuralEngine : MLComputeUnitsAll;
			dispatch_semaphore_t sem = dispatch_semaphore_create(0);
			__block MLComputePlan *plan = nil;
			__block NSError *perr = nil;
			[MLComputePlan loadContentsOfURL:[NSURL fileURLWithPath:@(path)] configuration:cfg completionHandler:^(MLComputePlan *p, NSError *e) {
				plan = p;
				perr = e;
				dispatch_semaphore_signal(sem);
			}];
			if (dispatch_semaphore_wait(sem, dispatch_time(DISPATCH_TIME_NOW, 60 * NSEC_PER_SEC)) != 0) return strdup("the compute plan took over a minute");
			if (plan == nil) return gmlErr(perr, "no compute plan");
			MLModelStructureProgram *prog = plan.modelStructure.program;
			if (prog == nil) return strdup("not an ML program");
			for (MLModelStructureProgramFunction *f in prog.functions.allValues) gmlWalk(plan, f.block, cost, ops);
			return NULL;
		}
		return strdup("the compute plan needs macOS 14.4");
	}
}

static MLMultiArray *gmlZeroArray(NSArray<NSNumber *> *shape, NSArray<NSNumber *> *strides, size_t n, NSError **err) {
	float *b = calloc(n, sizeof(float));
	if (b == NULL) return nil;
	return [[MLMultiArray alloc] initWithDataPointer:b shape:shape dataType:MLMultiArrayDataTypeFloat32
		strides:strides deallocator:^(void *p) { free(p); } error:err];
}

// Each slot is exclusively leased by Go's buffered channel, allowing up to
// GML_MAX_SLOTS concurrent predictions while keeping slot buffers unshared.
// Rows [valid, s) stay zeroed from allocation, and written prefixes are cleared
// after every prediction, including errors; no Go memory is retained by CoreML.
static char *gmlPredictSlot(gmlContext *context, gmlSlot *slot, const float *x, const float *mask, long valid, long s, long h, float *out, long k) {
	if (valid < 1 || valid > s) return strdup("invalid token count");
	MLModel *m = (__bridge MLModel *)context->model;
	NSError *err = nil;
	if (slot->inputs == NULL) {
		MLMultiArray *xa = gmlZeroArray(@[@1, @(s), @(h)], @[@(s * h), @(h), @1], (size_t)s * (size_t)h, &err);
		if (xa == nil) return gmlErr(err, "x");
		MLMultiArray *ma = gmlZeroArray(@[@1, @1, @1, @(s)], @[@(s), @(s), @(s), @1], (size_t)s, &err);
		if (ma == nil) return gmlErr(err, "mask");
		MLDictionaryFeatureProvider *in = [[MLDictionaryFeatureProvider alloc] initWithDictionary:@{
			@"x": [MLFeatureValue featureValueWithMultiArray:xa],
			@"mask": [MLFeatureValue featureValueWithMultiArray:ma],
		} error:&err];
		if (in == nil) return gmlErr(err, "inputs");
		slot->inputs = (__bridge_retained void *)in;
		slot->x = xa.dataPointer;
		slot->mask = ma.dataPointer;
		slot->s = s;
		slot->h = h;
	}
	if (slot->s != s || slot->h != h) return strdup("input dimensions changed");
	memcpy(slot->x, x, (size_t)valid * (size_t)h * sizeof(float));
	memcpy(slot->mask, mask, (size_t)s * sizeof(float));
	MLDictionaryFeatureProvider *in = (__bridge MLDictionaryFeatureProvider *)slot->inputs;
	id<MLFeatureProvider> r = [m predictionFromFeatures:in error:&err];
	if (r == nil) return gmlErr(err, "prediction failed");
	MLMultiArray *lg = [r featureValueForName:@"logits"].multiArrayValue;
	if (lg == nil || lg.shape.count != 3 || lg.shape[1].longValue != s || lg.shape[2].longValue != k) return strdup("logits have another shape");
	long s1 = lg.strides[1].longValue, s2 = lg.strides[2].longValue;
	MLMultiArrayDataType dt = lg.dataType;
	if (dt != MLMultiArrayDataTypeFloat32 && dt != MLMultiArrayDataTypeFloat16) return strdup("logits are of another type");
	[lg getBytesWithHandler:^(const void *b, NSInteger size) {
		if (dt == MLMultiArrayDataTypeFloat32) {
			const float *src = (const float *)b;
			for (long t = 0; t < valid; t++) {
				for (long c = 0; c < k; c++) {
					out[t * k + c] = src[t * s1 + c * s2];
				}
			}
		} else {
			const __fp16 *src = (const __fp16 *)b;
			for (long t = 0; t < valid; t++) {
				for (long c = 0; c < k; c++) {
					out[t * k + c] = (float)src[t * s1 + c * s2];
				}
			}
		}
	}];
	return NULL;
}

// gmlRunSlot reads x [1, valid, h] (zero-padded to s) and mask [1, 1, 1, s] into out [valid, k].
static char *gmlRunSlot(void *mp, int slotIdx, const float *x, const float *mask, long valid, long s, long h, float *out, long k) {
	@autoreleasepool {
		gmlContext *context = mp;
		if (slotIdx < 0 || slotIdx >= GML_MAX_SLOTS) return strdup("invalid slot");
		gmlSlot *slot = &context->slots[slotIdx];
		char *error = gmlPredictSlot(context, slot, x, mask, valid, s, h, out, k);
		if (slot->x != NULL) {
			long clearRows = (error == NULL && valid >= 0 && valid <= slot->s) ? valid : slot->s;
			memset(slot->x, 0, (size_t)clearRows * (size_t)slot->h * sizeof(float));
		}
		if (slot->mask != NULL) memset(slot->mask, 0, (size_t)slot->s * sizeof(float));
		return error;
	}
}
*/
import "C"

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"sync"
	"sync/atomic"
	"syscall"
	"unsafe"
)

// Available says CoreML is here.
const Available = true

const maxSlots = C.GML_MAX_SLOTS

// Compile compiles the package at pkg into out (a .mlmodelc).
func Compile(pkg, out string) error {
	cp, co := C.CString(pkg), C.CString(out)
	defer C.free(unsafe.Pointer(cp))
	defer C.free(unsafe.Pointer(co))
	if ce := C.gmlCompile(cp, co); ce != nil {
		defer C.free(unsafe.Pointer(ce))
		return errors.New(C.GoString(ce))
	}
	return nil
}

// Model is a compiled program, opened for the Neural Engine, the GPU or
// the CPU, whichever CoreML picks; callers may release it deterministically
// with Close, and a GC cleanup acts as a safety net.
type Model struct {
	mu         sync.RWMutex
	m          unsafe.Pointer
	closed     bool
	closing    atomic.Bool
	closeMu    sync.Mutex
	closeDone  chan struct{}
	cleanup    runtime.Cleanup
	hasCleanup bool
	slots      chan int
	SeqLen     int
	// Device is where CoreML's plan runs most of the program, by its
	// estimated cost: "Neural Engine", "GPU" or "CPU"; "" where the plan
	// can't be read (before macOS 14.4), and DeviceErr says why.
	Device    string
	DeviceErr error
}

// Plan is the share of the compiled program at path that CoreML's compute
// plan places on each of Devices, by the operations' estimated cost (by
// their count where it estimates none).
func Plan(path string) ([3]float64, error) {
	return planWithUnits(path, false)
}

func planWithUnits(path string, preferNE bool) ([3]float64, error) {
	cp := C.CString(path)
	defer C.free(unsafe.Pointer(cp))
	var cost [3]C.double
	var ops [3]C.long
	units := C.int(0)
	if preferNE {
		units = 1
	}
	if ce := C.gmlPlan(cp, units, &cost[0], &ops[0]); ce != nil {
		defer C.free(unsafe.Pointer(ce))
		return [3]float64{}, errors.New(C.GoString(ce))
	}
	return shares(cost, ops), nil
}

func shares(cost [3]C.double, ops [3]C.long) [3]float64 {
	var out [3]float64
	var sum, n float64
	for i := range cost {
		sum += float64(cost[i])
		n += float64(ops[i])
	}
	for i := range out {
		switch {
		case sum > 0:
			out[i] = float64(cost[i]) / sum
		case n > 0:
			out[i] = float64(ops[i]) / n
		}
	}
	return out
}

const (
	computePlanCacheFile    = ".ccdx-compute-plan.json"
	computePlanCacheVersion = 1
)

type computePlanHost struct {
	osBuild string
	hwModel string
}

var darwinPlanHost = sync.OnceValue(func() computePlanHost {
	osBuild, _ := syscall.Sysctl("kern.osversion")
	hwModel, _ := syscall.Sysctl("hw.model")
	return computePlanHost{osBuild: osBuild, hwModel: hwModel}
})

type cachedComputePlan struct {
	Version    int    `json:"v"`
	OSBuild    string `json:"os_build"`
	HWModel    string `json:"hw_model"`
	PreferNE   bool   `json:"prefer_ne"`
	MILSize    int64  `json:"mil_size"`
	MILModUnix int64  `json:"mil_mod_ns"`
	Device     string `json:"device"`
}

func isValidPlanDevice(device string) bool {
	return device == "Neural Engine" || device == "GPU" || device == "CPU"
}

func modelMILStamp(path string) (size int64, modUnix int64, ok bool) {
	fi, err := os.Stat(filepath.Join(path, "model.mil"))
	if err != nil || fi.IsDir() || fi.Size() <= 0 {
		return 0, 0, false
	}
	return fi.Size(), fi.ModTime().UnixNano(), true
}

func loadCachedPlanDevice(path string, preferNE bool) (string, bool) {
	milSize, milMod, ok := modelMILStamp(path)
	if !ok {
		return "", false
	}
	raw, err := os.ReadFile(filepath.Join(path, computePlanCacheFile))
	if err != nil {
		return "", false
	}
	var cached cachedComputePlan
	if err := json.Unmarshal(raw, &cached); err != nil {
		return "", false
	}
	host := darwinPlanHost()
	if cached.Version != computePlanCacheVersion ||
		cached.OSBuild == "" || cached.OSBuild != host.osBuild ||
		cached.HWModel == "" || cached.HWModel != host.hwModel ||
		cached.PreferNE != preferNE ||
		cached.MILSize != milSize ||
		cached.MILModUnix != milMod ||
		!isValidPlanDevice(cached.Device) {
		return "", false
	}
	return cached.Device, true
}

func storeCachedPlanDevice(path string, preferNE bool, device string) {
	if !isValidPlanDevice(device) {
		return
	}
	milSize, milMod, ok := modelMILStamp(path)
	if !ok {
		return
	}
	host := darwinPlanHost()
	if host.osBuild == "" || host.hwModel == "" {
		return
	}
	raw, err := json.Marshal(cachedComputePlan{
		Version:    computePlanCacheVersion,
		OSBuild:    host.osBuild,
		HWModel:    host.hwModel,
		PreferNE:   preferNE,
		MILSize:    milSize,
		MILModUnix: milMod,
		Device:     device,
	})
	if err != nil {
		return
	}
	tmp, err := os.CreateTemp(path, ".ccdx-compute-plan-*.tmp")
	if err != nil {
		return
	}
	tmpPath := tmp.Name()
	if _, err := tmp.Write(raw); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpPath)
		return
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpPath)
		return
	}
	if err := os.Rename(tmpPath, filepath.Join(path, computePlanCacheFile)); err != nil {
		_ = os.Remove(tmpPath)
	}
}

// Open opens the compiled program at path using all available compute units.
func Open(path string) (*Model, error) {
	return OpenWithOptions(path, 512, false, true)
}

// OpenWithOptions opens a compiled program expecting sequence length seqLen.
// When preferNE is true, CoreML restricts placement to CPU and Neural Engine
// so compact bucket models stay on the Neural Engine instead of spilling to GPU.
// When checkPlan is false, the caller has already verified device placement.
func OpenWithOptions(path string, seqLen int, preferNE, checkPlan bool) (*Model, error) {
	cp := C.CString(path)
	defer C.free(unsafe.Pointer(cp))
	var ce *C.char
	units := C.int(0)
	if preferNE {
		units = 1
	}
	p := C.gmlOpen(cp, units, &ce)
	if p == nil {
		defer C.free(unsafe.Pointer(ce))
		return nil, errors.New(C.GoString(ce))
	}
	slots := make(chan int, maxSlots)
	for i := range maxSlots {
		slots <- i
	}
	m := &Model{m: p, slots: slots, SeqLen: seqLen}
	if checkPlan {
		if cached, ok := loadCachedPlanDevice(path, preferNE); ok {
			m.Device = cached
		} else if sh, err := planWithUnits(path, preferNE); err != nil {
			m.DeviceErr = err
		} else if m.Device = Most(sh); m.Device == "" {
			m.DeviceErr = errors.New("the compute plan places no operation")
		} else {
			storeCachedPlanDevice(path, preferNE, m.Device)
		}
	} else if preferNE {
		m.Device = "Neural Engine"
	}
	m.cleanup = runtime.AddCleanup(m, func(p unsafe.Pointer) { C.gmlClose(p) }, p)
	m.hasCleanup = true
	return m, nil
}

func (m *Model) closeSync() {
	m.mu.Lock()
	if m.closed {
		m.mu.Unlock()
		return
	}
	m.closed = true
	p := m.m
	m.m = nil
	cleanup := m.cleanup
	hasCleanup := m.hasCleanup
	m.cleanup = runtime.Cleanup{}
	m.hasCleanup = false
	m.mu.Unlock()
	if hasCleanup {
		cleanup.Stop()
	}
	runtime.KeepAlive(m)
	if p != nil {
		C.gmlClose(p)
	}
}

func (m *Model) startClose() <-chan struct{} {
	m.closing.Store(true)
	m.closeMu.Lock()
	if m.closeDone == nil {
		done := make(chan struct{})
		m.closeDone = done
		go func() {
			m.closeSync()
			close(done)
		}()
	}
	done := m.closeDone
	m.closeMu.Unlock()
	return done
}

// Close deterministically releases CoreML model and slot buffers after waiting
// for any in-flight predictions on this model to finish. It is safe to call
// multiple times and on zero-value or nil receivers.
func (m *Model) Close() {
	if m == nil {
		return
	}
	<-m.startClose()
}

// CloseContext behaves like Close but stops waiting once ctx expires.
// Underlying CoreML handles remain safe while any in-flight prediction holds
// the read lock and are released once that prediction returns.
func (m *Model) CloseContext(ctx context.Context) error {
	if m == nil {
		return nil
	}
	if ctx == nil {
		ctx = context.Background()
	}
	done := m.startClose()
	select {
	case <-done:
		return nil
	default:
	}
	select {
	case <-done:
		return nil
	case <-ctx.Done():
		return ctx.Err()
	}
}

// Run is the logits [valid, k] for x [valid, h] (zero-padded to s) and mask [s].
func (m *Model) Run(x, mask []float32, valid, s, h, k int) ([]float32, error) {
	if m == nil || m.closing.Load() {
		return nil, errors.New("model closed")
	}
	if valid < 1 || valid > s || len(x) != valid*h || len(mask) != s {
		return nil, errors.New("inputs of another size")
	}
	out := make([]float32, valid*k)
	m.mu.RLock()
	if m.closed || m.m == nil {
		m.mu.RUnlock()
		return nil, errors.New("model closed")
	}
	slot := <-m.slots
	ce := C.gmlRunSlot(m.m, C.int(slot), (*C.float)(&x[0]), (*C.float)(&mask[0]), C.long(valid), C.long(s), C.long(h), (*C.float)(&out[0]), C.long(k))
	m.slots <- slot
	m.mu.RUnlock()
	runtime.KeepAlive(m)
	if ce != nil {
		defer C.free(unsafe.Pointer(ce))
		return nil, errors.New(C.GoString(ce))
	}
	return out, nil
}
