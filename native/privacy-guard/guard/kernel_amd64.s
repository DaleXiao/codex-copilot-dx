#include "textflag.h"

// VEX-256 VPDPBUSD ymm_dst, ymm_u8, ymm_s8 (AVX-VNNI, safe without AVX-512).
// Go's VPDPBUSD mnemonic emits EVEX even for YMM registers, which would SIGILL
// on AVX-VNNI CPUs without AVX-512 (e.g. Intel 12th-14th gen).
#define VEX_VPDPBUSD(dst, u8, s8) \
	BYTE $0xc4; \
	BYTE $((((dst)>>3)^1)<<7 | 0x40 | (((s8)>>3)^1)<<5 | 0x02); \
	BYTE $((((u8)^0xf)<<3) | 0x05); \
	BYTE $0x50; \
	BYTE $(0xc0 | (((dst)&7)<<3) | ((s8)&7))

// Horizontally sum 4 YMM int32 accumulators (y0..y3) into X(y0) = [sum(y0)..sum(y3)]
// and store 16 bytes at dst. Clobbers y0, y2, and tmpX.
#define HREDUCE4_YMM(y0, y1, y2, y3, x0, tmpX, dst) \
	VPHADDD      y1, y0, y0; \
	VPHADDD      y3, y2, y2; \
	VPHADDD      y2, y0, y0; \
	VEXTRACTI128 $1, y0, tmpX; \
	VPADDD       tmpX, x0, x0; \
	VMOVDQU      x0, dst

// Fold 4 ZMM int32 accumulators (z0..z3) into YMMs (y0..y3), then horizontally sum.
// Uses VEXTRACTI64X4 (AVX-512F) rather than VEXTRACTI32X8 (AVX-512DQ) so AVX-512DQ
// is not required.
#define HREDUCE4_ZMM(z0, z1, z2, z3, y0, y1, y2, y3, x0, x1, dst) \
	VEXTRACTI64X4 $1, z0, Y24; \
	VPADDD        Y24, y0, y0; \
	VEXTRACTI64X4 $1, z1, Y25; \
	VPADDD        Y25, y1, y1; \
	VEXTRACTI64X4 $1, z2, Y26; \
	VPADDD        Y26, y2, y2; \
	VEXTRACTI64X4 $1, z3, Y27; \
	VPADDD        Y27, y3, y3; \
	HREDUCE4_YMM(y0, y1, y2, y3, x0, x1, dst)

// -----------------------------------------------------------------------------
// Tier 1: AVX-512 VNNI (512-bit ZMM, 64 bytes/step, unsigned uint8 x signed int8)
// -----------------------------------------------------------------------------

// func gemm4x4avx512vnni(a *uint8, b *int8, k int, out *[16]int32)
// Computes out[r*4+c] = Σ_i uint8(a[r*k+i]) * int8(b[c*k+i]) for r < 4, c < 4,
// k > 0 a multiple of 64.
TEXT ·gemm4x4avx512vnni(SB), NOSPLIT, $0-32
	MOVQ a+0(FP), AX
	MOVQ b+8(FP), SI
	MOVQ k+16(FP), DX
	MOVQ out+24(FP), DI

	LEAQ (AX)(DX*1), R11
	LEAQ (R11)(DX*1), R12
	LEAQ (R12)(DX*1), R13

	LEAQ (SI)(DX*1), R8
	LEAQ (R8)(DX*1), R9
	LEAQ (R9)(DX*1), R10

	VPXORD Z0, Z0, Z0
	VPXORD Z1, Z1, Z1
	VPXORD Z2, Z2, Z2
	VPXORD Z3, Z3, Z3
	VPXORD Z4, Z4, Z4
	VPXORD Z5, Z5, Z5
	VPXORD Z6, Z6, Z6
	VPXORD Z7, Z7, Z7
	VPXORD Z8, Z8, Z8
	VPXORD Z9, Z9, Z9
	VPXORD Z10, Z10, Z10
	VPXORD Z11, Z11, Z11
	VPXORD Z12, Z12, Z12
	VPXORD Z13, Z13, Z13
	VPXORD Z14, Z14, Z14
	VPXORD Z15, Z15, Z15

	XORQ CX, CX
avx512_4x4_loop:
	VMOVDQU64 (AX)(CX*1), Z16
	VMOVDQU64 (R11)(CX*1), Z17
	VMOVDQU64 (R12)(CX*1), Z18
	VMOVDQU64 (R13)(CX*1), Z19

	VMOVDQU64 (SI)(CX*1), Z20
	VMOVDQU64 (R8)(CX*1), Z21
	VMOVDQU64 (R9)(CX*1), Z22
	VMOVDQU64 (R10)(CX*1), Z23

	// Plan 9 VPDPBUSD s8, u8, acc: acc += dot(uint8(u8), int8(s8))
	VPDPBUSD Z20, Z16, Z0
	VPDPBUSD Z21, Z16, Z1
	VPDPBUSD Z22, Z16, Z2
	VPDPBUSD Z23, Z16, Z3

	VPDPBUSD Z20, Z17, Z4
	VPDPBUSD Z21, Z17, Z5
	VPDPBUSD Z22, Z17, Z6
	VPDPBUSD Z23, Z17, Z7

	VPDPBUSD Z20, Z18, Z8
	VPDPBUSD Z21, Z18, Z9
	VPDPBUSD Z22, Z18, Z10
	VPDPBUSD Z23, Z18, Z11

	VPDPBUSD Z20, Z19, Z12
	VPDPBUSD Z21, Z19, Z13
	VPDPBUSD Z22, Z19, Z14
	VPDPBUSD Z23, Z19, Z15

	ADDQ $64, CX
	CMPQ CX, DX
	JLT  avx512_4x4_loop

	HREDUCE4_ZMM(Z0, Z1, Z2, Z3, Y0, Y1, Y2, Y3, X0, X1, 0(DI))
	HREDUCE4_ZMM(Z4, Z5, Z6, Z7, Y4, Y5, Y6, Y7, X4, X5, 16(DI))
	HREDUCE4_ZMM(Z8, Z9, Z10, Z11, Y8, Y9, Y10, Y11, X8, X9, 32(DI))
	HREDUCE4_ZMM(Z12, Z13, Z14, Z15, Y12, Y13, Y14, Y15, X12, X13, 48(DI))
	VZEROUPPER
	RET

// func dot4avx512vnni(a *uint8, b *int8, k int, out *[4]int32)
// out[j] = Σ uint8(a[i]) * int8(b[j*k+i]) for i < k, k > 0 a multiple of 64.
TEXT ·dot4avx512vnni(SB), NOSPLIT, $0-32
	MOVQ a+0(FP), AX
	MOVQ b+8(FP), SI
	MOVQ k+16(FP), DX
	MOVQ out+24(FP), DI

	LEAQ (SI)(DX*1), R8
	LEAQ (R8)(DX*1), R9
	LEAQ (R9)(DX*1), R10

	VPXORD Z0, Z0, Z0
	VPXORD Z1, Z1, Z1
	VPXORD Z2, Z2, Z2
	VPXORD Z3, Z3, Z3

	XORQ CX, CX
avx512_dot4_loop:
	VMOVDQU64 (AX)(CX*1), Z16
	VMOVDQU64 (SI)(CX*1), Z20
	VMOVDQU64 (R8)(CX*1), Z21
	VMOVDQU64 (R9)(CX*1), Z22
	VMOVDQU64 (R10)(CX*1), Z23

	VPDPBUSD Z20, Z16, Z0
	VPDPBUSD Z21, Z16, Z1
	VPDPBUSD Z22, Z16, Z2
	VPDPBUSD Z23, Z16, Z3

	ADDQ $64, CX
	CMPQ CX, DX
	JLT  avx512_dot4_loop

	HREDUCE4_ZMM(Z0, Z1, Z2, Z3, Y0, Y1, Y2, Y3, X0, X1, 0(DI))
	VZEROUPPER
	RET

// -----------------------------------------------------------------------------
// Tier 2: AVX-VNNI (VEX-256 YMM, 32 bytes/step, unsigned uint8 x signed int8)
// -----------------------------------------------------------------------------

// func gemm3x4avxvnni(a *uint8, b *int8, k int, out *[12]int32)
// Computes out[r*4+c] = Σ_i uint8(a[r*k+i]) * int8(b[c*k+i]) for r < 3, c < 4,
// k > 0 a multiple of 32.
TEXT ·gemm3x4avxvnni(SB), NOSPLIT, $0-32
	MOVQ a+0(FP), AX
	MOVQ b+8(FP), SI
	MOVQ k+16(FP), DX
	MOVQ out+24(FP), DI

	LEAQ (AX)(DX*1), R11
	LEAQ (R11)(DX*1), R12

	LEAQ (SI)(DX*1), R8
	LEAQ (R8)(DX*1), R9
	LEAQ (R9)(DX*1), R10

	VPXOR Y0, Y0, Y0
	VPXOR Y1, Y1, Y1
	VPXOR Y2, Y2, Y2
	VPXOR Y3, Y3, Y3
	VPXOR Y4, Y4, Y4
	VPXOR Y5, Y5, Y5
	VPXOR Y6, Y6, Y6
	VPXOR Y7, Y7, Y7
	VPXOR Y8, Y8, Y8
	VPXOR Y9, Y9, Y9
	VPXOR Y10, Y10, Y10
	VPXOR Y11, Y11, Y11

	XORQ CX, CX
avxvnni_3x4_loop:
	VMOVDQU (AX)(CX*1), Y12
	VMOVDQU (R11)(CX*1), Y13
	VMOVDQU (R12)(CX*1), Y14

	VMOVDQU (SI)(CX*1), Y15
	VEX_VPDPBUSD(0, 12, 15)
	VEX_VPDPBUSD(4, 13, 15)
	VEX_VPDPBUSD(8, 14, 15)

	VMOVDQU (R8)(CX*1), Y15
	VEX_VPDPBUSD(1, 12, 15)
	VEX_VPDPBUSD(5, 13, 15)
	VEX_VPDPBUSD(9, 14, 15)

	VMOVDQU (R9)(CX*1), Y15
	VEX_VPDPBUSD(2, 12, 15)
	VEX_VPDPBUSD(6, 13, 15)
	VEX_VPDPBUSD(10, 14, 15)

	VMOVDQU (R10)(CX*1), Y15
	VEX_VPDPBUSD(3, 12, 15)
	VEX_VPDPBUSD(7, 13, 15)
	VEX_VPDPBUSD(11, 14, 15)

	ADDQ $32, CX
	CMPQ CX, DX
	JLT  avxvnni_3x4_loop

	HREDUCE4_YMM(Y0, Y1, Y2, Y3, X0, X12, 0(DI))
	HREDUCE4_YMM(Y4, Y5, Y6, Y7, X4, X12, 16(DI))
	HREDUCE4_YMM(Y8, Y9, Y10, Y11, X8, X12, 32(DI))
	VZEROUPPER
	RET

// func dot4avxvnni(a *uint8, b *int8, k int, out *[4]int32)
// out[j] = Σ uint8(a[i]) * int8(b[j*k+i]) for i < k, k > 0 a multiple of 32.
TEXT ·dot4avxvnni(SB), NOSPLIT, $0-32
	MOVQ a+0(FP), AX
	MOVQ b+8(FP), SI
	MOVQ k+16(FP), DX
	MOVQ out+24(FP), DI

	LEAQ (SI)(DX*1), R8
	LEAQ (R8)(DX*1), R9
	LEAQ (R9)(DX*1), R10

	VPXOR Y0, Y0, Y0
	VPXOR Y1, Y1, Y1
	VPXOR Y2, Y2, Y2
	VPXOR Y3, Y3, Y3

	XORQ CX, CX
avxvnni_dot4_loop:
	VMOVDQU (AX)(CX*1), Y4
	VMOVDQU (SI)(CX*1), Y5
	VMOVDQU (R8)(CX*1), Y6
	VMOVDQU (R9)(CX*1), Y7
	VMOVDQU (R10)(CX*1), Y8

	VEX_VPDPBUSD(0, 4, 5)
	VEX_VPDPBUSD(1, 4, 6)
	VEX_VPDPBUSD(2, 4, 7)
	VEX_VPDPBUSD(3, 4, 8)

	ADDQ $32, CX
	CMPQ CX, DX
	JLT  avxvnni_dot4_loop

	HREDUCE4_YMM(Y0, Y1, Y2, Y3, X0, X4, 0(DI))
	VZEROUPPER
	RET

// -----------------------------------------------------------------------------
// Tier 3: AVX2 exact uint8 x int8 (VPMOVZXBW + VPMOVSXBW + VPMADDWD, 0 saturation)
// -----------------------------------------------------------------------------

// func gemm2x4avx2(a *uint8, b *int8, k int, out *[8]int32)
// Computes out[r*4+c] = Σ_i uint8(a[r*k+i]) * int8(b[c*k+i]) for r < 2, c < 4,
// k > 0 a multiple of 16. Uses 16-bit widening so extreme 255*(-128) products never saturate.
TEXT ·gemm2x4avx2(SB), NOSPLIT, $0-32
	MOVQ a+0(FP), AX
	MOVQ b+8(FP), SI
	MOVQ k+16(FP), DX
	MOVQ out+24(FP), DI

	LEAQ (AX)(DX*1), R11
	LEAQ (SI)(DX*1), R8
	LEAQ (R8)(DX*1), R9
	LEAQ (R9)(DX*1), R10

	VPXOR Y0, Y0, Y0
	VPXOR Y1, Y1, Y1
	VPXOR Y2, Y2, Y2
	VPXOR Y3, Y3, Y3
	VPXOR Y4, Y4, Y4
	VPXOR Y5, Y5, Y5
	VPXOR Y6, Y6, Y6
	VPXOR Y7, Y7, Y7

	XORQ CX, CX
avx2_2x4_loop:
	VPMOVZXBW (AX)(CX*1), Y8
	VPMOVZXBW (R11)(CX*1), Y9

	VPMOVSXBW (SI)(CX*1), Y10
	VPMADDWD  Y8, Y10, Y11
	VPMADDWD  Y9, Y10, Y12
	VPADDD    Y11, Y0, Y0
	VPADDD    Y12, Y4, Y4

	VPMOVSXBW (R8)(CX*1), Y10
	VPMADDWD  Y8, Y10, Y11
	VPMADDWD  Y9, Y10, Y12
	VPADDD    Y11, Y1, Y1
	VPADDD    Y12, Y5, Y5

	VPMOVSXBW (R9)(CX*1), Y10
	VPMADDWD  Y8, Y10, Y11
	VPMADDWD  Y9, Y10, Y12
	VPADDD    Y11, Y2, Y2
	VPADDD    Y12, Y6, Y6

	VPMOVSXBW (R10)(CX*1), Y10
	VPMADDWD  Y8, Y10, Y11
	VPMADDWD  Y9, Y10, Y12
	VPADDD    Y11, Y3, Y3
	VPADDD    Y12, Y7, Y7

	ADDQ $16, CX
	CMPQ CX, DX
	JLT  avx2_2x4_loop

	HREDUCE4_YMM(Y0, Y1, Y2, Y3, X0, X8, 0(DI))
	HREDUCE4_YMM(Y4, Y5, Y6, Y7, X4, X8, 16(DI))
	VZEROUPPER
	RET

// func dot4avx2(a *uint8, b *int8, k int, out *[4]int32)
// out[j] = Σ uint8(a[i]) * int8(b[j*k+i]) for i < k, k > 0 a multiple of 16.
TEXT ·dot4avx2(SB), NOSPLIT, $0-32
	MOVQ a+0(FP), AX
	MOVQ b+8(FP), SI
	MOVQ k+16(FP), DX
	MOVQ out+24(FP), DI

	LEAQ (SI)(DX*1), R8
	LEAQ (R8)(DX*1), R9
	LEAQ (R9)(DX*1), R10

	VPXOR Y0, Y0, Y0
	VPXOR Y1, Y1, Y1
	VPXOR Y2, Y2, Y2
	VPXOR Y3, Y3, Y3

	XORQ CX, CX
avx2_dot4_loop:
	VPMOVZXBW (AX)(CX*1), Y4

	VPMOVSXBW (SI)(CX*1), Y5
	VPMADDWD  Y4, Y5, Y5
	VPADDD    Y5, Y0, Y0

	VPMOVSXBW (R8)(CX*1), Y6
	VPMADDWD  Y4, Y6, Y6
	VPADDD    Y6, Y1, Y1

	VPMOVSXBW (R9)(CX*1), Y7
	VPMADDWD  Y4, Y7, Y7
	VPADDD    Y7, Y2, Y2

	VPMOVSXBW (R10)(CX*1), Y8
	VPMADDWD  Y4, Y8, Y8
	VPADDD    Y8, Y3, Y3

	ADDQ $16, CX
	CMPQ CX, DX
	JLT  avx2_dot4_loop

	HREDUCE4_YMM(Y0, Y1, Y2, Y3, X0, X4, 0(DI))
	VZEROUPPER
	RET

// -----------------------------------------------------------------------------
// Tier 4: SSE2 baseline (every amd64 CPU)
// -----------------------------------------------------------------------------

// func dot4sse(a, b *int8, k int, out *[4]int32)
// out[j] = Σ a[i]*b[j*k+i] for i < k, k a multiple of 16.
TEXT ·dot4sse(SB), NOSPLIT, $0-32
	MOVQ a+0(FP), BX
	MOVQ b+8(FP), SI
	MOVQ k+16(FP), DX
	MOVQ out+24(FP), DI
	LEAQ (SI)(DX*1), R8
	LEAQ (R8)(DX*1), R9
	LEAQ (R9)(DX*1), R10
	PXOR X8, X8
	PXOR X9, X9
	PXOR X10, X10
	PXOR X11, X11
	XORQ CX, CX
	TESTQ DX, DX
	JEQ  ddone
dloop:
	MOVOU (BX)(CX*1), X1
	MOVO  X1, X2
	PUNPCKLBW X1, X1
	PUNPCKHBW X2, X2
	PSRAW $8, X1
	PSRAW $8, X2
	MOVOU (SI)(CX*1), X3
	MOVO  X3, X4
	PUNPCKLBW X3, X3
	PUNPCKHBW X4, X4
	PSRAW $8, X3
	PSRAW $8, X4
	PMADDWL X1, X3
	PMADDWL X2, X4
	PADDL X3, X8
	PADDL X4, X8
	MOVOU (R8)(CX*1), X3
	MOVO  X3, X4
	PUNPCKLBW X3, X3
	PUNPCKHBW X4, X4
	PSRAW $8, X3
	PSRAW $8, X4
	PMADDWL X1, X3
	PMADDWL X2, X4
	PADDL X3, X9
	PADDL X4, X9
	MOVOU (R9)(CX*1), X3
	MOVO  X3, X4
	PUNPCKLBW X3, X3
	PUNPCKHBW X4, X4
	PSRAW $8, X3
	PSRAW $8, X4
	PMADDWL X1, X3
	PMADDWL X2, X4
	PADDL X3, X10
	PADDL X4, X10
	MOVOU (R10)(CX*1), X3
	MOVO  X3, X4
	PUNPCKLBW X3, X3
	PUNPCKHBW X4, X4
	PSRAW $8, X3
	PSRAW $8, X4
	PMADDWL X1, X3
	PMADDWL X2, X4
	PADDL X3, X11
	PADDL X4, X11
	ADDQ $16, CX
	CMPQ CX, DX
	JLT  dloop
ddone:
	PSHUFD $0x4e, X8, X0
	PADDL  X0, X8
	PSHUFD $0xb1, X8, X0
	PADDL  X0, X8
	MOVQ   X8, AX
	MOVL   AX, 0(DI)
	PSHUFD $0x4e, X9, X0
	PADDL  X0, X9
	PSHUFD $0xb1, X9, X0
	PADDL  X0, X9
	MOVQ   X9, AX
	MOVL   AX, 4(DI)
	PSHUFD $0x4e, X10, X0
	PADDL  X0, X10
	PSHUFD $0xb1, X10, X0
	PADDL  X0, X10
	MOVQ   X10, AX
	MOVL   AX, 8(DI)
	PSHUFD $0x4e, X11, X0
	PADDL  X0, X11
	PSHUFD $0xb1, X11, X0
	PADDL  X0, X11
	MOVQ   X11, AX
	MOVL   AX, 12(DI)
	RET

// func scoresT(q, kt *float32, np int, out *float32)
// out[u] = Σ q[i]*kt[i*np+u] for i < 32, u < np, np a multiple of 16.
TEXT ·scoresT(SB), NOSPLIT, $0-32
	MOVQ q+0(FP), SI
	MOVQ kt+8(FP), BX
	MOVQ np+16(FP), DX
	MOVQ out+24(FP), DI
	MOVQ DX, R8
	SHLQ $2, R8 // a row of kt in bytes
	TESTQ DX, DX
	JEQ  tdone
tblock:
	XORPS X0, X0
	XORPS X1, X1
	XORPS X2, X2
	XORPS X3, X3
	MOVQ SI, R9
	MOVQ BX, R10
	MOVQ $32, CX
trow:
	MOVSS  (R9), X4
	SHUFPS $0, X4, X4
	MOVUPS (R10), X5
	MOVUPS 16(R10), X6
	MOVUPS 32(R10), X7
	MOVUPS 48(R10), X8
	MULPS  X4, X5
	MULPS  X4, X6
	MULPS  X4, X7
	MULPS  X4, X8
	ADDPS  X5, X0
	ADDPS  X6, X1
	ADDPS  X7, X2
	ADDPS  X8, X3
	ADDQ   $4, R9
	ADDQ   R8, R10
	DECQ   CX
	JNE    trow
	MOVUPS X0, (DI)
	MOVUPS X1, 16(DI)
	MOVUPS X2, 32(DI)
	MOVUPS X3, 48(DI)
	ADDQ $64, DI
	ADDQ $64, BX
	SUBQ $16, DX
	JNE  tblock
tdone:
	RET

// func mix32(c, p, v *float32, n int)
// c[i] += Σ p[u]*v[u*32+i] for u < n, i < 32.
TEXT ·mix32(SB), NOSPLIT, $0-32
	MOVQ c+0(FP), DI
	MOVQ p+8(FP), SI
	MOVQ v+16(FP), DX
	MOVQ n+24(FP), CX
	MOVUPS (DI), X0
	MOVUPS 16(DI), X1
	MOVUPS 32(DI), X2
	MOVUPS 48(DI), X3
	MOVUPS 64(DI), X4
	MOVUPS 80(DI), X5
	MOVUPS 96(DI), X6
	MOVUPS 112(DI), X7
	TESTQ CX, CX
	JEQ  mdone
mloop:
	MOVSS  (SI), X15
	SHUFPS $0, X15, X15
	MOVUPS 0(DX), X8
	MULPS  X15, X8
	ADDPS  X8, X0
	MOVUPS 16(DX), X9
	MULPS  X15, X9
	ADDPS  X9, X1
	MOVUPS 32(DX), X8
	MULPS  X15, X8
	ADDPS  X8, X2
	MOVUPS 48(DX), X9
	MULPS  X15, X9
	ADDPS  X9, X3
	MOVUPS 64(DX), X8
	MULPS  X15, X8
	ADDPS  X8, X4
	MOVUPS 80(DX), X9
	MULPS  X15, X9
	ADDPS  X9, X5
	MOVUPS 96(DX), X8
	MULPS  X15, X8
	ADDPS  X8, X6
	MOVUPS 112(DX), X9
	MULPS  X15, X9
	ADDPS  X9, X7
	ADDQ $4, SI
	ADDQ $128, DX
	DECQ CX
	JNE  mloop
mdone:
	MOVUPS X0, (DI)
	MOVUPS X1, 16(DI)
	MOVUPS X2, 32(DI)
	MOVUPS X3, 48(DI)
	MOVUPS X4, 64(DI)
	MOVUPS X5, 80(DI)
	MOVUPS X6, 96(DI)
	MOVUPS X7, 112(DI)
	RET

// -----------------------------------------------------------------------------
// AVX2 Attention, Softmax, GELU, and Dynamic Quantization
// Uses unfused float32 mul/add/sub to preserve exact bit-for-bit parity with
// SSE2 and scalar Go amd64 baselines.
// -----------------------------------------------------------------------------

// func scoresTavx2(q, kt *float32, np int, out *float32)
// out[u] = Σ q[i]*kt[i*np+u] for i < 32, u < np, np a multiple of 16.
TEXT ·scoresTavx2(SB), NOSPLIT, $0-32
	MOVQ q+0(FP), SI
	MOVQ kt+8(FP), BX
	MOVQ np+16(FP), DX
	MOVQ out+24(FP), DI
	MOVQ DX, R8
	SHLQ $2, R8
	TESTQ DX, DX
	JEQ  st_avx2_done
st_avx2_block:
	VXORPS Y0, Y0, Y0
	VXORPS Y1, Y1, Y1
	MOVQ SI, R9
	MOVQ BX, R10
	MOVQ $32, CX
st_avx2_dim:
	VBROADCASTSS (R9), Y2
	VMOVUPS      0(R10), Y3
	VMOVUPS      32(R10), Y4
	VMULPS       Y2, Y3, Y3
	VMULPS       Y2, Y4, Y4
	VADDPS       Y3, Y0, Y0
	VADDPS       Y4, Y1, Y1
	ADDQ $4, R9
	ADDQ R8, R10
	DECQ CX
	JNE  st_avx2_dim
	VMOVUPS Y0, 0(DI)
	VMOVUPS Y1, 32(DI)
	ADDQ $64, DI
	ADDQ $64, BX
	SUBQ $16, DX
	JNE  st_avx2_block
st_avx2_done:
	VZEROUPPER
	RET

// func scores4Tavx2(q, kt *float32, np int, out *float32)
// Computes out[r*np+u] = Σ_i q[r*32+i]*kt[i*np+u] for r < 4, i < 32, u < np,
// np > 0 a multiple of 16, reusing each 16-key kt load across 4 query rows.
TEXT ·scores4Tavx2(SB), NOSPLIT, $0-32
	MOVQ q+0(FP), SI
	MOVQ kt+8(FP), BX
	MOVQ np+16(FP), DX
	MOVQ out+24(FP), DI
	TESTQ DX, DX
	JEQ  s4_avx2_done

	MOVQ DX, R8
	SHLQ $2, R8 // row stride in bytes (np * 4)
	LEAQ (DI)(R8*1), R11
	LEAQ (R11)(R8*1), R12
	LEAQ (R12)(R8*1), R13

s4_avx2_block:
	VXORPS Y0, Y0, Y0
	VXORPS Y1, Y1, Y1
	VXORPS Y2, Y2, Y2
	VXORPS Y3, Y3, Y3
	VXORPS Y4, Y4, Y4
	VXORPS Y5, Y5, Y5
	VXORPS Y6, Y6, Y6
	VXORPS Y7, Y7, Y7

	MOVQ SI, R9
	MOVQ BX, R10
	MOVQ $32, CX

s4_avx2_dim:
	VMOVUPS      0(R10), Y8
	VMOVUPS      32(R10), Y9
	VBROADCASTSS 0(R9), Y10
	VBROADCASTSS 128(R9), Y11
	VBROADCASTSS 256(R9), Y12
	VBROADCASTSS 384(R9), Y13

	VMULPS Y10, Y8, Y14
	VMULPS Y10, Y9, Y15
	VADDPS Y14, Y0, Y0
	VADDPS Y15, Y1, Y1

	VMULPS Y11, Y8, Y14
	VMULPS Y11, Y9, Y15
	VADDPS Y14, Y2, Y2
	VADDPS Y15, Y3, Y3

	VMULPS Y12, Y8, Y14
	VMULPS Y12, Y9, Y15
	VADDPS Y14, Y4, Y4
	VADDPS Y15, Y5, Y5

	VMULPS Y13, Y8, Y14
	VMULPS Y13, Y9, Y15
	VADDPS Y14, Y6, Y6
	VADDPS Y15, Y7, Y7

	ADDQ $4, R9
	ADDQ R8, R10
	DECQ CX
	JNE  s4_avx2_dim

	VMOVUPS Y0, 0(DI)
	VMOVUPS Y1, 32(DI)
	VMOVUPS Y2, 0(R11)
	VMOVUPS Y3, 32(R11)
	VMOVUPS Y4, 0(R12)
	VMOVUPS Y5, 32(R12)
	VMOVUPS Y6, 0(R13)
	VMOVUPS Y7, 32(R13)

	ADDQ $64, DI
	ADDQ $64, R11
	ADDQ $64, R12
	ADDQ $64, R13
	ADDQ $64, BX
	SUBQ $16, DX
	JNE  s4_avx2_block

s4_avx2_done:
	VZEROUPPER
	RET

// func mix32avx2(c, p, v *float32, n int)
// c[i] += Σ p[u]*v[u*32+i] for u < n, i < 32.
TEXT ·mix32avx2(SB), NOSPLIT, $0-32
	MOVQ c+0(FP), DI
	MOVQ p+8(FP), SI
	MOVQ v+16(FP), DX
	MOVQ n+24(FP), CX

	VMOVUPS 0(DI), Y0
	VMOVUPS 32(DI), Y1
	VMOVUPS 64(DI), Y2
	VMOVUPS 96(DI), Y3
	TESTQ CX, CX
	JEQ  m32_avx2_done

m32_avx2_loop:
	VBROADCASTSS (SI), Y8
	VMOVUPS      0(DX), Y4
	VMOVUPS      32(DX), Y5
	VMOVUPS      64(DX), Y6
	VMOVUPS      96(DX), Y7
	VMULPS       Y8, Y4, Y4
	VMULPS       Y8, Y5, Y5
	VMULPS       Y8, Y6, Y6
	VMULPS       Y8, Y7, Y7
	VADDPS       Y4, Y0, Y0
	VADDPS       Y5, Y1, Y1
	VADDPS       Y6, Y2, Y2
	VADDPS       Y7, Y3, Y3
	ADDQ $4, SI
	ADDQ $128, DX
	DECQ CX
	JNE  m32_avx2_loop

m32_avx2_done:
	VMOVUPS Y0, 0(DI)
	VMOVUPS Y1, 32(DI)
	VMOVUPS Y2, 64(DI)
	VMOVUPS Y3, 96(DI)
	VZEROUPPER
	RET

// func mix2avx2(c, p0, p1, v *float32, n int)
// c[0][i] += Σ p0[u]*v[u*32+i], c[1][i] += Σ p1[u]*v[u*32+i] for u < n, i < 32.
TEXT ·mix2avx2(SB), NOSPLIT, $0-40
	MOVQ c+0(FP), DI
	MOVQ p0+8(FP), SI
	MOVQ p1+16(FP), R8
	MOVQ v+24(FP), DX
	MOVQ n+32(FP), CX

	VMOVUPS 0(DI), Y0
	VMOVUPS 32(DI), Y1
	VMOVUPS 64(DI), Y2
	VMOVUPS 96(DI), Y3
	VMOVUPS 128(DI), Y4
	VMOVUPS 160(DI), Y5
	VMOVUPS 192(DI), Y6
	VMOVUPS 224(DI), Y7
	TESTQ CX, CX
	JEQ  m2_avx2_done

m2_avx2_loop:
	VBROADCASTSS (SI), Y12
	VBROADCASTSS (R8), Y13
	VMOVUPS      0(DX), Y8
	VMOVUPS      32(DX), Y9
	VMOVUPS      64(DX), Y10
	VMOVUPS      96(DX), Y11

	VMULPS Y12, Y8, Y14
	VMULPS Y13, Y8, Y15
	VADDPS Y14, Y0, Y0
	VADDPS Y15, Y4, Y4

	VMULPS Y12, Y9, Y14
	VMULPS Y13, Y9, Y15
	VADDPS Y14, Y1, Y1
	VADDPS Y15, Y5, Y5

	VMULPS Y12, Y10, Y14
	VMULPS Y13, Y10, Y15
	VADDPS Y14, Y2, Y2
	VADDPS Y15, Y6, Y6

	VMULPS Y12, Y11, Y14
	VMULPS Y13, Y11, Y15
	VADDPS Y14, Y3, Y3
	VADDPS Y15, Y7, Y7

	ADDQ $4, SI
	ADDQ $4, R8
	ADDQ $128, DX
	DECQ CX
	JNE  m2_avx2_loop

m2_avx2_done:
	VMOVUPS Y0, 0(DI)
	VMOVUPS Y1, 32(DI)
	VMOVUPS Y2, 64(DI)
	VMOVUPS Y3, 96(DI)
	VMOVUPS Y4, 128(DI)
	VMOVUPS Y5, 160(DI)
	VMOVUPS Y6, 192(DI)
	VMOVUPS Y7, 224(DI)
	VZEROUPPER
	RET

// Float32 constants for 8-wide AVX2+FMA Cephes expf (x <= 0) and A&S 7.1.26 GELU.
DATA mathConst<>+0(SB)/4,  $-87.3                // 0:  expMin
DATA mathConst<>+4(SB)/4,  $1.44269504088896341  // 4:  log2e
DATA mathConst<>+8(SB)/4,  $0.5                  // 8:  half
DATA mathConst<>+12(SB)/4, $0.693359375          // 12: ln2Hi
DATA mathConst<>+16(SB)/4, $2.12194440e-4        // 16: -ln2Lo (added via VFMADD)
DATA mathConst<>+20(SB)/4, $1.9875691500e-4      // 20: c5
DATA mathConst<>+24(SB)/4, $1.3981999507e-3      // 24: c4
DATA mathConst<>+28(SB)/4, $8.3334519073e-3      // 28: c3
DATA mathConst<>+32(SB)/4, $4.1665795894e-2      // 32: c2
DATA mathConst<>+36(SB)/4, $1.6666665459e-1      // 36: c1
DATA mathConst<>+40(SB)/4, $5.0000001201e-1      // 40: c0
DATA mathConst<>+44(SB)/4, $1.0                  // 44: one
DATA mathConst<>+48(SB)/4, $0.70710678118654752  // 48: invSqrt2
DATA mathConst<>+52(SB)/4, $0.3275911            // 52: erfP
DATA mathConst<>+56(SB)/4, $1.061405429          // 56: erfA5
DATA mathConst<>+60(SB)/4, $-1.453152027         // 60: erfA4
DATA mathConst<>+64(SB)/4, $1.421413741          // 64: erfA3
DATA mathConst<>+68(SB)/4, $-0.284496736         // 68: erfA2
DATA mathConst<>+72(SB)/4, $0.254829592          // 72: erfA1
DATA mathConst<>+76(SB)/4, $0x80000000           // 76: signMask
GLOBL mathConst<>(SB), RODATA|NOPTR, $80

// func maxF32AVX2(p *float32, n int) float32
// Returns max(p[:n]) for n >= 8.
TEXT ·maxF32AVX2(SB), NOSPLIT, $0-20
	MOVQ p+0(FP), SI
	MOVQ n+8(FP), CX
	VMOVUPS (SI), Y0
	ADDQ $32, SI
	SUBQ $8, CX
max_avx2_loop8:
	CMPQ CX, $8
	JL   max_avx2_reduce
	VMOVUPS (SI), Y1
	VMAXPS  Y0, Y1, Y0
	ADDQ $32, SI
	SUBQ $8, CX
	JMP  max_avx2_loop8
max_avx2_reduce:
	VEXTRACTF128 $1, Y0, X1
	VMAXPS       X0, X1, X0
	VSHUFPS      $0x4e, X0, X0, X1
	VMAXPS       X0, X1, X0
	VSHUFPS      $0xb1, X0, X0, X1
	VMAXSS       X0, X1, X0
	TESTQ CX, CX
	JEQ  max_avx2_done
max_avx2_tail:
	VMOVSS (SI), X1
	VMAXSS X0, X1, X0
	ADDQ $4, SI
	DECQ CX
	JNE  max_avx2_tail
max_avx2_done:
	VMOVSS X0, ret+16(FP)
	VZEROUPPER
	RET

// func expfSubMaxAVX2(p *float32, n8 int, mx float32)
// For i < n8 (multiple of 8), sets p[i] = expf(p[i] - mx) (x <= 0), matching
// scalar Go expf bit-for-bit using unfused float32 mul/add/sub.
TEXT ·expfSubMaxAVX2(SB), NOSPLIT, $0-20
	MOVQ p+0(FP), SI
	MOVQ n8+8(FP), CX
	VBROADCASTSS mx+16(FP), Y14
	LEAQ mathConst<>(SB), R8

	VBROADCASTSS 0(R8), Y13  // expMin = -87.3
	VBROADCASTSS 4(R8), Y12  // log2e
	VBROADCASTSS 8(R8), Y11  // 0.5
	VBROADCASTSS 12(R8), Y10 // ln2Hi
	VBROADCASTSS 16(R8), Y9  // -ln2Lo
	VBROADCASTSS 44(R8), Y8  // 1.0
	TESTQ CX, CX
	JEQ  exp_avx2_done

exp_avx2_loop:
	VMOVUPS (SI), Y0
	VSUBPS  Y14, Y0, Y0          // x = s - mx (<= 0)
	VCMPPS  $0x1d, Y13, Y0, Y6   // mask = (x >= -87.3)
	VMAXPS  Y13, Y0, Y0          // clamp x >= -87.3

	// n = floor(x*log2e + 0.5)
	VMULPS   Y12, Y0, Y1
	VADDPS   Y11, Y1, Y1
	VROUNDPS $0x09, Y1, Y1

	// x -= n*ln2Hi; x -= n*(-ln2Lo)
	VMULPS Y10, Y1, Y5
	VSUBPS Y5, Y0, Y0
	VMULPS Y9, Y1, Y5
	VADDPS Y5, Y0, Y0

	// Horner: y = (((((c5*x + c4)*x + c3)*x + c2)*x + c1)*x + c0)
	VMULPS       Y0, Y0, Y2 // z = x*x
	VBROADCASTSS 20(R8), Y3
	VMULPS       Y0, Y3, Y3
	VBROADCASTSS 24(R8), Y4
	VADDPS       Y4, Y3, Y3
	VMULPS       Y0, Y3, Y3
	VBROADCASTSS 28(R8), Y4
	VADDPS       Y4, Y3, Y3
	VMULPS       Y0, Y3, Y3
	VBROADCASTSS 32(R8), Y4
	VADDPS       Y4, Y3, Y3
	VMULPS       Y0, Y3, Y3
	VBROADCASTSS 36(R8), Y4
	VADDPS       Y4, Y3, Y3
	VMULPS       Y0, Y3, Y3
	VBROADCASTSS 40(R8), Y4
	VADDPS       Y4, Y3, Y3

	// y = ((y*z) + x) + 1
	VMULPS Y2, Y3, Y3
	VADDPS Y0, Y3, Y3
	VADDPS Y8, Y3, Y3

	// bits(y) += int32(n) << 23; zero out underflowed lanes
	VCVTPS2DQ Y1, Y1
	VPSLLD    $23, Y1, Y1
	VPADDD    Y1, Y3, Y3
	VANDPS    Y6, Y3, Y3

	VMOVUPS Y3, (SI)
	ADDQ $32, SI
	SUBQ $8, CX
	JNE  exp_avx2_loop

exp_avx2_done:
	VZEROUPPER
	RET

// func scaleF32AVX2(p *float32, n int, inv float32)
// Multiplies p[0:n] by inv in place.
TEXT ·scaleF32AVX2(SB), NOSPLIT, $0-20
	MOVQ p+0(FP), SI
	MOVQ n+8(FP), CX
	VBROADCASTSS inv+16(FP), Y1
scale_avx2_loop8:
	CMPQ CX, $8
	JL   scale_avx2_tail
	VMOVUPS (SI), Y0
	VMULPS  Y1, Y0, Y0
	VMOVUPS Y0, (SI)
	ADDQ $32, SI
	SUBQ $8, CX
	JMP  scale_avx2_loop8
scale_avx2_tail:
	TESTQ CX, CX
	JEQ  scale_avx2_done
scale_avx2_loop1:
	VMOVSS (SI), X0
	VMULSS X1, X0, X0
	VMOVSS X0, (SI)
	ADDQ $4, SI
	DECQ CX
	JNE  scale_avx2_loop1
scale_avx2_done:
	VZEROUPPER
	RET

// func geluSmoothAVX2(x, bias, smooth *float32, n8 int)
// For i < n8 (multiple of 8): x[i] = gelu(x[i] + bias[i]) * smooth[i].
TEXT ·geluSmoothAVX2(SB), NOSPLIT, $0-32
	MOVQ x+0(FP), DI
	MOVQ bias+8(FP), SI
	MOVQ smooth+16(FP), DX
	MOVQ n8+24(FP), CX
	TESTQ CX, CX
	JEQ  gelu_avx2_done

	LEAQ mathConst<>(SB), R8
	VBROADCASTSS 0(R8), Y13  // expMin = -87.3
	VBROADCASTSS 4(R8), Y12  // log2e
	VBROADCASTSS 8(R8), Y11  // 0.5
	VBROADCASTSS 12(R8), Y10 // ln2Hi
	VBROADCASTSS 16(R8), Y9  // -ln2Lo
	VBROADCASTSS 44(R8), Y8  // 1.0
	VBROADCASTSS 76(R8), Y14 // signMask = 0x80000000

gelu_avx2_loop:
	VMOVUPS (DI), Y0
	VADDPS  (SI), Y0, Y0         // v = x + bias
	VBROADCASTSS 48(R8), Y1
	VMULPS  Y0, Y1, Y1           // z = v * invSqrt2
	VANDPS  Y14, Y1, Y7          // sign(z)
	VANDNPS Y1, Y14, Y1          // a = |z| = (~signMask) & z

	// t = 1 / (1 + 0.3275911 * a)
	VBROADCASTSS 52(R8), Y2
	VMULPS       Y1, Y2, Y2
	VADDPS       Y8, Y2, Y2
	VDIVPS       Y2, Y8, Y2      // Y2 = t

	// expf(-a*a)
	VMULPS  Y1, Y1, Y1           // a*a
	VXORPS  Y14, Y1, Y1          // ex = -a*a (<= 0)
	VCMPPS  $0x1d, Y13, Y1, Y6   // mask = (ex >= -87.3)
	VMAXPS  Y13, Y1, Y1

	VMULPS   Y12, Y1, Y3
	VADDPS   Y11, Y3, Y3
	VROUNDPS $0x09, Y3, Y3       // n
	VMULPS   Y10, Y3, Y5
	VSUBPS   Y5, Y1, Y1
	VMULPS   Y9, Y3, Y5
	VADDPS   Y5, Y1, Y1          // reduced x

	VMULPS       Y1, Y1, Y4      // x^2
	VBROADCASTSS 20(R8), Y5
	VMULPS       Y1, Y5, Y5
	VBROADCASTSS 24(R8), Y15
	VADDPS       Y15, Y5, Y5
	VMULPS       Y1, Y5, Y5
	VBROADCASTSS 28(R8), Y15
	VADDPS       Y15, Y5, Y5
	VMULPS       Y1, Y5, Y5
	VBROADCASTSS 32(R8), Y15
	VADDPS       Y15, Y5, Y5
	VMULPS       Y1, Y5, Y5
	VBROADCASTSS 36(R8), Y15
	VADDPS       Y15, Y5, Y5
	VMULPS       Y1, Y5, Y5
	VBROADCASTSS 40(R8), Y15
	VADDPS       Y15, Y5, Y5

	// y = ((y*z) + x) + 1
	VMULPS    Y4, Y5, Y5
	VADDPS    Y1, Y5, Y5
	VADDPS    Y8, Y5, Y5
	VCVTPS2DQ Y3, Y3
	VPSLLD    $23, Y3, Y3
	VPADDD    Y3, Y5, Y5
	VANDPS    Y6, Y5, Y5         // Y5 = expf(-a*a)

	// A&S 7.1.26 polynomial in t (Y2)
	VBROADCASTSS 56(R8), Y4
	VMULPS       Y2, Y4, Y4
	VBROADCASTSS 60(R8), Y15
	VADDPS       Y15, Y4, Y4
	VMULPS       Y2, Y4, Y4
	VBROADCASTSS 64(R8), Y15
	VADDPS       Y15, Y4, Y4
	VMULPS       Y2, Y4, Y4
	VBROADCASTSS 68(R8), Y15
	VADDPS       Y15, Y4, Y4
	VMULPS       Y2, Y4, Y4
	VBROADCASTSS 72(R8), Y15
	VADDPS       Y15, Y4, Y4
	VMULPS       Y2, Y4, Y4      // p * t

	// e = 1 - (p*t) * expf(-a*a); apply sign(z)
	VMULPS Y5, Y4, Y4
	VSUBPS Y4, Y8, Y1
	VXORPS Y7, Y1, Y1

	// out = 0.5 * v * (1 + e) * smooth
	VADDPS  Y8, Y1, Y1
	VMULPS  Y11, Y0, Y0
	VMULPS  Y1, Y0, Y0
	VMULPS  (DX), Y0, Y0
	VMOVUPS Y0, (DI)

	ADDQ $32, DI
	ADDQ $32, SI
	ADDQ $32, DX
	SUBQ $8, CX
	JNE  gelu_avx2_loop

gelu_avx2_done:
	VZEROUPPER
	RET

// func minMaxF32AVX2(x *float32, n8 int) (lo, hi float32)
// Returns min(0, min(x[:n8])) and max(0, max(x[:n8])) for n8 a multiple of 8.
TEXT ·minMaxF32AVX2(SB), NOSPLIT, $0-24
	MOVQ x+0(FP), SI
	MOVQ n8+8(FP), CX
	VXORPS Y0, Y0, Y0 // lo0 = 0
	VXORPS Y1, Y1, Y1 // lo1 = 0
	VXORPS Y2, Y2, Y2 // hi0 = 0
	VXORPS Y3, Y3, Y3 // hi1 = 0

	CMPQ CX, $16
	JL   mm_avx2_check8
mm_avx2_loop16:
	VMOVUPS 0(SI), Y4
	VMOVUPS 32(SI), Y5
	// VMINPS/VMAXPS dst=src1<src2?src1:src2; putting acc first preserves non-NaN acc.
	VMINPS  Y0, Y4, Y0
	VMINPS  Y1, Y5, Y1
	VMAXPS  Y2, Y4, Y2
	VMAXPS  Y3, Y5, Y3
	ADDQ $64, SI
	SUBQ $16, CX
	CMPQ CX, $16
	JGE  mm_avx2_loop16

mm_avx2_check8:
	TESTQ CX, CX
	JEQ  mm_avx2_reduce
	VMOVUPS 0(SI), Y4
	VMINPS  Y0, Y4, Y0
	VMAXPS  Y2, Y4, Y2

mm_avx2_reduce:
	VMINPS       Y0, Y1, Y0
	VEXTRACTF128 $1, Y0, X1
	VMINPS       X0, X1, X0
	VSHUFPS      $0x4e, X0, X0, X1
	VMINPS       X0, X1, X0
	VSHUFPS      $0xb1, X0, X0, X1
	VMINSS       X0, X1, X0

	VMAXPS       Y2, Y3, Y2
	VEXTRACTF128 $1, Y2, X3
	VMAXPS       X2, X3, X2
	VSHUFPS      $0x4e, X2, X2, X3
	VMAXPS       X2, X3, X2
	VSHUFPS      $0xb1, X2, X2, X3
	VMAXSS       X2, X3, X2

	VMOVSS X0, lo+16(FP)
	VMOVSS X2, hi+20(FP)
	VZEROUPPER
	RET

// func quantRowAVX2(x *float32, n16 int, scale float32, zp int32, q *uint8, s *int8) int32
// Quantizes n16 (multiple of 16) float32 values with exact v/scale + ties-to-even + zp,
// clamps to [0, 255], writes q (and s = q^0x80 when s != nil), and returns Σ q[i].
TEXT ·quantRowAVX2(SB), NOSPLIT, $0-44
	MOVQ         x+0(FP), SI
	MOVQ         n16+8(FP), CX
	VBROADCASTSS scale+16(FP), Y10
	MOVL         zp+20(FP), AX
	VMOVD        AX, X11
	VPBROADCASTD X11, Y11
	MOVQ         q+24(FP), DI
	MOVQ         s+32(FP), R8

	VPXOR        Y12, Y12, Y12 // 0
	MOVL         $255, AX
	VMOVD        AX, X13
	VPBROADCASTD X13, Y13      // 255
	MOVL         $0x80808080, AX
	VMOVD        AX, X14
	VPBROADCASTD X14, X14      // 0x80 per byte
	VPXOR        Y15, Y15, Y15 // sum accumulator
	TESTQ CX, CX
	JEQ  qr_avx2_done

qr_avx2_loop:
	VMOVUPS   0(SI), Y0
	VMOVUPS   32(SI), Y1
	VDIVPS    Y10, Y0, Y0
	VDIVPS    Y10, Y1, Y1
	VROUNDPS  $0x08, Y0, Y0
	VROUNDPS  $0x08, Y1, Y1
	VCVTPS2DQ Y0, Y0
	VCVTPS2DQ Y1, Y1
	VPADDD    Y11, Y0, Y0
	VPADDD    Y11, Y1, Y1
	VPMAXSD   Y12, Y0, Y0
	VPMAXSD   Y12, Y1, Y1
	VPMINSD   Y13, Y0, Y0
	VPMINSD   Y13, Y1, Y1
	VPADDD    Y0, Y15, Y15
	VPADDD    Y1, Y15, Y15

	VPACKUSDW    Y1, Y0, Y2
	VPERMQ       $0xd8, Y2, Y2
	VEXTRACTI128 $1, Y2, X3
	VPACKUSWB    X3, X2, X2
	VMOVDQU      X2, (DI)

	TESTQ R8, R8
	JEQ   qr_avx2_next
	VPXOR   X14, X2, X3
	VMOVDQU X3, (R8)
	ADDQ    $16, R8

qr_avx2_next:
	ADDQ $64, SI
	ADDQ $16, DI
	SUBQ $16, CX
	JNE  qr_avx2_loop

qr_avx2_done:
	VEXTRACTI128 $1, Y15, X0
	VPADDD       X0, X15, X15
	VPSHUFD      $0x4e, X15, X0
	VPADDD       X0, X15, X15
	VPSHUFD      $0xb1, X15, X0
	VPADDD       X0, X15, X15
	VMOVD        X15, AX
	MOVL         AX, ret+40(FP)
	VZEROUPPER
	RET
