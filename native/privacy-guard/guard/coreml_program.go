package guard

import (
	"bytes"
	"encoding/binary"
	"errors"
	"fmt"
)

// Minimal Protocol Buffers wire encoder/decoder for rewriting CoreML MIL
// program shapes and attention head layout from the embedded coreml.mlmodel
// without external dependencies or additional embedded model blobs.

type pbField struct {
	num  uint32
	wire uint8
	val  uint64 // wire 0
	raw  []byte // wire 1, 2, 5
}

func pbDecode(b []byte) ([]pbField, error) {
	var out []pbField
	for len(b) > 0 {
		tag, n := binary.Uvarint(b)
		if n <= 0 {
			return nil, errors.New("coreml protobuf: invalid tag")
		}
		b = b[n:]
		num, wire := uint32(tag>>3), uint8(tag&7)
		switch wire {
		case 0:
			v, m := binary.Uvarint(b)
			if m <= 0 {
				return nil, errors.New("coreml protobuf: invalid varint")
			}
			b = b[m:]
			out = append(out, pbField{num: num, wire: wire, val: v})
		case 1:
			if len(b) < 8 {
				return nil, errors.New("coreml protobuf: truncated fixed64")
			}
			out = append(out, pbField{num: num, wire: wire, raw: b[:8]})
			b = b[8:]
		case 2:
			ln, m := binary.Uvarint(b)
			if m <= 0 || ln > uint64(len(b[m:])) {
				return nil, errors.New("coreml protobuf: truncated bytes")
			}
			b = b[m:]
			out = append(out, pbField{num: num, wire: wire, raw: b[:ln]})
			b = b[ln:]
		case 5:
			if len(b) < 4 {
				return nil, errors.New("coreml protobuf: truncated fixed32")
			}
			out = append(out, pbField{num: num, wire: wire, raw: b[:4]})
			b = b[4:]
		default:
			return nil, fmt.Errorf("coreml protobuf: unsupported wire type %d", wire)
		}
	}
	return out, nil
}

func pbEncode(fields []pbField) []byte {
	var out []byte
	for _, f := range fields {
		out = binary.AppendUvarint(out, uint64(f.num)<<3|uint64(f.wire))
		switch f.wire {
		case 0:
			out = binary.AppendUvarint(out, f.val)
		case 1, 5:
			out = append(out, f.raw...)
		case 2:
			out = binary.AppendUvarint(out, uint64(len(f.raw)))
			out = append(out, f.raw...)
		}
	}
	return out
}

func pbPackedUvarints(b []byte) ([]uint64, error) {
	var out []uint64
	for len(b) > 0 {
		v, n := binary.Uvarint(b)
		if n <= 0 {
			return nil, errors.New("coreml protobuf: invalid packed varint")
		}
		b = b[n:]
		out = append(out, v)
	}
	return out, nil
}

func pbEncodePackedUvarints(vals []uint64) []byte {
	var out []byte
	for _, v := range vals {
		out = binary.AppendUvarint(out, v)
	}
	return out
}

func pbBytes(num uint32, b []byte) pbField  { return pbField{num: num, wire: 2, raw: b} }
func pbVarint(num uint32, v uint64) pbField { return pbField{num: num, wire: 0, val: v} }

// coremlProgramForBucket derives a CoreML model specification for seqLen from
// the embedded 512-token program. When flatHeads is true, each layer's 12
// attention heads are split directly from the QKV projection into 12 separate
// 3D [1, seqLen, 32] heads, eliminating all 48 reshapes and 48 transposes and
// keeping each [1, seqLen, seqLen] attention matrix within Neural Engine SRAM.
func coremlProgramForBucket(raw []byte, seqLen int, flatHeads bool) ([]byte, error) {
	if seqLen < 1 || seqLen > maxPos {
		return nil, fmt.Errorf("invalid CoreML bucket length %d", seqLen)
	}
	data := raw
	if seqLen != maxPos {
		var err error
		data, err = rewriteCoreMLSeqLen(data, uint64(seqLen))
		if err != nil {
			return nil, err
		}
	}
	if flatHeads {
		var err error
		data, err = rewriteCoreMLFlatHeads(data, uint64(seqLen))
		if err != nil {
			return nil, err
		}
	}
	return data, nil
}

func rewriteSeqDims(dims []uint64, seqLen uint64) ([]uint64, bool) {
	changed := false
	for _, d := range dims {
		if d == maxPos {
			changed = true
			break
		}
	}
	if !changed {
		return dims, false
	}
	out := make([]uint64, len(dims))
	for i, d := range dims {
		if d == maxPos {
			out[i] = seqLen
		} else {
			out[i] = d
		}
	}
	return out, true
}

func rewriteCoreMLSeqLen(data []byte, seqLen uint64) ([]byte, error) {
	top, err := pbDecode(data)
	if err != nil {
		return nil, err
	}
	for i := range top {
		if top[i].wire != 2 {
			continue
		}
		switch top[i].num {
		case 2: // ModelDescription
			top[i].raw, err = rwModelDesc(top[i].raw, seqLen)
		case 502: // MILSpec.Program
			top[i].raw, err = rwProgramSeq(top[i].raw, seqLen)
		}
		if err != nil {
			return nil, err
		}
	}
	return pbEncode(top), nil
}

func rwModelDesc(b []byte, seqLen uint64) ([]byte, error) {
	fs, err := pbDecode(b)
	if err != nil {
		return nil, err
	}
	for i := range fs {
		if (fs[i].num == 1 || fs[i].num == 10) && fs[i].wire == 2 {
			fs[i].raw, err = rwFeatureDesc(fs[i].raw, seqLen)
			if err != nil {
				return nil, err
			}
		}
	}
	return pbEncode(fs), nil
}

func rwFeatureDesc(b []byte, seqLen uint64) ([]byte, error) {
	fs, err := pbDecode(b)
	if err != nil {
		return nil, err
	}
	for i := range fs {
		if fs[i].num == 3 && fs[i].wire == 2 {
			ft, err := pbDecode(fs[i].raw)
			if err != nil {
				return nil, err
			}
			for j := range ft {
				if ft[j].num == 5 && ft[j].wire == 2 {
					ma, err := pbDecode(ft[j].raw)
					if err != nil {
						return nil, err
					}
					for k := range ma {
						if ma[k].num == 1 && ma[k].wire == 2 {
							dims, err := pbPackedUvarints(ma[k].raw)
							if err != nil {
								return nil, err
							}
							if next, ok := rewriteSeqDims(dims, seqLen); ok {
								ma[k].raw = pbEncodePackedUvarints(next)
							}
						}
					}
					ft[j].raw = pbEncode(ma)
				}
			}
			fs[i].raw = pbEncode(ft)
		}
	}
	return pbEncode(fs), nil
}

func rwProgramSeq(b []byte, seqLen uint64) ([]byte, error) {
	fs, err := pbDecode(b)
	if err != nil {
		return nil, err
	}
	for i := range fs {
		if fs[i].num == 2 && fs[i].wire == 2 {
			entry, err := pbDecode(fs[i].raw)
			if err != nil {
				return nil, err
			}
			for j := range entry {
				if entry[j].num == 2 && entry[j].wire == 2 {
					entry[j].raw, err = rwFunctionSeq(entry[j].raw, seqLen)
					if err != nil {
						return nil, err
					}
				}
			}
			fs[i].raw = pbEncode(entry)
		}
	}
	return pbEncode(fs), nil
}

func rwFunctionSeq(b []byte, seqLen uint64) ([]byte, error) {
	fs, err := pbDecode(b)
	if err != nil {
		return nil, err
	}
	for i := range fs {
		if fs[i].wire != 2 {
			continue
		}
		switch fs[i].num {
		case 1:
			fs[i].raw, err = rwNamedValueTypeSeq(fs[i].raw, seqLen)
		case 3:
			entry, err2 := pbDecode(fs[i].raw)
			if err2 != nil {
				return nil, err2
			}
			for j := range entry {
				if entry[j].num == 2 && entry[j].wire == 2 {
					entry[j].raw, err2 = rwBlockSeq(entry[j].raw, seqLen)
					if err2 != nil {
						return nil, err2
					}
				}
			}
			fs[i].raw = pbEncode(entry)
		}
		if err != nil {
			return nil, err
		}
	}
	return pbEncode(fs), nil
}

func rwBlockSeq(b []byte, seqLen uint64) ([]byte, error) {
	fs, err := pbDecode(b)
	if err != nil {
		return nil, err
	}
	for i := range fs {
		if fs[i].wire != 2 {
			continue
		}
		switch fs[i].num {
		case 1:
			fs[i].raw, err = rwNamedValueTypeSeq(fs[i].raw, seqLen)
		case 3:
			fs[i].raw, err = rwOpSeq(fs[i].raw, seqLen)
		}
		if err != nil {
			return nil, err
		}
	}
	return pbEncode(fs), nil
}

func rwOpSeq(b []byte, seqLen uint64) ([]byte, error) {
	fs, err := pbDecode(b)
	if err != nil {
		return nil, err
	}
	for i := range fs {
		if fs[i].wire != 2 {
			continue
		}
		switch fs[i].num {
		case 3:
			fs[i].raw, err = rwNamedValueTypeSeq(fs[i].raw, seqLen)
		case 5:
			attr, err2 := pbDecode(fs[i].raw)
			if err2 != nil {
				return nil, err2
			}
			isVal := false
			for _, a := range attr {
				if a.num == 1 && bytes.Equal(a.raw, []byte("val")) {
					isVal = true
					break
				}
			}
			if isVal {
				for j := range attr {
					if attr[j].num == 2 && attr[j].wire == 2 {
						attr[j].raw, err2 = rwValueSeq(attr[j].raw, seqLen)
						if err2 != nil {
							return nil, err2
						}
					}
				}
				fs[i].raw = pbEncode(attr)
			}
		}
		if err != nil {
			return nil, err
		}
	}
	return pbEncode(fs), nil
}

func rwValueSeq(b []byte, seqLen uint64) ([]byte, error) {
	fs, err := pbDecode(b)
	if err != nil {
		return nil, err
	}
	for i := range fs {
		if fs[i].wire != 2 {
			continue
		}
		switch fs[i].num {
		case 2:
			fs[i].raw, err = rwValueTypeSeq(fs[i].raw, seqLen)
		case 3:
			im, err2 := pbDecode(fs[i].raw)
			if err2 != nil {
				return nil, err2
			}
			for j := range im {
				if im[j].num == 1 && im[j].wire == 2 {
					im[j].raw, err2 = rwTensorValueSeq(im[j].raw, seqLen)
					if err2 != nil {
						return nil, err2
					}
				}
			}
			fs[i].raw = pbEncode(im)
		}
		if err != nil {
			return nil, err
		}
	}
	return pbEncode(fs), nil
}

func rwTensorValueSeq(b []byte, seqLen uint64) ([]byte, error) {
	fs, err := pbDecode(b)
	if err != nil {
		return nil, err
	}
	for i := range fs {
		if fs[i].num == 2 && fs[i].wire == 2 { // RepeatedInts
			rf, err := pbDecode(fs[i].raw)
			if err != nil {
				return nil, err
			}
			if len(rf) == 1 && rf[0].num == 1 && rf[0].wire == 2 {
				vals, err := pbPackedUvarints(rf[0].raw)
				if err != nil {
					return nil, err
				}
				if next, ok := rewriteSeqDims(vals, seqLen); ok {
					rf[0].raw = pbEncodePackedUvarints(next)
					fs[i].raw = pbEncode(rf)
				}
			} else {
				var vals []uint64
				for _, f := range rf {
					if f.num == 1 && f.wire == 0 {
						vals = append(vals, f.val)
					}
				}
				if next, ok := rewriteSeqDims(vals, seqLen); ok {
					var rebuilt []pbField
					for _, v := range next {
						rebuilt = append(rebuilt, pbVarint(1, v))
					}
					fs[i].raw = pbEncode(rebuilt)
				}
			}
		}
	}
	return pbEncode(fs), nil
}

func rwNamedValueTypeSeq(b []byte, seqLen uint64) ([]byte, error) {
	fs, err := pbDecode(b)
	if err != nil {
		return nil, err
	}
	for i := range fs {
		if fs[i].num == 2 && fs[i].wire == 2 {
			fs[i].raw, err = rwValueTypeSeq(fs[i].raw, seqLen)
			if err != nil {
				return nil, err
			}
		}
	}
	return pbEncode(fs), nil
}

func rwValueTypeSeq(b []byte, seqLen uint64) ([]byte, error) {
	fs, err := pbDecode(b)
	if err != nil {
		return nil, err
	}
	for i := range fs {
		if fs[i].num == 1 && fs[i].wire == 2 {
			fs[i].raw, err = rwTensorTypeSeq(fs[i].raw, seqLen)
			if err != nil {
				return nil, err
			}
		}
	}
	return pbEncode(fs), nil
}

func rwTensorTypeSeq(b []byte, seqLen uint64) ([]byte, error) {
	fs, err := pbDecode(b)
	if err != nil {
		return nil, err
	}
	var dims []uint64
	for _, f := range fs {
		if f.num != 3 || f.wire != 2 {
			continue
		}
		df, err := pbDecode(f.raw)
		if err != nil {
			return nil, err
		}
		var sz uint64
		if len(df) > 0 && df[0].num == 1 && df[0].wire == 2 {
			cf, err := pbDecode(df[0].raw)
			if err != nil {
				return nil, err
			}
			if len(cf) > 0 && cf[0].num == 1 {
				sz = cf[0].val
			}
		}
		dims = append(dims, sz)
	}
	next, ok := rewriteSeqDims(dims, seqLen)
	if !ok {
		return b, nil
	}
	di := 0
	for i := range fs {
		if fs[i].num == 3 && fs[i].wire == 2 {
			fs[i].raw = pbEncode([]pbField{pbBytes(1, pbEncode([]pbField{pbVarint(1, next[di])}))})
			di++
		}
	}
	return pbEncode(fs), nil
}

// MIL constructors used by rewriteCoreMLFlatHeads.
const (
	milTypeBool   uint64 = 1
	milTypeString uint64 = 2
	milTypeFP16   uint64 = 10
	milTypeInt32  uint64 = 23
)

func milTensorType(dtype uint64, dims ...uint64) []byte {
	fs := make([]pbField, 0, 2+len(dims))
	fs = append(fs, pbVarint(1, dtype), pbVarint(2, uint64(len(dims))))
	for _, d := range dims {
		fs = append(fs, pbBytes(3, pbEncode([]pbField{pbBytes(1, pbEncode([]pbField{pbVarint(1, d)}))})))
	}
	return pbEncode(fs)
}

func milValueType(dtype uint64, dims ...uint64) []byte {
	return pbEncode([]pbField{pbBytes(1, milTensorType(dtype, dims...))})
}

func milNamedValueType(name string, dtype uint64, dims ...uint64) []byte {
	return pbEncode([]pbField{pbBytes(1, []byte(name)), pbBytes(2, milValueType(dtype, dims...))})
}

func milArgNames(names ...string) []byte {
	fs := make([]pbField, 0, len(names))
	for _, n := range names {
		fs = append(fs, pbBytes(1, pbEncode([]pbField{pbBytes(1, []byte(n))})))
	}
	return pbEncode(fs)
}

func milAttrStr(key, s string) []byte {
	tv := pbEncode([]pbField{pbBytes(4, pbEncode([]pbField{pbBytes(1, []byte(s))}))})
	val := pbEncode([]pbField{pbBytes(2, milValueType(milTypeString)), pbBytes(3, pbEncode([]pbField{pbBytes(1, tv)}))})
	return pbEncode([]pbField{pbBytes(1, []byte(key)), pbBytes(2, val)})
}

func milConstInt32(name string, vals []int32, scalar bool) []byte {
	enc := make([]uint64, len(vals))
	for i, v := range vals {
		enc[i] = uint64(int64(v))
	}
	var dims []uint64
	if !scalar {
		dims = []uint64{uint64(len(vals))}
	}
	tv := pbEncode([]pbField{pbBytes(2, pbEncode([]pbField{pbBytes(1, pbEncodePackedUvarints(enc))}))})
	val := pbEncode([]pbField{pbBytes(2, milValueType(milTypeInt32, dims...)), pbBytes(3, pbEncode([]pbField{pbBytes(1, tv)}))})
	return pbEncode([]pbField{
		pbBytes(1, []byte("const")),
		pbBytes(3, milNamedValueType(name, milTypeInt32, dims...)),
		pbBytes(5, milAttrStr("name", name)),
		pbBytes(5, pbEncode([]pbField{pbBytes(1, []byte("val")), pbBytes(2, val)})),
	})
}

func milConstBool(name string, v bool) []byte {
	b := uint64(0)
	if v {
		b = 1
	}
	tv := pbEncode([]pbField{pbBytes(3, pbEncode([]pbField{pbBytes(1, pbEncodePackedUvarints([]uint64{b}))}))})
	val := pbEncode([]pbField{pbBytes(2, milValueType(milTypeBool)), pbBytes(3, pbEncode([]pbField{pbBytes(1, tv)}))})
	return pbEncode([]pbField{
		pbBytes(1, []byte("const")),
		pbBytes(3, milNamedValueType(name, milTypeBool)),
		pbBytes(5, milAttrStr("name", name)),
		pbBytes(5, pbEncode([]pbField{pbBytes(1, []byte("val")), pbBytes(2, val)})),
	})
}

func milCopyConstScalarFP16(origOp []byte, newName string) ([]byte, error) {
	fs, err := pbDecode(origOp)
	if err != nil {
		return nil, err
	}
	for _, f := range fs {
		if f.num != 5 || f.wire != 2 {
			continue
		}
		af, err := pbDecode(f.raw)
		if err != nil {
			return nil, err
		}
		for _, a := range af {
			if a.num == 1 && bytes.Equal(a.raw, []byte("val")) {
				return pbEncode([]pbField{
					pbBytes(1, []byte("const")),
					pbBytes(3, milNamedValueType(newName, milTypeFP16)),
					pbBytes(5, milAttrStr("name", newName)),
					pbBytes(5, f.raw),
				}), nil
			}
		}
	}
	return nil, fmt.Errorf("coreml protobuf: missing val attribute for %s", newName)
}

type milIn struct {
	key   string
	names []string
}

type milOut struct {
	name  string
	dtype uint64
	dims  []uint64
}

func milMakeOp(opType string, ins []milIn, outs []milOut, name string) []byte {
	fs := make([]pbField, 0, 2+len(ins)+len(outs))
	fs = append(fs, pbBytes(1, []byte(opType)))
	for _, in := range ins {
		fs = append(fs, pbBytes(2, pbEncode([]pbField{pbBytes(1, []byte(in.key)), pbBytes(2, milArgNames(in.names...))})))
	}
	for _, out := range outs {
		fs = append(fs, pbBytes(3, milNamedValueType(out.name, out.dtype, out.dims...)))
	}
	fs = append(fs, pbBytes(5, milAttrStr("name", name)))
	return pbEncode(fs)
}

func parseMILOpMeta(opBytes []byte) (outs []string, inX string, err error) {
	fs, err := pbDecode(opBytes)
	if err != nil {
		return nil, "", err
	}
	for _, f := range fs {
		if f.wire != 2 {
			continue
		}
		switch f.num {
		case 3:
			nf, err := pbDecode(f.raw)
			if err != nil {
				return nil, "", err
			}
			for _, n := range nf {
				if n.num == 1 {
					outs = append(outs, string(n.raw))
				}
			}
		case 2:
			af, err := pbDecode(f.raw)
			if err != nil {
				return nil, "", err
			}
			var key string
			var argRaw []byte
			for _, a := range af {
				if a.num == 1 {
					key = string(a.raw)
				} else if a.num == 2 {
					argRaw = a.raw
				}
			}
			if key == "x" && len(argRaw) > 0 {
				bf, err := pbDecode(argRaw)
				if err != nil {
					return nil, "", err
				}
				for _, b := range bf {
					if b.num == 1 && b.wire == 2 {
						kf, err := pbDecode(b.raw)
						if err != nil {
							return nil, "", err
						}
						for _, k := range kf {
							if k.num == 1 {
								inX = string(k.raw)
							}
						}
					}
				}
			}
		}
	}
	return outs, inX, nil
}

func rewriteCoreMLFlatHeads(data []byte, seqLen uint64) ([]byte, error) {
	top, err := pbDecode(data)
	if err != nil {
		return nil, err
	}
	for i := range top {
		if top[i].num != 502 || top[i].wire != 2 {
			continue
		}
		prog, err := pbDecode(top[i].raw)
		if err != nil {
			return nil, err
		}
		for pi := range prog {
			if prog[pi].num != 2 || prog[pi].wire != 2 {
				continue
			}
			fentry, err := pbDecode(prog[pi].raw)
			if err != nil {
				return nil, err
			}
			for fi := range fentry {
				if fentry[fi].num != 2 || fentry[fi].wire != 2 {
					continue
				}
				fn, err := pbDecode(fentry[fi].raw)
				if err != nil {
					return nil, err
				}
				for fni := range fn {
					if fn[fni].num != 3 || fn[fni].wire != 2 {
						continue
					}
					bentry, err := pbDecode(fn[fni].raw)
					if err != nil {
						return nil, err
					}
					for bi := range bentry {
						if bentry[bi].num != 2 || bentry[bi].wire != 2 {
							continue
						}
						bentry[bi].raw, err = rwBlockFlatHeads(bentry[bi].raw, seqLen)
						if err != nil {
							return nil, err
						}
					}
					fn[fni].raw = pbEncode(bentry)
				}
				fentry[fi].raw = pbEncode(fn)
			}
			prog[pi].raw = pbEncode(fentry)
		}
		top[i].raw = pbEncode(prog)
	}
	return pbEncode(top), nil
}

func rwBlockFlatHeads(blkBytes []byte, seqLen uint64) ([]byte, error) {
	blkFields, err := pbDecode(blkBytes)
	if err != nil {
		return nil, err
	}
	var ops [][]byte
	for _, f := range blkFields {
		if f.num == 3 && f.wire == 2 {
			ops = append(ops, f.raw)
		}
	}
	type opInfo struct {
		outs []string
		inX  string
	}
	infos := make([]opInfo, len(ops))
	for i, op := range ops {
		outs, inX, err := parseMILOpMeta(op)
		if err != nil {
			return nil, err
		}
		infos[i] = opInfo{outs: outs, inX: inX}
	}
	skip := make(map[int]bool)
	insertBefore := make(map[int][][]byte)
	mask3Added := false

	for L := range layers {
		qkvName := fmt.Sprintf("l%d_qkv_cast_fp16", L)
		aoName := fmt.Sprintf("l%d_ao_cast_fp16", L)
		scaleName := fmt.Sprintf("mul_%d_y_0_to_fp16", L)
		aoWeight := fmt.Sprintf("l%d_ao_weight_0_to_fp16", L)
		aoBias := fmt.Sprintf("l%d_ao_bias_0_to_fp16", L)

		qkvIdx, aoIdx, scaleIdx := -1, -1, -1
		for i, info := range infos {
			if len(info.outs) != 1 {
				continue
			}
			switch info.outs[0] {
			case qkvName:
				qkvIdx = i
			case aoName:
				aoIdx = i
			case scaleName:
				scaleIdx = i
			}
		}
		if qkvIdx < 0 || aoIdx <= qkvIdx || scaleIdx <= qkvIdx || scaleIdx >= aoIdx {
			return nil, fmt.Errorf("coreml protobuf: unexpected attention structure at layer %d", L)
		}
		aoIn := infos[aoIdx].inX
		if aoIn == "" {
			return nil, fmt.Errorf("coreml protobuf: missing attention output input at layer %d", L)
		}
		for k := qkvIdx + 1; k < aoIdx; k++ {
			if len(infos[k].outs) == 1 {
				o := infos[k].outs[0]
				if o == "mask_to_fp16_dtype_0" || o == "mask_to_fp16" || o == aoWeight || o == aoBias {
					continue
				}
			}
			skip[k] = true
		}

		p := fmt.Sprintf("fg_%d", L)
		var rep [][]byte
		if !mask3Added {
			mask3Added = true
			rep = append(rep,
				milConstInt32("fg_m3_sh", []int32{1, 1, int32(seqLen)}, false),
				milMakeOp("reshape",
					[]milIn{{key: "x", names: []string{"mask_to_fp16"}}, {key: "shape", names: []string{"fg_m3_sh"}}},
					[]milOut{{name: "fg_mask3", dtype: milTypeFP16, dims: []uint64{1, 1, seqLen}}},
					"fg_m3_op"),
			)
		}
		scOp, err := milCopyConstScalarFP16(ops[scaleIdx], p+"_sc")
		if err != nil {
			return nil, err
		}
		rep = append(rep,
			milConstInt32(p+"_ax", []int32{-1}, true),
			milConstInt32(p+"_ns", []int32{3 * heads}, true),
			milConstBool(p+"_tx", false),
			milConstBool(p+"_ty", true),
			milConstBool(p+"_il", false),
			scOp,
		)
		headDim := uint64(hidden / heads)
		splitOuts := make([]milOut, 3*heads)
		for g := range 3 * heads {
			splitOuts[g] = milOut{name: fmt.Sprintf("%s_s_%d", p, g), dtype: milTypeFP16, dims: []uint64{1, seqLen, headDim}}
		}
		rep = append(rep, milMakeOp("split",
			[]milIn{{key: "x", names: []string{qkvName}}, {key: "axis", names: []string{p + "_ax"}}, {key: "num_splits", names: []string{p + "_ns"}}},
			splitOuts, p+"_sp"))

		catIns := make([]string, heads)
		for h := range heads {
			qn := fmt.Sprintf("%s_s_%d", p, h)
			kn := fmt.Sprintf("%s_s_%d", p, heads+h)
			vn := fmt.Sprintf("%s_s_%d", p, 2*heads+h)
			qsn := fmt.Sprintf("%s_qs_%d", p, h)
			atn := fmt.Sprintf("%s_at_%d", p, h)
			adn := fmt.Sprintf("%s_ad_%d", p, h)
			smn := fmt.Sprintf("%s_sm_%d", p, h)
			on := fmt.Sprintf("%s_o_%d", p, h)
			catIns[h] = on
			rep = append(rep,
				milMakeOp("mul", []milIn{{key: "x", names: []string{qn}}, {key: "y", names: []string{p + "_sc"}}},
					[]milOut{{name: qsn, dtype: milTypeFP16, dims: []uint64{1, seqLen, headDim}}}, fmt.Sprintf("%s_mq_%d", p, h)),
				milMakeOp("matmul", []milIn{{key: "x", names: []string{qsn}}, {key: "y", names: []string{kn}}, {key: "transpose_x", names: []string{p + "_tx"}}, {key: "transpose_y", names: []string{p + "_ty"}}},
					[]milOut{{name: atn, dtype: milTypeFP16, dims: []uint64{1, seqLen, seqLen}}}, fmt.Sprintf("%s_m0_%d", p, h)),
				milMakeOp("add", []milIn{{key: "x", names: []string{atn}}, {key: "y", names: []string{"fg_mask3"}}},
					[]milOut{{name: adn, dtype: milTypeFP16, dims: []uint64{1, seqLen, seqLen}}}, fmt.Sprintf("%s_adop_%d", p, h)),
				milMakeOp("softmax", []milIn{{key: "x", names: []string{adn}}, {key: "axis", names: []string{p + "_ax"}}},
					[]milOut{{name: smn, dtype: milTypeFP16, dims: []uint64{1, seqLen, seqLen}}}, fmt.Sprintf("%s_smop_%d", p, h)),
				milMakeOp("matmul", []milIn{{key: "x", names: []string{smn}}, {key: "y", names: []string{vn}}, {key: "transpose_x", names: []string{p + "_tx"}}, {key: "transpose_y", names: []string{p + "_tx"}}},
					[]milOut{{name: on, dtype: milTypeFP16, dims: []uint64{1, seqLen, headDim}}}, fmt.Sprintf("%s_m1_%d", p, h)),
			)
		}
		rep = append(rep, milMakeOp("concat",
			[]milIn{{key: "values", names: catIns}, {key: "axis", names: []string{p + "_ax"}}, {key: "interleave", names: []string{p + "_il"}}},
			[]milOut{{name: aoIn, dtype: milTypeFP16, dims: []uint64{1, seqLen, hidden}}}, p+"_cat"))
		insertBefore[aoIdx] = rep
	}

	rebuilt := make([]pbField, 0, len(blkFields)+12*80)
	opIdx := 0
	for _, f := range blkFields {
		if f.num != 3 || f.wire != 2 {
			rebuilt = append(rebuilt, f)
			continue
		}
		if rep, ok := insertBefore[opIdx]; ok {
			for _, rop := range rep {
				rebuilt = append(rebuilt, pbBytes(3, rop))
			}
			rebuilt = append(rebuilt, f)
		} else if !skip[opIdx] {
			rebuilt = append(rebuilt, f)
		}
		opIdx++
	}
	return pbEncode(rebuilt), nil
}
