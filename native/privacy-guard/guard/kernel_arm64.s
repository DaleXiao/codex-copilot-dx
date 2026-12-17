#include "textflag.h"

// ARMv8.2 DotProd, ARMv8.6 I8MM, and NEON integer/fp helpers (encoded as WORDs).
// For USDOT, vn holds unsigned uint8 activations and vm holds signed int8 weights.
#define SDOT(vd, vn, vm)      WORD $(0x4e809400 | ((vm)<<16) | ((vn)<<5) | (vd))
#define USDOT(vd, vn, vm)     WORD $(0x4e809c00 | ((vm)<<16) | ((vn)<<5) | (vd))
#define FCVTNS_S4(vd, vn)     WORD $(0x4e21a800 | ((vn)<<5) | (vd))
#define SMAX_S4(vd, vn, vm)   WORD $(0x4ea06400 | ((vm)<<16) | ((vn)<<5) | (vd))
#define SMIN_S4(vd, vn, vm)   WORD $(0x4ea06c00 | ((vm)<<16) | ((vn)<<5) | (vd))
#define XTN_4H(vd, vn)        WORD $(0x0e612800 | ((vn)<<5) | (vd))
#define XTN2_8H(vd, vn)       WORD $(0x4e612800 | ((vn)<<5) | (vd))
#define XTN_8B(vd, vn)        WORD $(0x0e212800 | ((vn)<<5) | (vd))
#define XTN2_16B(vd, vn)      WORD $(0x4e212800 | ((vn)<<5) | (vd))
#define FMINNM_S4(vd, vn, vm) WORD $(0x4ea0c400 | ((vm)<<16) | ((vn)<<5) | (vd))
#define FMAXNM_S4(vd, vn, vm) WORD $(0x4e20c400 | ((vm)<<16) | ((vn)<<5) | (vd))
#define FMINNMV_S4(vd, vn)    WORD $(0x6eb0c800 | ((vn)<<5) | (vd))
#define FMAXNMV_S4(vd, vn)    WORD $(0x6e30c800 | ((vn)<<5) | (vd))
#define ADDV_S4(vd, vn)       WORD $(0x4eb1b800 | ((vn)<<5) | (vd))
#define MUL_S4(vd, vn, vm)    WORD $(0x4ea09c00 | ((vm)<<16) | ((vn)<<5) | (vd))
#define MLS_S4(vd, vn, vm)    WORD $(0x6ea09400 | ((vm)<<16) | ((vn)<<5) | (vd))
#define SCVTF_S4(vd, vn)      WORD $(0x4e21d800 | ((vn)<<5) | (vd))

#define LOAD_DEQUANT_META \
	MOVD  32(R19), R9; \
	ADD   R26, R9, R9; \
	VLD1  (R9), [V24.S4]; \
	MOVD  40(R19), R15; \
	ADD   R26, R15, R15; \
	VLD1  (R15), [V25.S4]; \
	MOVD  48(R19), R17; \
	ADD   R26, R17, R17; \
	VLD1  (R17), [V26.S4]; \
	MOVW  96(R19), R9; \
	VDUP  R9, V28.S4; \
	MOVW  100(R19), R15; \
	VDUP  R15, V29.S4; \
	FMOVS 104(R19), F30; \
	VDUP  V30.S[0], V30.S4; \
	MUL_S4(25, 25, 28); \
	MUL_S4(23, 24, 29); \
	VADD  V23.S4, V25.S4, V25.S4; \
	VFMUL V30.S4, V26.S4, V26.S4; \
	MOVD  56(R19), R16

#define DEQUANT_ROW(vreg, vnum) \
	VLD1R.P 4(R13), [V31.S4]; \
	VADD    V25.S4, vreg.S4, vreg.S4; \
	MLS_S4(vnum, 24, 31); \
	SCVTF_S4(vnum, vnum); \
	VFMUL   V26.S4, vreg.S4, vreg.S4

// func dot4usdot(a *uint8, b *int8, k int, out *[4]int32)
// out[j] = Σ uint8(a[i]) * int8(b[j*k+i]) for i < k, k > 0 a multiple of 16.
TEXT ·dot4usdot(SB), NOSPLIT, $0-32
	MOVD a+0(FP), R0
	MOVD b+8(FP), R1
	MOVD k+16(FP), R2
	MOVD out+24(FP), R3
	ADD  R2, R1, R4
	ADD  R2, R4, R5
	ADD  R2, R5, R6
	VEOR V0.B16, V0.B16, V0.B16
	VEOR V1.B16, V1.B16, V1.B16
	VEOR V2.B16, V2.B16, V2.B16
	VEOR V3.B16, V3.B16, V3.B16
	VEOR V4.B16, V4.B16, V4.B16
	VEOR V5.B16, V5.B16, V5.B16
	VEOR V6.B16, V6.B16, V6.B16
	VEOR V7.B16, V7.B16, V7.B16

	CMP  $32, R2
	BLT  usdot_tail16
usdot_loop32:
	VLD1.P 32(R0), [V8.B16, V9.B16]
	VLD1.P 32(R1), [V10.B16, V11.B16]
	VLD1.P 32(R4), [V12.B16, V13.B16]
	VLD1.P 32(R5), [V14.B16, V15.B16]
	VLD1.P 32(R6), [V16.B16, V17.B16]
	USDOT(0, 8, 10)
	USDOT(4, 9, 11)
	USDOT(1, 8, 12)
	USDOT(5, 9, 13)
	USDOT(2, 8, 14)
	USDOT(6, 9, 15)
	USDOT(3, 8, 16)
	USDOT(7, 9, 17)
	SUB  $32, R2, R2
	CMP  $32, R2
	BGE  usdot_loop32

usdot_tail16:
	CBZ  R2, usdot_done
	VLD1.P 16(R0), [V8.B16]
	VLD1.P 16(R1), [V10.B16]
	VLD1.P 16(R4), [V12.B16]
	VLD1.P 16(R5), [V14.B16]
	VLD1.P 16(R6), [V16.B16]
	USDOT(0, 8, 10)
	USDOT(1, 8, 12)
	USDOT(2, 8, 14)
	USDOT(3, 8, 16)

usdot_done:
	VADD  V4.S4, V0.S4, V0.S4
	VADD  V5.S4, V1.S4, V1.S4
	VADD  V6.S4, V2.S4, V2.S4
	VADD  V7.S4, V3.S4, V3.S4
	VADDP V1.S4, V0.S4, V0.S4
	VADDP V3.S4, V2.S4, V2.S4
	VADDP V2.S4, V0.S4, V0.S4
	VST1  [V0.S4], (R3)
	RET

// func gemm4x4usdot(a *uint8, b *int8, k int, out *[16]int32)
// Computes out[r*4+c] = Σ_i uint8(a[r*k+i]) * int8(b[c*k+i]) for r < 4, c < 4,
// with k > 0 a multiple of 16, using ARMv8.6 USDOT unrolled 32 bytes per step.
TEXT ·gemm4x4usdot(SB), NOSPLIT, $0-32
	MOVD a+0(FP), R0
	MOVD b+8(FP), R4
	MOVD k+16(FP), R8
	MOVD out+24(FP), R9

	ADD R8, R0, R1
	ADD R8, R1, R2
	ADD R8, R2, R3

	ADD R8, R4, R5
	ADD R8, R5, R6
	ADD R8, R6, R7

	VEOR V0.B16, V0.B16, V0.B16
	VEOR V1.B16, V1.B16, V1.B16
	VEOR V2.B16, V2.B16, V2.B16
	VEOR V3.B16, V3.B16, V3.B16
	VEOR V4.B16, V4.B16, V4.B16
	VEOR V5.B16, V5.B16, V5.B16
	VEOR V6.B16, V6.B16, V6.B16
	VEOR V7.B16, V7.B16, V7.B16
	VEOR V8.B16, V8.B16, V8.B16
	VEOR V9.B16, V9.B16, V9.B16
	VEOR V10.B16, V10.B16, V10.B16
	VEOR V11.B16, V11.B16, V11.B16
	VEOR V12.B16, V12.B16, V12.B16
	VEOR V13.B16, V13.B16, V13.B16
	VEOR V14.B16, V14.B16, V14.B16
	VEOR V15.B16, V15.B16, V15.B16

	CMP $32, R8
	BLT usdot4x4_tail16
usdot4x4_loop32:
	VLD1.P 32(R0), [V16.B16, V17.B16]
	VLD1.P 32(R1), [V18.B16, V19.B16]
	VLD1.P 32(R2), [V20.B16, V21.B16]
	VLD1.P 32(R3), [V22.B16, V23.B16]
	VLD1.P 32(R4), [V24.B16, V25.B16]
	VLD1.P 32(R5), [V26.B16, V27.B16]
	VLD1.P 32(R6), [V28.B16, V29.B16]
	VLD1.P 32(R7), [V30.B16, V31.B16]

	USDOT(0, 16, 24)
	USDOT(1, 16, 26)
	USDOT(2, 16, 28)
	USDOT(3, 16, 30)
	USDOT(4, 18, 24)
	USDOT(5, 18, 26)
	USDOT(6, 18, 28)
	USDOT(7, 18, 30)
	USDOT(8, 20, 24)
	USDOT(9, 20, 26)
	USDOT(10, 20, 28)
	USDOT(11, 20, 30)
	USDOT(12, 22, 24)
	USDOT(13, 22, 26)
	USDOT(14, 22, 28)
	USDOT(15, 22, 30)

	USDOT(0, 17, 25)
	USDOT(1, 17, 27)
	USDOT(2, 17, 29)
	USDOT(3, 17, 31)
	USDOT(4, 19, 25)
	USDOT(5, 19, 27)
	USDOT(6, 19, 29)
	USDOT(7, 19, 31)
	USDOT(8, 21, 25)
	USDOT(9, 21, 27)
	USDOT(10, 21, 29)
	USDOT(11, 21, 31)
	USDOT(12, 23, 25)
	USDOT(13, 23, 27)
	USDOT(14, 23, 29)
	USDOT(15, 23, 31)

	SUB $32, R8, R8
	CMP $32, R8
	BGE usdot4x4_loop32

usdot4x4_tail16:
	CBZ R8, usdot4x4_done
	VLD1.P 16(R0), [V16.B16]
	VLD1.P 16(R1), [V17.B16]
	VLD1.P 16(R2), [V18.B16]
	VLD1.P 16(R3), [V19.B16]
	VLD1.P 16(R4), [V20.B16]
	VLD1.P 16(R5), [V21.B16]
	VLD1.P 16(R6), [V22.B16]
	VLD1.P 16(R7), [V23.B16]

	USDOT(0, 16, 20)
	USDOT(1, 16, 21)
	USDOT(2, 16, 22)
	USDOT(3, 16, 23)
	USDOT(4, 17, 20)
	USDOT(5, 17, 21)
	USDOT(6, 17, 22)
	USDOT(7, 17, 23)
	USDOT(8, 18, 20)
	USDOT(9, 18, 21)
	USDOT(10, 18, 22)
	USDOT(11, 18, 23)
	USDOT(12, 19, 20)
	USDOT(13, 19, 21)
	USDOT(14, 19, 22)
	USDOT(15, 19, 23)

usdot4x4_done:
	VADDP V1.S4, V0.S4, V0.S4
	VADDP V3.S4, V2.S4, V2.S4
	VADDP V2.S4, V0.S4, V0.S4

	VADDP V5.S4, V4.S4, V4.S4
	VADDP V7.S4, V6.S4, V6.S4
	VADDP V6.S4, V4.S4, V4.S4

	VADDP V9.S4, V8.S4, V8.S4
	VADDP V11.S4, V10.S4, V10.S4
	VADDP V10.S4, V8.S4, V8.S4

	VADDP V13.S4, V12.S4, V12.S4
	VADDP V15.S4, V14.S4, V14.S4
	VADDP V14.S4, V12.S4, V12.S4

	VST1.P [V0.S4], 16(R9)
	VST1.P [V4.S4], 16(R9)
	VST1.P [V8.S4], 16(R9)
	VST1.P [V12.S4], 16(R9)
	RET

// func gemm4x4sdot(a, b *int8, k int, out *[16]int32)
// Computes out[r*4+c] = Σ_i a[r*k+i] * b[c*k+i] for r < 4, c < 4,
// with k > 0 a multiple of 16, using ARMv8.2 SDOT unrolled 32 bytes per step.
TEXT ·gemm4x4sdot(SB), NOSPLIT, $0-32
	MOVD a+0(FP), R0
	MOVD b+8(FP), R4
	MOVD k+16(FP), R8
	MOVD out+24(FP), R9

	ADD R8, R0, R1
	ADD R8, R1, R2
	ADD R8, R2, R3

	ADD R8, R4, R5
	ADD R8, R5, R6
	ADD R8, R6, R7

	// 16 int32 accumulators: V(r*4 + c)
	VEOR V0.B16, V0.B16, V0.B16
	VEOR V1.B16, V1.B16, V1.B16
	VEOR V2.B16, V2.B16, V2.B16
	VEOR V3.B16, V3.B16, V3.B16
	VEOR V4.B16, V4.B16, V4.B16
	VEOR V5.B16, V5.B16, V5.B16
	VEOR V6.B16, V6.B16, V6.B16
	VEOR V7.B16, V7.B16, V7.B16
	VEOR V8.B16, V8.B16, V8.B16
	VEOR V9.B16, V9.B16, V9.B16
	VEOR V10.B16, V10.B16, V10.B16
	VEOR V11.B16, V11.B16, V11.B16
	VEOR V12.B16, V12.B16, V12.B16
	VEOR V13.B16, V13.B16, V13.B16
	VEOR V14.B16, V14.B16, V14.B16
	VEOR V15.B16, V15.B16, V15.B16

	CMP $32, R8
	BLT sdot4x4_tail16
sdot4x4_loop32:
	VLD1.P 32(R0), [V16.B16, V17.B16]
	VLD1.P 32(R1), [V18.B16, V19.B16]
	VLD1.P 32(R2), [V20.B16, V21.B16]
	VLD1.P 32(R3), [V22.B16, V23.B16]
	VLD1.P 32(R4), [V24.B16, V25.B16]
	VLD1.P 32(R5), [V26.B16, V27.B16]
	VLD1.P 32(R6), [V28.B16, V29.B16]
	VLD1.P 32(R7), [V30.B16, V31.B16]

	SDOT(0, 16, 24)
	SDOT(1, 16, 26)
	SDOT(2, 16, 28)
	SDOT(3, 16, 30)
	SDOT(4, 18, 24)
	SDOT(5, 18, 26)
	SDOT(6, 18, 28)
	SDOT(7, 18, 30)
	SDOT(8, 20, 24)
	SDOT(9, 20, 26)
	SDOT(10, 20, 28)
	SDOT(11, 20, 30)
	SDOT(12, 22, 24)
	SDOT(13, 22, 26)
	SDOT(14, 22, 28)
	SDOT(15, 22, 30)

	SDOT(0, 17, 25)
	SDOT(1, 17, 27)
	SDOT(2, 17, 29)
	SDOT(3, 17, 31)
	SDOT(4, 19, 25)
	SDOT(5, 19, 27)
	SDOT(6, 19, 29)
	SDOT(7, 19, 31)
	SDOT(8, 21, 25)
	SDOT(9, 21, 27)
	SDOT(10, 21, 29)
	SDOT(11, 21, 31)
	SDOT(12, 23, 25)
	SDOT(13, 23, 27)
	SDOT(14, 23, 29)
	SDOT(15, 23, 31)

	SUB $32, R8, R8
	CMP $32, R8
	BGE sdot4x4_loop32

sdot4x4_tail16:
	CBZ R8, sdot4x4_done
	VLD1.P 16(R0), [V16.B16]
	VLD1.P 16(R1), [V17.B16]
	VLD1.P 16(R2), [V18.B16]
	VLD1.P 16(R3), [V19.B16]
	VLD1.P 16(R4), [V20.B16]
	VLD1.P 16(R5), [V21.B16]
	VLD1.P 16(R6), [V22.B16]
	VLD1.P 16(R7), [V23.B16]

	SDOT(0, 16, 20)
	SDOT(1, 16, 21)
	SDOT(2, 16, 22)
	SDOT(3, 16, 23)
	SDOT(4, 17, 20)
	SDOT(5, 17, 21)
	SDOT(6, 17, 22)
	SDOT(7, 17, 23)
	SDOT(8, 18, 20)
	SDOT(9, 18, 21)
	SDOT(10, 18, 22)
	SDOT(11, 18, 23)
	SDOT(12, 19, 20)
	SDOT(13, 19, 21)
	SDOT(14, 19, 22)
	SDOT(15, 19, 23)

sdot4x4_done:
	// Horizontal pairwise reduction: each row's 4 vectors collapse to 1 vector.
	VADDP V1.S4, V0.S4, V0.S4
	VADDP V3.S4, V2.S4, V2.S4
	VADDP V2.S4, V0.S4, V0.S4

	VADDP V5.S4, V4.S4, V4.S4
	VADDP V7.S4, V6.S4, V6.S4
	VADDP V6.S4, V4.S4, V4.S4

	VADDP V9.S4, V8.S4, V8.S4
	VADDP V11.S4, V10.S4, V10.S4
	VADDP V10.S4, V8.S4, V8.S4

	VADDP V13.S4, V12.S4, V12.S4
	VADDP V15.S4, V14.S4, V14.S4
	VADDP V14.S4, V12.S4, V12.S4

	VST1.P [V0.S4], 16(R9)
	VST1.P [V4.S4], 16(R9)
	VST1.P [V8.S4], 16(R9)
	VST1.P [V12.S4], 16(R9)
	RET

// func dot4sdot(a, b *int8, k int, out *[4]int32)
// out[j] = Σ a[i]*b[j*k+i] for i < k, k > 0 a multiple of 16, with SDOT.
TEXT ·dot4sdot(SB), NOSPLIT, $0-32
	MOVD a+0(FP), R0
	MOVD b+8(FP), R1
	MOVD k+16(FP), R2
	MOVD out+24(FP), R3
	ADD  R2, R1, R4
	ADD  R2, R4, R5
	ADD  R2, R5, R6
	VEOR V0.B16, V0.B16, V0.B16
	VEOR V1.B16, V1.B16, V1.B16
	VEOR V2.B16, V2.B16, V2.B16
	VEOR V3.B16, V3.B16, V3.B16
	VEOR V4.B16, V4.B16, V4.B16
	VEOR V5.B16, V5.B16, V5.B16
	VEOR V6.B16, V6.B16, V6.B16
	VEOR V7.B16, V7.B16, V7.B16

	CMP  $32, R2
	BLT  sdot_tail16
sdot_loop32:
	VLD1.P 32(R0), [V8.B16, V9.B16]
	VLD1.P 32(R1), [V10.B16, V11.B16]
	VLD1.P 32(R4), [V12.B16, V13.B16]
	VLD1.P 32(R5), [V14.B16, V15.B16]
	VLD1.P 32(R6), [V16.B16, V17.B16]
	SDOT(0, 8, 10)
	SDOT(4, 9, 11)
	SDOT(1, 8, 12)
	SDOT(5, 9, 13)
	SDOT(2, 8, 14)
	SDOT(6, 9, 15)
	SDOT(3, 8, 16)
	SDOT(7, 9, 17)
	SUB  $32, R2, R2
	CMP  $32, R2
	BGE  sdot_loop32

sdot_tail16:
	CBZ  R2, sdot_done
	VLD1.P 16(R0), [V8.B16]
	VLD1.P 16(R1), [V10.B16]
	VLD1.P 16(R4), [V12.B16]
	VLD1.P 16(R5), [V14.B16]
	VLD1.P 16(R6), [V16.B16]
	SDOT(0, 8, 10)
	SDOT(1, 8, 12)
	SDOT(2, 8, 14)
	SDOT(3, 8, 16)

sdot_done:
	VADD  V4.S4, V0.S4, V0.S4
	VADD  V5.S4, V1.S4, V1.S4
	VADD  V6.S4, V2.S4, V2.S4
	VADD  V7.S4, V3.S4, V3.S4
	VADDP V1.S4, V0.S4, V0.S4
	VADDP V3.S4, V2.S4, V2.S4
	VADDP V2.S4, V0.S4, V0.S4
	VST1  [V0.S4], (R3)
	RET

// func scoresT(q, kt *float32, np int, out *float32)
// out[u] = Σ q[i]*kt[i*np+u] for i < 32, u < np, np a multiple of 16.
TEXT ·scoresT(SB), NOSPLIT, $0-32
	MOVD q+0(FP), R0
	MOVD kt+8(FP), R1
	MOVD np+16(FP), R2
	MOVD out+24(FP), R3
	LSL  $2, R2, R4 // a row of kt in bytes
	CBZ  R2, tdone
tblock:
	VEOR V0.B16, V0.B16, V0.B16
	VEOR V1.B16, V1.B16, V1.B16
	VEOR V2.B16, V2.B16, V2.B16
	VEOR V3.B16, V3.B16, V3.B16
	MOVD R0, R5
	MOVD R1, R6
	MOVD $32, R7
trow:
	VLD1R.P 4(R5), [V16.S4]
	VLD1    (R6), [V8.S4, V9.S4, V10.S4, V11.S4]
	ADD     R4, R6, R6
	VFMLA   V16.S4, V8.S4, V0.S4
	VFMLA   V16.S4, V9.S4, V1.S4
	VFMLA   V16.S4, V10.S4, V2.S4
	VFMLA   V16.S4, V11.S4, V3.S4
	SUB     $1, R7
	CBNZ    R7, trow
	VST1.P  [V0.S4, V1.S4, V2.S4, V3.S4], 64(R3)
	ADD     $64, R1
	SUB     $16, R2
	CBNZ    R2, tblock
tdone:
	RET

// func mix32(c, p, v *float32, n int)
// c[i] += Σ p[u]*v[u*32+i] for u < n, i < 32.
TEXT ·mix32(SB), NOSPLIT, $0-32
	MOVD  c+0(FP), R0
	MOVD  p+8(FP), R1
	MOVD  v+16(FP), R2
	MOVD  n+24(FP), R3
	VLD1  (R0), [V0.S4, V1.S4, V2.S4, V3.S4]
	ADD   $64, R0, R4
	VLD1  (R4), [V4.S4, V5.S4, V6.S4, V7.S4]
	CBZ   R3, mdone
mloop:
	VLD1R.P 4(R1), [V16.S4]
	VLD1.P 64(R2), [V8.S4, V9.S4, V10.S4, V11.S4]
	VLD1.P 64(R2), [V12.S4, V13.S4, V14.S4, V15.S4]
	VFMLA V16.S4, V8.S4, V0.S4
	VFMLA V16.S4, V9.S4, V1.S4
	VFMLA V16.S4, V10.S4, V2.S4
	VFMLA V16.S4, V11.S4, V3.S4
	VFMLA V16.S4, V12.S4, V4.S4
	VFMLA V16.S4, V13.S4, V5.S4
	VFMLA V16.S4, V14.S4, V6.S4
	VFMLA V16.S4, V15.S4, V7.S4
	SUB   $1, R3
	CBNZ  R3, mloop
mdone:
	VST1  [V0.S4, V1.S4, V2.S4, V3.S4], (R0)
	VST1  [V4.S4, V5.S4, V6.S4, V7.S4], (R4)
	RET

// func scores4T(q, kt *float32, np int, out *float32)
// Computes out[r*np+u] = Σ_i q[r*32+i]*kt[i*np+u] for r < 4, i < 32, u < np,
// np > 0 a multiple of 16, reading each kt tile once across all 4 query rows.
TEXT ·scores4T(SB), NOSPLIT, $0-32
	MOVD q+0(FP), R0
	MOVD kt+8(FP), R1
	MOVD np+16(FP), R2
	MOVD out+24(FP), R3
	CBZ  R2, s4_done

	ADD  $128, R0, R8
	ADD  $256, R0, R9
	ADD  $384, R0, R10
	LSL  $2, R2, R4 // row stride in bytes (np * 4)
	ADD  R4, R3, R11
	ADD  R4, R11, R12
	ADD  R4, R12, R13

s4_block:
	VEOR V0.B16, V0.B16, V0.B16
	VEOR V1.B16, V1.B16, V1.B16
	VEOR V2.B16, V2.B16, V2.B16
	VEOR V3.B16, V3.B16, V3.B16
	VEOR V4.B16, V4.B16, V4.B16
	VEOR V5.B16, V5.B16, V5.B16
	VEOR V6.B16, V6.B16, V6.B16
	VEOR V7.B16, V7.B16, V7.B16
	VEOR V8.B16, V8.B16, V8.B16
	VEOR V9.B16, V9.B16, V9.B16
	VEOR V10.B16, V10.B16, V10.B16
	VEOR V11.B16, V11.B16, V11.B16
	VEOR V12.B16, V12.B16, V12.B16
	VEOR V13.B16, V13.B16, V13.B16
	VEOR V14.B16, V14.B16, V14.B16
	VEOR V15.B16, V15.B16, V15.B16

	MOVD R0, R5
	MOVD R8, R14
	MOVD R9, R15
	MOVD R10, R16
	MOVD R1, R6
	MOVD $32, R7

s4_dim:
	VLD1    (R6), [V16.S4, V17.S4, V18.S4, V19.S4]
	ADD     R4, R6, R6
	VLD1R.P 4(R5), [V20.S4]
	VLD1R.P 4(R14), [V21.S4]
	VLD1R.P 4(R15), [V22.S4]
	VLD1R.P 4(R16), [V23.S4]

	VFMLA V20.S4, V16.S4, V0.S4
	VFMLA V20.S4, V17.S4, V1.S4
	VFMLA V20.S4, V18.S4, V2.S4
	VFMLA V20.S4, V19.S4, V3.S4

	VFMLA V21.S4, V16.S4, V4.S4
	VFMLA V21.S4, V17.S4, V5.S4
	VFMLA V21.S4, V18.S4, V6.S4
	VFMLA V21.S4, V19.S4, V7.S4

	VFMLA V22.S4, V16.S4, V8.S4
	VFMLA V22.S4, V17.S4, V9.S4
	VFMLA V22.S4, V18.S4, V10.S4
	VFMLA V22.S4, V19.S4, V11.S4

	VFMLA V23.S4, V16.S4, V12.S4
	VFMLA V23.S4, V17.S4, V13.S4
	VFMLA V23.S4, V18.S4, V14.S4
	VFMLA V23.S4, V19.S4, V15.S4

	SUB  $1, R7, R7
	CBNZ R7, s4_dim

	VST1.P [V0.S4, V1.S4, V2.S4, V3.S4], 64(R3)
	VST1.P [V4.S4, V5.S4, V6.S4, V7.S4], 64(R11)
	VST1.P [V8.S4, V9.S4, V10.S4, V11.S4], 64(R12)
	VST1.P [V12.S4, V13.S4, V14.S4, V15.S4], 64(R13)
	ADD    $64, R1, R1
	SUB    $16, R2, R2
	CBNZ   R2, s4_block

s4_done:
	RET

// func mix2(c, p0, p1, v *float32, n int)
// c[0][i] += Σ p0[u]*v[u*32+i], c[1][i] += Σ p1[u]*v[u*32+i] for u < n, i < 32.
TEXT ·mix2(SB), NOSPLIT, $0-40
	MOVD c+0(FP), R0
	MOVD p0+8(FP), R1
	MOVD p1+16(FP), R2
	MOVD v+24(FP), R3
	MOVD n+32(FP), R7

	ADD  $64, R0, R4
	ADD  $128, R0, R5
	ADD  $192, R0, R6
	VLD1 (R0), [V0.S4, V1.S4, V2.S4, V3.S4]
	VLD1 (R4), [V4.S4, V5.S4, V6.S4, V7.S4]
	VLD1 (R5), [V8.S4, V9.S4, V10.S4, V11.S4]
	VLD1 (R6), [V12.S4, V13.S4, V14.S4, V15.S4]
	CBZ  R7, m2_done

m2_loop:
	VLD1R.P 4(R1), [V24.S4]
	VLD1R.P 4(R2), [V25.S4]
	VLD1.P  64(R3), [V16.S4, V17.S4, V18.S4, V19.S4]
	VLD1.P  64(R3), [V20.S4, V21.S4, V22.S4, V23.S4]

	VFMLA V24.S4, V16.S4, V0.S4
	VFMLA V24.S4, V17.S4, V1.S4
	VFMLA V24.S4, V18.S4, V2.S4
	VFMLA V24.S4, V19.S4, V3.S4
	VFMLA V24.S4, V20.S4, V4.S4
	VFMLA V24.S4, V21.S4, V5.S4
	VFMLA V24.S4, V22.S4, V6.S4
	VFMLA V24.S4, V23.S4, V7.S4

	VFMLA V25.S4, V16.S4, V8.S4
	VFMLA V25.S4, V17.S4, V9.S4
	VFMLA V25.S4, V18.S4, V10.S4
	VFMLA V25.S4, V19.S4, V11.S4
	VFMLA V25.S4, V20.S4, V12.S4
	VFMLA V25.S4, V21.S4, V13.S4
	VFMLA V25.S4, V22.S4, V14.S4
	VFMLA V25.S4, V23.S4, V15.S4

	SUB  $1, R7, R7
	CBNZ R7, m2_loop

m2_done:
	VST1 [V0.S4, V1.S4, V2.S4, V3.S4], (R0)
	VST1 [V4.S4, V5.S4, V6.S4, V7.S4], (R4)
	VST1 [V8.S4, V9.S4, V10.S4, V11.S4], (R5)
	VST1 [V12.S4, V13.S4, V14.S4, V15.S4], (R6)
	RET

// Float32 constants for 4-wide NEON Cephes expf (for x <= 0) and A&S 7.1.26 GELU.
DATA mathConst<>+0(SB)/4,  $-87.3                // 0:  expMin
DATA mathConst<>+4(SB)/4,  $1.44269504088896341  // 4:  log2e
DATA mathConst<>+8(SB)/4,  $0.5                  // 8:  half
DATA mathConst<>+12(SB)/4, $0.693359375          // 12: ln2Hi
DATA mathConst<>+16(SB)/4, $2.12194440e-4        // 16: -ln2Lo (added via VFMLA)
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

// func maxF32NEON(p *float32, n int) float32
// Returns max(p[:n]) for n >= 4.
TEXT ·maxF32NEON(SB), NOSPLIT, $0-20
	MOVD p+0(FP), R0
	MOVD n+8(FP), R1
	VLD1.P 16(R0), [V0.S4]
	SUB  $4, R1, R1
max_loop4:
	CMP  $4, R1
	BLT  max_reduce
	VLD1.P 16(R0), [V1.S4]
	VFMAX V1.S4, V0.S4, V0.S4
	SUB  $4, R1, R1
	B    max_loop4
max_reduce:
	VFMAXV V0.S4, V0
	CBZ  R1, max_done
max_tail:
	FMOVS (R0), F1
	ADD   $4, R0, R0
	FMAXS F1, F0, F0
	SUB   $1, R1, R1
	CBNZ  R1, max_tail
max_done:
	FMOVS F0, ret+16(FP)
	RET

// func expfSubMaxNEON(p *float32, n4 int, mx float32)
// For i < n4 (multiple of 4), sets p[i] = expf(p[i] - mx) (x <= 0), matching
// Go arm64 compiler's FMA contraction of scalar expf bit-for-bit.
TEXT ·expfSubMaxNEON(SB), NOSPLIT, $0-20
	MOVD  p+0(FP), R0
	MOVD  n4+8(FP), R1
	FMOVS mx+16(FP), F16
	VDUP  V16.S[0], V16.S4
	MOVD  $mathConst<>(SB), R2
	VLD1R.P 4(R2), [V17.S4] // expMin = -87.3
	VLD1R.P 4(R2), [V18.S4] // log2e
	VLD1R.P 4(R2), [V19.S4] // 0.5
	VLD1R.P 4(R2), [V20.S4] // ln2Hi
	VLD1R.P 4(R2), [V21.S4] // -ln2Lo
	VLD1R.P 4(R2), [V22.S4] // c5
	VLD1R.P 4(R2), [V23.S4] // c4
	VLD1R.P 4(R2), [V24.S4] // c3
	VLD1R.P 4(R2), [V25.S4] // c2
	VLD1R.P 4(R2), [V26.S4] // c1
	VLD1R.P 4(R2), [V27.S4] // c0
	VLD1R.P 4(R2), [V28.S4] // 1.0
	CBZ   R1, exp_done

exp_loop:
	VLD1   (R0), [V0.S4]
	VFSUB  V16.S4, V0.S4, V0.S4   // x = s - mx (<= 0)
	VFCMGE V17.S4, V0.S4, V6.S4   // mask = (x >= -87.3)
	VFMAX  V17.S4, V0.S4, V0.S4   // clamp x >= -87.3

	// n = floor(fma(x, log2e, 0.5))
	VMOV    V19.B16, V1.B16
	VFMLA   V18.S4, V0.S4, V1.S4
	VFRINTM V1.S4, V1.S4

	// x = fma(-n, ln2Hi, x); x = fma(n, -ln2Lo, x)
	VFMLS V20.S4, V1.S4, V0.S4
	VFMLA V21.S4, V1.S4, V0.S4

	// Horner: y = (((((c5*x + c4)*x + c3)*x + c2)*x + c1)*x + c0)
	VFMUL V0.S4, V0.S4, V2.S4     // z = x*x
	VMOV  V23.B16, V3.B16
	VFMLA V22.S4, V0.S4, V3.S4
	VMOV  V24.B16, V4.B16
	VFMLA V3.S4, V0.S4, V4.S4
	VMOV  V25.B16, V3.B16
	VFMLA V4.S4, V0.S4, V3.S4
	VMOV  V26.B16, V4.B16
	VFMLA V3.S4, V0.S4, V4.S4
	VMOV  V27.B16, V3.B16
	VFMLA V4.S4, V0.S4, V3.S4

	// y = fma(y, z, x) + 1
	VFMLA V2.S4, V3.S4, V0.S4
	VFADD V28.S4, V0.S4, V4.S4

	// bits(y) += int32(n) << 23; zero out underflowed lanes
	VFCVTZS V1.S4, V1.S4
	VSHL    $23, V1.S4, V1.S4
	VADD    V1.S4, V4.S4, V4.S4
	VAND    V6.B16, V4.B16, V4.B16

	VST1.P [V4.S4], 16(R0)
	SUB    $4, R1, R1
	CBNZ   R1, exp_loop

exp_done:
	RET

// func scaleF32NEON(p *float32, n int, inv float32)
// Multiplies p[0:n] by inv in place.
TEXT ·scaleF32NEON(SB), NOSPLIT, $0-20
	MOVD  p+0(FP), R0
	MOVD  n+8(FP), R1
	FMOVS inv+16(FP), F1
	VDUP  V1.S[0], V1.S4
scale_loop4:
	CMP   $4, R1
	BLT   scale_tail
	VLD1  (R0), [V0.S4]
	VFMUL V1.S4, V0.S4, V0.S4
	VST1.P [V0.S4], 16(R0)
	SUB   $4, R1, R1
	B     scale_loop4
scale_tail:
	CBZ   R1, scale_done
scale_loop1:
	FMOVS (R0), F0
	FMULS F1, F0, F0
	FMOVS F0, (R0)
	ADD   $4, R0, R0
	SUB   $1, R1, R1
	CBNZ  R1, scale_loop1
scale_done:
	RET

// func geluSmoothNEON(x, bias, smooth *float32, n4 int)
// For i < n4 (multiple of 4): x[i] = gelu(x[i] + bias[i]) * smooth[i].
TEXT ·geluSmoothNEON(SB), NOSPLIT, $0-32
	MOVD x+0(FP), R0
	MOVD bias+8(FP), R1
	MOVD smooth+16(FP), R2
	MOVD n4+24(FP), R3
	CBZ  R3, gelu_done

	MOVD    $mathConst<>(SB), R4
	VLD1R.P 4(R4), [V16.S4] // expMin = -87.3
	VLD1R.P 4(R4), [V17.S4] // log2e
	VLD1R.P 4(R4), [V18.S4] // 0.5
	VLD1R.P 4(R4), [V19.S4] // ln2Hi
	VLD1R.P 4(R4), [V20.S4] // -ln2Lo
	VLD1R.P 4(R4), [V21.S4] // c5
	VLD1R.P 4(R4), [V22.S4] // c4
	VLD1R.P 4(R4), [V23.S4] // c3
	VLD1R.P 4(R4), [V24.S4] // c2
	VLD1R.P 4(R4), [V25.S4] // c1
	VLD1R.P 4(R4), [V26.S4] // c0
	VLD1R.P 4(R4), [V27.S4] // 1.0
	VLD1R.P 4(R4), [V28.S4] // invSqrt2
	VLD1R.P 4(R4), [V29.S4] // erfP
	VLD1.P  16(R4), [V31.S4] // [erfA5, erfA4, erfA3, erfA2]
	VLD1R.P 4(R4), [V14.S4] // erfA1
	VLD1R.P 4(R4), [V30.S4] // signMask = 0x80000000

gelu_loop:
	VLD1   (R0), [V0.S4]
	VLD1.P 16(R1), [V1.S4]
	VFADD  V1.S4, V0.S4, V0.S4      // v = x + bias
	VFMUL  V28.S4, V0.S4, V1.S4     // z = v * invSqrt2
	VAND   V30.B16, V1.B16, V12.B16 // sign(z)
	VFABS  V1.S4, V2.S4             // a = |z|

	// t = 1 / fma(0.3275911, a, 1.0)
	VMOV  V27.B16, V3.B16
	VFMLA V29.S4, V2.S4, V3.S4
	VFDIV V3.S4, V27.S4, V3.S4      // V3 = t

	// expf(-a*a)
	VFMUL  V2.S4, V2.S4, V4.S4      // a*a
	VFNEG  V4.S4, V4.S4             // ex = -a*a (<= 0)
	VFCMGE V16.S4, V4.S4, V13.S4    // mask = (ex >= -87.3)
	VFMAX  V16.S4, V4.S4, V4.S4

	VMOV    V18.B16, V5.B16
	VFMLA   V17.S4, V4.S4, V5.S4
	VFRINTM V5.S4, V5.S4            // n
	VFMLS   V19.S4, V5.S4, V4.S4
	VFMLA   V20.S4, V5.S4, V4.S4    // reduced x

	VFMUL V4.S4, V4.S4, V6.S4       // x^2
	VMOV  V22.B16, V7.B16
	VFMLA V21.S4, V4.S4, V7.S4
	VMOV  V23.B16, V8.B16
	VFMLA V7.S4, V4.S4, V8.S4
	VMOV  V24.B16, V7.B16
	VFMLA V8.S4, V4.S4, V7.S4
	VMOV  V25.B16, V8.B16
	VFMLA V7.S4, V4.S4, V8.S4
	VMOV  V26.B16, V7.B16
	VFMLA V8.S4, V4.S4, V7.S4

	// y = fma(y, z, x) + 1
	VFMLA   V6.S4, V7.S4, V4.S4
	VFADD   V27.S4, V4.S4, V8.S4
	VFCVTZS V5.S4, V5.S4
	VSHL    $23, V5.S4, V5.S4
	VADD    V5.S4, V8.S4, V8.S4
	VAND    V13.B16, V8.B16, V8.B16 // V8 = expf(-a*a)

	// A&S 7.1.26 polynomial in t (V3):
	// p = ((((a5*t + a4)*t + a3)*t + a2)*t + a1) * t
	VDUP  V31.S[0], V9.S4  // a5
	VDUP  V31.S[1], V10.S4 // a4
	VFMLA V9.S4, V3.S4, V10.S4
	VDUP  V31.S[2], V9.S4  // a3
	VFMLA V10.S4, V3.S4, V9.S4
	VDUP  V31.S[3], V10.S4 // a2
	VFMLA V9.S4, V3.S4, V10.S4
	VMOV  V14.B16, V9.B16  // a1
	VFMLA V10.S4, V3.S4, V9.S4
	VFMUL V3.S4, V9.S4, V9.S4 // p * t

	// e = fma(-(p*t), expf(-a*a), 1.0); apply sign(z)
	VMOV  V27.B16, V10.B16
	VFMLS V9.S4, V8.S4, V10.S4
	VEOR  V12.B16, V10.B16, V10.B16

	// out = 0.5 * v * (1 + e) * smooth
	VFADD  V27.S4, V10.S4, V10.S4
	VFMUL  V18.S4, V0.S4, V0.S4
	VFMUL  V10.S4, V0.S4, V0.S4
	VLD1.P 16(R2), [V11.S4]
	VFMUL  V11.S4, V0.S4, V0.S4
	VST1.P [V0.S4], 16(R0)

	SUB  $4, R3, R3
	CBNZ R3, gelu_loop
gelu_done:
	RET

// func minMaxF32NEON(x *float32, n4 int) (lo, hi float32)
// Returns min(0, min(x[:n4])) and max(0, max(x[:n4])) for n4 a multiple of 4.
TEXT ·minMaxF32NEON(SB), NOSPLIT, $0-24
	MOVD x+0(FP), R0
	MOVD n4+8(FP), R1
	VEOR V0.B16, V0.B16, V0.B16
	VEOR V1.B16, V1.B16, V1.B16
	VEOR V2.B16, V2.B16, V2.B16
	VEOR V3.B16, V3.B16, V3.B16
	VEOR V4.B16, V4.B16, V4.B16
	VEOR V5.B16, V5.B16, V5.B16
	VEOR V6.B16, V6.B16, V6.B16
	VEOR V7.B16, V7.B16, V7.B16

	CMP $16, R1
	BLT mm_loop4_check
mm_loop16:
	VLD1.P 64(R0), [V8.S4, V9.S4, V10.S4, V11.S4]
	FMINNM_S4(0, 0, 8)
	FMINNM_S4(1, 1, 9)
	FMINNM_S4(2, 2, 10)
	FMINNM_S4(3, 3, 11)
	FMAXNM_S4(4, 4, 8)
	FMAXNM_S4(5, 5, 9)
	FMAXNM_S4(6, 6, 10)
	FMAXNM_S4(7, 7, 11)
	SUB $16, R1, R1
	CMP $16, R1
	BGE mm_loop16

mm_loop4_check:
	CBZ R1, mm_reduce
mm_loop4:
	VLD1.P 16(R0), [V8.S4]
	FMINNM_S4(0, 0, 8)
	FMAXNM_S4(4, 4, 8)
	SUB  $4, R1, R1
	CBNZ R1, mm_loop4

mm_reduce:
	FMINNM_S4(0, 0, 1)
	FMINNM_S4(2, 2, 3)
	FMINNM_S4(0, 0, 2)
	FMINNMV_S4(0, 0)

	FMAXNM_S4(4, 4, 5)
	FMAXNM_S4(6, 6, 7)
	FMAXNM_S4(4, 4, 6)
	FMAXNMV_S4(4, 4)

	FMOVS F0, lo+16(FP)
	FMOVS F4, hi+20(FP)
	RET

// func quantRowNEON(x *float32, n16 int, scale float32, zp int32, q *uint8, s *int8) int32
// Quantizes n16 (multiple of 16) float32 values with exact v/scale + ties-to-even + zp,
// clamps to [0, 255], writes q (and s = q^0x80 when s != nil), and returns Σ q[i].
TEXT ·quantRowNEON(SB), NOSPLIT, $0-44
	MOVD  x+0(FP), R0
	MOVD  n16+8(FP), R1
	FMOVS scale+16(FP), F20
	VDUP  V20.S[0], V20.S4
	MOVW  zp+20(FP), R9
	VDUP  R9, V21.S4
	MOVD  q+24(FP), R4
	MOVD  s+32(FP), R5

	VEOR  V22.B16, V22.B16, V22.B16 // 0
	MOVD  $255, R10
	VDUP  R10, V23.S4               // 255
	MOVD  $0x80808080, R11
	VDUP  R11, V24.S4               // 0x80 per byte for q - 128
	VEOR  V25.B16, V25.B16, V25.B16 // sum acc 0
	VEOR  V26.B16, V26.B16, V26.B16 // sum acc 1
	CBZ   R1, qr_done

qr_loop:
	VLD1.P 64(R0), [V0.S4, V1.S4, V2.S4, V3.S4]
	VFDIV  V20.S4, V0.S4, V0.S4
	VFDIV  V20.S4, V1.S4, V1.S4
	VFDIV  V20.S4, V2.S4, V2.S4
	VFDIV  V20.S4, V3.S4, V3.S4
	FCVTNS_S4(0, 0)
	FCVTNS_S4(1, 1)
	FCVTNS_S4(2, 2)
	FCVTNS_S4(3, 3)
	VADD   V21.S4, V0.S4, V0.S4
	VADD   V21.S4, V1.S4, V1.S4
	VADD   V21.S4, V2.S4, V2.S4
	VADD   V21.S4, V3.S4, V3.S4
	SMAX_S4(0, 0, 22)
	SMAX_S4(1, 1, 22)
	SMAX_S4(2, 2, 22)
	SMAX_S4(3, 3, 22)
	SMIN_S4(0, 0, 23)
	SMIN_S4(1, 1, 23)
	SMIN_S4(2, 2, 23)
	SMIN_S4(3, 3, 23)
	VADD   V0.S4, V25.S4, V25.S4
	VADD   V1.S4, V26.S4, V26.S4
	VADD   V2.S4, V25.S4, V25.S4
	VADD   V3.S4, V26.S4, V26.S4

	XTN_4H(4, 0)
	XTN2_8H(4, 1)
	XTN_4H(5, 2)
	XTN2_8H(5, 3)
	XTN_8B(4, 4)
	XTN2_16B(4, 5)
	VST1.P [V4.B16], 16(R4)
	CBZ    R5, qr_next
	VEOR   V24.B16, V4.B16, V6.B16
	VST1.P [V6.B16], 16(R5)

qr_next:
	SUB  $16, R1, R1
	CBNZ R1, qr_loop

qr_done:
	VADD  V26.S4, V25.S4, V25.S4
	ADDV_S4(25, 25)
	FMOVS F25, R8
	MOVW  R8, ret+40(FP)
	RET

// func matmulColsUsdot(p *matmulU8Params)
// Fused column-strip USDOT matmul + exact IEEE-754 NEON dequant + optional bias.
// Processes cols4 strips of 4 columns over rows (1..64) using 5x4, 4x4, 3x4, 2x4,
// and 1x4 micro-tiles so short sequences read each weight column strip only once.
TEXT ·matmulColsUsdot(SB), NOSPLIT, $0-8
	MOVD p+0(FP), R19
	MOVD 8(R19), R20          // bCol = &w[cStart*k]
	MOVD 16(R19), R21         // outCol = &out[rStart*n + cStart]
	MOVD 64(R19), R23         // k (multiple of 16, > 0)
	MOVD 72(R19), R24
	LSL  $2, R24, R24         // outStride = n * 4 bytes
	MOVD 80(R19), R25         // rows (> 0)
	MOVD 88(R19), R22         // cols4 (> 0)
	MOVD $0, R26              // colOff byte offset into zp, wsum, wscale, bias

mc_col_loop:
	MOVD 0(R19), R11          // aCur = &q[rStart*k]
	MOVD R21, R12             // outCur = outCol
	MOVD 24(R19), R13         // xsumCur = &xsum[rStart]
	MOVD R25, R14             // remRows = rows

mc_row_loop:
	CBZ  R14, mc_col_next
	CMP  $5, R14
	BEQ  mc_tile5
	CMP  $4, R14
	BGE  mc_tile4
	CMP  $3, R14
	BEQ  mc_tile3
	CMP  $2, R14
	BEQ  mc_tile2

	// ---- 1x4 tile (remRows == 1) ----
	MOVD R11, R0
	MOVD R20, R4
	ADD  R23, R4, R5
	ADD  R23, R5, R6
	ADD  R23, R6, R7
	MOVD R23, R8

	VEOR V0.B16, V0.B16, V0.B16
	VEOR V1.B16, V1.B16, V1.B16
	VEOR V2.B16, V2.B16, V2.B16
	VEOR V3.B16, V3.B16, V3.B16
	VEOR V4.B16, V4.B16, V4.B16
	VEOR V5.B16, V5.B16, V5.B16
	VEOR V6.B16, V6.B16, V6.B16
	VEOR V7.B16, V7.B16, V7.B16

	CMP  $32, R8
	BLT  mc1_tail16
mc1_loop32:
	VLD1.P 32(R0), [V8.B16, V9.B16]
	VLD1.P 32(R4), [V10.B16, V11.B16]
	VLD1.P 32(R5), [V12.B16, V13.B16]
	VLD1.P 32(R6), [V14.B16, V15.B16]
	VLD1.P 32(R7), [V16.B16, V17.B16]
	USDOT(0, 8, 10)
	USDOT(4, 9, 11)
	USDOT(1, 8, 12)
	USDOT(5, 9, 13)
	USDOT(2, 8, 14)
	USDOT(6, 9, 15)
	USDOT(3, 8, 16)
	USDOT(7, 9, 17)
	SUB  $32, R8, R8
	CMP  $32, R8
	BGE  mc1_loop32
mc1_tail16:
	CBZ  R8, mc1_done
	VLD1.P 16(R0), [V8.B16]
	VLD1.P 16(R4), [V10.B16]
	VLD1.P 16(R5), [V12.B16]
	VLD1.P 16(R6), [V14.B16]
	VLD1.P 16(R7), [V16.B16]
	USDOT(0, 8, 10)
	USDOT(1, 8, 12)
	USDOT(2, 8, 14)
	USDOT(3, 8, 16)
mc1_done:
	VADD  V4.S4, V0.S4, V0.S4
	VADD  V5.S4, V1.S4, V1.S4
	VADD  V6.S4, V2.S4, V2.S4
	VADD  V7.S4, V3.S4, V3.S4
	VADDP V1.S4, V0.S4, V0.S4
	VADDP V3.S4, V2.S4, V2.S4
	VADDP V2.S4, V0.S4, V0.S4

	LOAD_DEQUANT_META
	DEQUANT_ROW(V0, 0)
	CBZ   R16, mc1_store
	ADD   R26, R16, R16
	VLD1  (R16), [V27.S4]
	VFADD V27.S4, V0.S4, V0.S4
mc1_store:
	VST1  [V0.S4], (R12)
	B     mc_col_next

	// ---- 2x4 tile (remRows == 2) ----
mc_tile2:
	MOVD R11, R0
	ADD  R23, R0, R1
	MOVD R20, R4
	ADD  R23, R4, R5
	ADD  R23, R5, R6
	ADD  R23, R6, R7
	MOVD R23, R8

	VEOR V0.B16, V0.B16, V0.B16
	VEOR V1.B16, V1.B16, V1.B16
	VEOR V2.B16, V2.B16, V2.B16
	VEOR V3.B16, V3.B16, V3.B16
	VEOR V4.B16, V4.B16, V4.B16
	VEOR V5.B16, V5.B16, V5.B16
	VEOR V6.B16, V6.B16, V6.B16
	VEOR V7.B16, V7.B16, V7.B16

	CMP  $32, R8
	BLT  mc2_tail16
mc2_loop32:
	VLD1.P 32(R0), [V16.B16, V17.B16]
	VLD1.P 32(R1), [V18.B16, V19.B16]
	VLD1.P 32(R4), [V24.B16, V25.B16]
	VLD1.P 32(R5), [V26.B16, V27.B16]
	VLD1.P 32(R6), [V28.B16, V29.B16]
	VLD1.P 32(R7), [V30.B16, V31.B16]
	USDOT(0, 16, 24)
	USDOT(1, 16, 26)
	USDOT(2, 16, 28)
	USDOT(3, 16, 30)
	USDOT(4, 18, 24)
	USDOT(5, 18, 26)
	USDOT(6, 18, 28)
	USDOT(7, 18, 30)
	USDOT(0, 17, 25)
	USDOT(1, 17, 27)
	USDOT(2, 17, 29)
	USDOT(3, 17, 31)
	USDOT(4, 19, 25)
	USDOT(5, 19, 27)
	USDOT(6, 19, 29)
	USDOT(7, 19, 31)
	SUB  $32, R8, R8
	CMP  $32, R8
	BGE  mc2_loop32
mc2_tail16:
	CBZ  R8, mc2_done
	VLD1.P 16(R0), [V16.B16]
	VLD1.P 16(R1), [V17.B16]
	VLD1.P 16(R4), [V20.B16]
	VLD1.P 16(R5), [V21.B16]
	VLD1.P 16(R6), [V22.B16]
	VLD1.P 16(R7), [V23.B16]
	USDOT(0, 16, 20)
	USDOT(1, 16, 21)
	USDOT(2, 16, 22)
	USDOT(3, 16, 23)
	USDOT(4, 17, 20)
	USDOT(5, 17, 21)
	USDOT(6, 17, 22)
	USDOT(7, 17, 23)
mc2_done:
	VADDP V1.S4, V0.S4, V0.S4
	VADDP V3.S4, V2.S4, V2.S4
	VADDP V2.S4, V0.S4, V0.S4
	VADDP V5.S4, V4.S4, V4.S4
	VADDP V7.S4, V6.S4, V6.S4
	VADDP V6.S4, V4.S4, V4.S4

	LOAD_DEQUANT_META
	DEQUANT_ROW(V0, 0)
	DEQUANT_ROW(V4, 4)
	CBZ   R16, mc2_store
	ADD   R26, R16, R16
	VLD1  (R16), [V27.S4]
	VFADD V27.S4, V0.S4, V0.S4
	VFADD V27.S4, V4.S4, V4.S4
mc2_store:
	VST1  [V0.S4], (R12)
	ADD   R24, R12, R12
	VST1  [V4.S4], (R12)
	B     mc_col_next

	// ---- 3x4 tile (remRows == 3) ----
mc_tile3:
	MOVD R11, R0
	ADD  R23, R0, R1
	ADD  R23, R1, R2
	MOVD R20, R4
	ADD  R23, R4, R5
	ADD  R23, R5, R6
	ADD  R23, R6, R7
	MOVD R23, R8

	VEOR V0.B16, V0.B16, V0.B16
	VEOR V1.B16, V1.B16, V1.B16
	VEOR V2.B16, V2.B16, V2.B16
	VEOR V3.B16, V3.B16, V3.B16
	VEOR V4.B16, V4.B16, V4.B16
	VEOR V5.B16, V5.B16, V5.B16
	VEOR V6.B16, V6.B16, V6.B16
	VEOR V7.B16, V7.B16, V7.B16
	VEOR V8.B16, V8.B16, V8.B16
	VEOR V9.B16, V9.B16, V9.B16
	VEOR V10.B16, V10.B16, V10.B16
	VEOR V11.B16, V11.B16, V11.B16

	CMP  $32, R8
	BLT  mc3_tail16
mc3_loop32:
	VLD1.P 32(R0), [V16.B16, V17.B16]
	VLD1.P 32(R1), [V18.B16, V19.B16]
	VLD1.P 32(R2), [V20.B16, V21.B16]
	VLD1.P 32(R4), [V24.B16, V25.B16]
	VLD1.P 32(R5), [V26.B16, V27.B16]
	VLD1.P 32(R6), [V28.B16, V29.B16]
	VLD1.P 32(R7), [V30.B16, V31.B16]
	USDOT(0, 16, 24)
	USDOT(1, 16, 26)
	USDOT(2, 16, 28)
	USDOT(3, 16, 30)
	USDOT(4, 18, 24)
	USDOT(5, 18, 26)
	USDOT(6, 18, 28)
	USDOT(7, 18, 30)
	USDOT(8, 20, 24)
	USDOT(9, 20, 26)
	USDOT(10, 20, 28)
	USDOT(11, 20, 30)
	USDOT(0, 17, 25)
	USDOT(1, 17, 27)
	USDOT(2, 17, 29)
	USDOT(3, 17, 31)
	USDOT(4, 19, 25)
	USDOT(5, 19, 27)
	USDOT(6, 19, 29)
	USDOT(7, 19, 31)
	USDOT(8, 21, 25)
	USDOT(9, 21, 27)
	USDOT(10, 21, 29)
	USDOT(11, 21, 31)
	SUB  $32, R8, R8
	CMP  $32, R8
	BGE  mc3_loop32
mc3_tail16:
	CBZ  R8, mc3_done
	VLD1.P 16(R0), [V16.B16]
	VLD1.P 16(R1), [V17.B16]
	VLD1.P 16(R2), [V18.B16]
	VLD1.P 16(R4), [V20.B16]
	VLD1.P 16(R5), [V21.B16]
	VLD1.P 16(R6), [V22.B16]
	VLD1.P 16(R7), [V23.B16]
	USDOT(0, 16, 20)
	USDOT(1, 16, 21)
	USDOT(2, 16, 22)
	USDOT(3, 16, 23)
	USDOT(4, 17, 20)
	USDOT(5, 17, 21)
	USDOT(6, 17, 22)
	USDOT(7, 17, 23)
	USDOT(8, 18, 20)
	USDOT(9, 18, 21)
	USDOT(10, 18, 22)
	USDOT(11, 18, 23)
mc3_done:
	VADDP V1.S4, V0.S4, V0.S4
	VADDP V3.S4, V2.S4, V2.S4
	VADDP V2.S4, V0.S4, V0.S4
	VADDP V5.S4, V4.S4, V4.S4
	VADDP V7.S4, V6.S4, V6.S4
	VADDP V6.S4, V4.S4, V4.S4
	VADDP V9.S4, V8.S4, V8.S4
	VADDP V11.S4, V10.S4, V10.S4
	VADDP V10.S4, V8.S4, V8.S4

	LOAD_DEQUANT_META
	DEQUANT_ROW(V0, 0)
	DEQUANT_ROW(V4, 4)
	DEQUANT_ROW(V8, 8)
	CBZ   R16, mc3_store
	ADD   R26, R16, R16
	VLD1  (R16), [V27.S4]
	VFADD V27.S4, V0.S4, V0.S4
	VFADD V27.S4, V4.S4, V4.S4
	VFADD V27.S4, V8.S4, V8.S4
mc3_store:
	VST1  [V0.S4], (R12)
	ADD   R24, R12, R12
	VST1  [V4.S4], (R12)
	ADD   R24, R12, R12
	VST1  [V8.S4], (R12)
	B     mc_col_next

	// ---- 4x4 tile (remRows >= 4, != 5) ----
mc_tile4:
	MOVD R11, R0
	ADD  R23, R0, R1
	ADD  R23, R1, R2
	ADD  R23, R2, R3
	MOVD R20, R4
	ADD  R23, R4, R5
	ADD  R23, R5, R6
	ADD  R23, R6, R7
	MOVD R23, R8

	VEOR V0.B16, V0.B16, V0.B16
	VEOR V1.B16, V1.B16, V1.B16
	VEOR V2.B16, V2.B16, V2.B16
	VEOR V3.B16, V3.B16, V3.B16
	VEOR V4.B16, V4.B16, V4.B16
	VEOR V5.B16, V5.B16, V5.B16
	VEOR V6.B16, V6.B16, V6.B16
	VEOR V7.B16, V7.B16, V7.B16
	VEOR V8.B16, V8.B16, V8.B16
	VEOR V9.B16, V9.B16, V9.B16
	VEOR V10.B16, V10.B16, V10.B16
	VEOR V11.B16, V11.B16, V11.B16
	VEOR V12.B16, V12.B16, V12.B16
	VEOR V13.B16, V13.B16, V13.B16
	VEOR V14.B16, V14.B16, V14.B16
	VEOR V15.B16, V15.B16, V15.B16

	CMP  $32, R8
	BLT  mc4_tail16
mc4_loop32:
	VLD1.P 32(R0), [V16.B16, V17.B16]
	VLD1.P 32(R1), [V18.B16, V19.B16]
	VLD1.P 32(R2), [V20.B16, V21.B16]
	VLD1.P 32(R3), [V22.B16, V23.B16]
	VLD1.P 32(R4), [V24.B16, V25.B16]
	VLD1.P 32(R5), [V26.B16, V27.B16]
	VLD1.P 32(R6), [V28.B16, V29.B16]
	VLD1.P 32(R7), [V30.B16, V31.B16]
	USDOT(0, 16, 24)
	USDOT(1, 16, 26)
	USDOT(2, 16, 28)
	USDOT(3, 16, 30)
	USDOT(4, 18, 24)
	USDOT(5, 18, 26)
	USDOT(6, 18, 28)
	USDOT(7, 18, 30)
	USDOT(8, 20, 24)
	USDOT(9, 20, 26)
	USDOT(10, 20, 28)
	USDOT(11, 20, 30)
	USDOT(12, 22, 24)
	USDOT(13, 22, 26)
	USDOT(14, 22, 28)
	USDOT(15, 22, 30)
	USDOT(0, 17, 25)
	USDOT(1, 17, 27)
	USDOT(2, 17, 29)
	USDOT(3, 17, 31)
	USDOT(4, 19, 25)
	USDOT(5, 19, 27)
	USDOT(6, 19, 29)
	USDOT(7, 19, 31)
	USDOT(8, 21, 25)
	USDOT(9, 21, 27)
	USDOT(10, 21, 29)
	USDOT(11, 21, 31)
	USDOT(12, 23, 25)
	USDOT(13, 23, 27)
	USDOT(14, 23, 29)
	USDOT(15, 23, 31)
	SUB  $32, R8, R8
	CMP  $32, R8
	BGE  mc4_loop32
mc4_tail16:
	CBZ  R8, mc4_done
	VLD1.P 16(R0), [V16.B16]
	VLD1.P 16(R1), [V17.B16]
	VLD1.P 16(R2), [V18.B16]
	VLD1.P 16(R3), [V19.B16]
	VLD1.P 16(R4), [V20.B16]
	VLD1.P 16(R5), [V21.B16]
	VLD1.P 16(R6), [V22.B16]
	VLD1.P 16(R7), [V23.B16]
	USDOT(0, 16, 20)
	USDOT(1, 16, 21)
	USDOT(2, 16, 22)
	USDOT(3, 16, 23)
	USDOT(4, 17, 20)
	USDOT(5, 17, 21)
	USDOT(6, 17, 22)
	USDOT(7, 17, 23)
	USDOT(8, 18, 20)
	USDOT(9, 18, 21)
	USDOT(10, 18, 22)
	USDOT(11, 18, 23)
	USDOT(12, 19, 20)
	USDOT(13, 19, 21)
	USDOT(14, 19, 22)
	USDOT(15, 19, 23)
mc4_done:
	VADDP V1.S4, V0.S4, V0.S4
	VADDP V3.S4, V2.S4, V2.S4
	VADDP V2.S4, V0.S4, V0.S4
	VADDP V5.S4, V4.S4, V4.S4
	VADDP V7.S4, V6.S4, V6.S4
	VADDP V6.S4, V4.S4, V4.S4
	VADDP V9.S4, V8.S4, V8.S4
	VADDP V11.S4, V10.S4, V10.S4
	VADDP V10.S4, V8.S4, V8.S4
	VADDP V13.S4, V12.S4, V12.S4
	VADDP V15.S4, V14.S4, V14.S4
	VADDP V14.S4, V12.S4, V12.S4

	LOAD_DEQUANT_META
	DEQUANT_ROW(V0, 0)
	DEQUANT_ROW(V4, 4)
	DEQUANT_ROW(V8, 8)
	DEQUANT_ROW(V12, 12)
	CBZ   R16, mc4_store
	ADD   R26, R16, R16
	VLD1  (R16), [V27.S4]
	VFADD V27.S4, V0.S4, V0.S4
	VFADD V27.S4, V4.S4, V4.S4
	VFADD V27.S4, V8.S4, V8.S4
	VFADD V27.S4, V12.S4, V12.S4
mc4_store:
	VST1  [V0.S4], (R12)
	ADD   R24, R12, R12
	VST1  [V4.S4], (R12)
	ADD   R24, R12, R12
	VST1  [V8.S4], (R12)
	ADD   R24, R12, R12
	VST1  [V12.S4], (R12)
	ADD   R24, R12, R12
	MOVD  R3, R11             // R3 now points to aCur + 4*k
	SUB   $4, R14, R14
	B     mc_row_loop

	// ---- 5x4 tile (remRows == 5) ----
mc_tile5:
	MOVD R11, R0
	ADD  R23, R0, R1
	ADD  R23, R1, R2
	ADD  R23, R2, R3
	ADD  R23, R3, R10
	MOVD R20, R4
	ADD  R23, R4, R5
	ADD  R23, R5, R6
	ADD  R23, R6, R7
	MOVD R23, R8

	VEOR V0.B16, V0.B16, V0.B16
	VEOR V1.B16, V1.B16, V1.B16
	VEOR V2.B16, V2.B16, V2.B16
	VEOR V3.B16, V3.B16, V3.B16
	VEOR V4.B16, V4.B16, V4.B16
	VEOR V5.B16, V5.B16, V5.B16
	VEOR V6.B16, V6.B16, V6.B16
	VEOR V7.B16, V7.B16, V7.B16
	VEOR V8.B16, V8.B16, V8.B16
	VEOR V9.B16, V9.B16, V9.B16
	VEOR V10.B16, V10.B16, V10.B16
	VEOR V11.B16, V11.B16, V11.B16
	VEOR V12.B16, V12.B16, V12.B16
	VEOR V13.B16, V13.B16, V13.B16
	VEOR V14.B16, V14.B16, V14.B16
	VEOR V15.B16, V15.B16, V15.B16
	VEOR V16.B16, V16.B16, V16.B16
	VEOR V17.B16, V17.B16, V17.B16
	VEOR V18.B16, V18.B16, V18.B16
	VEOR V19.B16, V19.B16, V19.B16

mc5_loop16:
	VLD1.P 16(R4), [V20.B16]
	VLD1.P 16(R5), [V21.B16]
	VLD1.P 16(R6), [V22.B16]
	VLD1.P 16(R7), [V23.B16]
	VLD1.P 16(R0), [V24.B16]
	VLD1.P 16(R1), [V25.B16]
	VLD1.P 16(R2), [V26.B16]
	VLD1.P 16(R3), [V27.B16]
	VLD1.P 16(R10), [V28.B16]
	USDOT(0, 24, 20)
	USDOT(1, 24, 21)
	USDOT(2, 24, 22)
	USDOT(3, 24, 23)
	USDOT(4, 25, 20)
	USDOT(5, 25, 21)
	USDOT(6, 25, 22)
	USDOT(7, 25, 23)
	USDOT(8, 26, 20)
	USDOT(9, 26, 21)
	USDOT(10, 26, 22)
	USDOT(11, 26, 23)
	USDOT(12, 27, 20)
	USDOT(13, 27, 21)
	USDOT(14, 27, 22)
	USDOT(15, 27, 23)
	USDOT(16, 28, 20)
	USDOT(17, 28, 21)
	USDOT(18, 28, 22)
	USDOT(19, 28, 23)
	SUB  $16, R8, R8
	CBNZ R8, mc5_loop16

	VADDP V1.S4, V0.S4, V0.S4
	VADDP V3.S4, V2.S4, V2.S4
	VADDP V2.S4, V0.S4, V0.S4
	VADDP V5.S4, V4.S4, V4.S4
	VADDP V7.S4, V6.S4, V6.S4
	VADDP V6.S4, V4.S4, V4.S4
	VADDP V9.S4, V8.S4, V8.S4
	VADDP V11.S4, V10.S4, V10.S4
	VADDP V10.S4, V8.S4, V8.S4
	VADDP V13.S4, V12.S4, V12.S4
	VADDP V15.S4, V14.S4, V14.S4
	VADDP V14.S4, V12.S4, V12.S4
	VADDP V17.S4, V16.S4, V16.S4
	VADDP V19.S4, V18.S4, V18.S4
	VADDP V18.S4, V16.S4, V16.S4

	LOAD_DEQUANT_META
	DEQUANT_ROW(V0, 0)
	DEQUANT_ROW(V4, 4)
	DEQUANT_ROW(V8, 8)
	DEQUANT_ROW(V12, 12)
	DEQUANT_ROW(V16, 16)
	CBZ   R16, mc5_store
	ADD   R26, R16, R16
	VLD1  (R16), [V27.S4]
	VFADD V27.S4, V0.S4, V0.S4
	VFADD V27.S4, V4.S4, V4.S4
	VFADD V27.S4, V8.S4, V8.S4
	VFADD V27.S4, V12.S4, V12.S4
	VFADD V27.S4, V16.S4, V16.S4
mc5_store:
	VST1  [V0.S4], (R12)
	ADD   R24, R12, R12
	VST1  [V4.S4], (R12)
	ADD   R24, R12, R12
	VST1  [V8.S4], (R12)
	ADD   R24, R12, R12
	VST1  [V12.S4], (R12)
	ADD   R24, R12, R12
	VST1  [V16.S4], (R12)

mc_col_next:
	LSL  $2, R23, R9
	ADD  R9, R20, R20
	ADD  $16, R21, R21
	ADD  $16, R26, R26
	SUB  $1, R22, R22
	CBNZ R22, mc_col_loop
	RET
