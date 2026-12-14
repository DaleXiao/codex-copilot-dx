# Local privacy component

The `guard`, `ppocr`, and `imgmask` implementations are adapted from Magpie,
copyright 2026 yetone, under the MIT license in `LICENSE.magpie`. Magpie is
not a runtime dependency.

The optional AstrLink Guard 0.1.3 text model is published by QuantumNous under
Apache-2.0. The optional PP-OCRv6 small ONNX image-OCR models are published by
PaddlePaddle under Apache-2.0. All model files are downloaded separately on
user opt-in, at fixed revisions and with their published SHA256 values. They
are not included in the npm package.

The grapheme tokenizer dependency is `github.com/clipperhouse/uax29/v2`
v2.5.0. Its license is retained by Go's vendor directory.

This executable communicates only through its standard input and output.
It does not open network listeners, read application credentials or send
text or images to a remote service.
