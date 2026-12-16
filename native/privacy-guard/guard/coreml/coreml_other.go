//go:build !darwin || !cgo

package coreml

import (
	"context"
	"errors"
)

// Available says CoreML is here: only on a Mac (coreml_darwin.go).
const Available = false

var errNone = errors.New("no CoreML here")

func Compile(pkg, out string) error { return errNone }

type Model struct {
	SeqLen    int
	Device    string
	DeviceErr error
}

func Plan(path string) ([3]float64, error) { return [3]float64{}, errNone }

func Open(path string) (*Model, error) { return nil, errNone }

func OpenWithOptions(path string, seqLen int, preferNE, checkPlan bool) (*Model, error) {
	return nil, errNone
}

func (*Model) Close() {}

func (*Model) CloseContext(context.Context) error { return nil }

func (*Model) Run(x, mask []float32, valid, s, h, k int) ([]float32, error) { return nil, errNone }
