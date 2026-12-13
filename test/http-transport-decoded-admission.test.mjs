import { test } from "node:test";
import assert from "node:assert/strict";
import { Readable } from "node:stream";
import { promisify } from "node:util";
import * as zlib from "node:zlib";
import { createRequestAdmission } from "../src/request-admission.mjs";
import { inspectCompressedDecodedSizeHint, readJsonBody } from "../src/http-transport.mjs";

const gzipAsync = promisify(zlib.gzip);
const zstdCompressAsync = zlib.zstdCompress ? promisify(zlib.zstdCompress) : null;

function jsonRequest(body, encoding = "gzip") {
  const req = Readable.from([body]);
  req.headers = {
    "content-encoding": encoding,
    "content-length": String(body.length),
  };
  return req;
}

async function compressedRequest(value) {
  const raw = Buffer.from(JSON.stringify(value));
  return { raw, compressed: await gzipAsync(raw) };
}

async function waitFor(predicate, message) {
  const deadline = Date.now() + 1000;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error(message);
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
}

test("compressed body admission keeps fitting ordinary requests concurrent", async () => {
  const value = {
    input: Array.from(
      { length: 300 },
      (_, index) => `${index.toString(36)}-${(Math.imul(index, 2654435761) >>> 0).toString(36)}`,
    ),
  };
  const { raw, compressed } = await compressedRequest(value);
  assert.ok(compressed.length * 4 > raw.length);

  const acquire = createRequestAdmission({ maxBytes: 16 * 1024, maxQueued: 2, waitTimeoutMs: 1000 });
  const firstAdmission = await acquire(jsonRequest(compressed));
  const first = await readJsonBody(jsonRequest(compressed), { admission: firstAdmission });
  const secondAdmission = await acquire(jsonRequest(compressed));
  const second = await readJsonBody(jsonRequest(compressed), { admission: secondAdmission });

  assert.deepEqual(first, value);
  assert.deepEqual(second, value);
  assert.equal(acquire.diagnostics().decodedBodyBytes, raw.length * 2);
  assert.equal(acquire.diagnostics().decodedBodiesActive, 2);
  firstAdmission();
  secondAdmission();
  assert.equal(acquire.diagnostics().decodedBodyBytes, 0);
});

test("compressed bodies preserve the legacy decoded-admission release contract", async () => {
  const { raw, compressed } = await compressedRequest({ input: "legacy admission" });
  const reserved = [];
  let releases = 0;
  const admission = {
    acquireDecompression: async () => () => {},
    reserveDecodedBody: async (bytes) => {
      reserved.push(bytes);
      return () => { releases += 1; };
    },
  };

  const parsed = await readJsonBody(jsonRequest(compressed), { admission });

  assert.equal(parsed.input, "legacy admission");
  assert.deepEqual(reserved, [raw.length]);
  assert.equal(releases, 0);
});

test("high-compression retry waits for exclusive decoded budget and aborts cleanly", async () => {
  const { raw, compressed } = await compressedRequest({ input: "x".repeat(700) });
  assert.ok(raw.length > compressed.length * 4);

  const acquire = createRequestAdmission({ maxBytes: 1024, maxQueued: 2, waitTimeoutMs: 1000 });
  const firstAdmission = await acquire(jsonRequest(compressed));
  await readJsonBody(jsonRequest(compressed), { admission: firstAdmission, maxDecodedBodyBytes: 4096 });
  assert.equal(acquire.diagnostics().decodedBodyBytes, raw.length);

  const secondAdmission = await acquire(jsonRequest(compressed));
  const controller = new AbortController();
  const second = readJsonBody(jsonRequest(compressed), {
    admission: secondAdmission,
    maxDecodedBodyBytes: 4096,
    signal: controller.signal,
  });
  await waitFor(
    () => acquire.diagnostics().decodedBodiesQueued === 1,
    "high-compression request did not wait for exclusive decoded budget",
  );
  assert.equal(acquire.diagnostics().decodedBodyBytes, raw.length);
  assert.equal(acquire.diagnostics().decompressionsActive, 0);

  const releaseProbe = await secondAdmission.acquireDecompression({ signal: controller.signal });
  assert.equal(acquire.diagnostics().decompressionsActive, 1);
  releaseProbe();
  assert.equal(acquire.diagnostics().decompressionsActive, 0);

  controller.abort();
  await assert.rejects(second, (error) => error.name === "AbortError");
  assert.equal(acquire.diagnostics().decodedBodiesQueued, 0);
  assert.equal(acquire.diagnostics().decodedBodyBytes, raw.length);
  assert.equal(acquire.diagnostics().decompressionsActive, 0);
  secondAdmission();
  firstAdmission();
});

test("exclusive decoded waiters enforce the queue limit for later small reservations", async () => {
  const acquire = createRequestAdmission({ maxBytes: 1024, maxQueued: 2, waitTimeoutMs: 1000 });
  const admission = await acquire({ headers: { "content-length": "1" } });
  const held = await admission.reserveDecodedBody(1);
  const exclusiveController = new AbortController();
  const smallController = new AbortController();
  const exclusive = admission.reserveDecodedBody(2048, { signal: exclusiveController.signal });
  const small = admission.reserveDecodedBody(1, { signal: smallController.signal });

  await waitFor(
    () => acquire.diagnostics().decodedBodiesQueued === 2,
    "exclusive writer barrier did not queue both reservations",
  );
  await assert.rejects(
    admission.reserveDecodedBody(1),
    (error) => error.statusCode === 503 && /queue is full/.test(error.message),
  );
  assert.equal(acquire.diagnostics().decodedBodiesQueued, 2);

  smallController.abort();
  await assert.rejects(small, (error) => error.name === "AbortError");
  exclusiveController.abort();
  await assert.rejects(exclusive, (error) => error.name === "AbortError");
  held();
  admission();
  assert.equal(acquire.diagnostics().decodedBodiesQueued, 0);
  assert.equal(acquire.diagnostics().decodedBodyBytes, 0);
});

test("decoded bodies larger than the pool run exclusively without an unbudgeted waiter", async () => {
  const { raw, compressed } = await compressedRequest({ input: "x".repeat(2000) });
  assert.ok(raw.length > 1024);

  const acquire = createRequestAdmission({ maxBytes: 1024, maxQueued: 2, waitTimeoutMs: 1000 });
  const firstAdmission = await acquire(jsonRequest(compressed));
  await readJsonBody(jsonRequest(compressed), { admission: firstAdmission, maxDecodedBodyBytes: 4096 });
  assert.equal(acquire.diagnostics().decodedBodyBytes, raw.length);
  assert.equal(acquire.diagnostics().decodedBodyAdmissionBytes, 1024);

  const secondAdmission = await acquire(jsonRequest(compressed));
  let secondFinished = false;
  const second = readJsonBody(jsonRequest(compressed), {
    admission: secondAdmission,
    maxDecodedBodyBytes: 4096,
  }).then((result) => {
    secondFinished = true;
    return result;
  });
  await waitFor(
    () => acquire.diagnostics().decodedBodiesQueued === 1,
    "second large body did not wait for decoded budget",
  );
  assert.equal(secondFinished, false);
  assert.equal(acquire.diagnostics().decodedBodyBytes, raw.length);
  assert.equal(acquire.diagnostics().decodedBodyAdmissionBytes, 1024);

  firstAdmission();
  const parsed = await second;
  assert.equal(parsed.input.length, 2000);
  assert.equal(acquire.diagnostics().decodedBodyBytes, raw.length);
  assert.equal(acquire.diagnostics().decodedBodyAdmissionBytes, 1024);
  secondAdmission();
  assert.equal(acquire.diagnostics().decodedBodyBytes, 0);
});

test("an already-exclusive estimate records decoded bytes above its estimate", async () => {
  const incompressiblePrefix = Array.from(
    { length: 100 },
    (_, index) => `${index.toString(36)}-${(Math.imul(index, 2654435761) >>> 0).toString(36)}`,
  ).join("|");
  const { raw, compressed } = await compressedRequest({
    input: `${incompressiblePrefix}${"x".repeat(4000)}`,
  });
  assert.ok(compressed.length * 4 >= 1024);
  assert.ok(raw.length > compressed.length * 4);

  const acquire = createRequestAdmission({ maxBytes: 1024, maxQueued: 2, waitTimeoutMs: 1000 });
  const admission = await acquire(jsonRequest(compressed));
  const parsed = await readJsonBody(jsonRequest(compressed), {
    admission,
    maxDecodedBodyBytes: 8192,
  });

  assert.equal(parsed.input.length, incompressiblePrefix.length + 4000);
  assert.equal(acquire.diagnostics().decodedBodyBytes, raw.length);
  assert.equal(acquire.diagnostics().decodedBodyAdmissionBytes, 1024);
  admission();
});

test("zstd high-compression bodies retry under exclusive decoded admission", {
  skip: !zstdCompressAsync,
}, async () => {
  const raw = Buffer.from(JSON.stringify({ input: "x".repeat(2000) }));
  const compressed = await zstdCompressAsync(raw);
  assert.ok(raw.length > compressed.length * 4);

  const acquire = createRequestAdmission({ maxBytes: 1024, maxQueued: 2, waitTimeoutMs: 1000 });
  const admission = await acquire(jsonRequest(compressed, "zstd"));
  const parsed = await readJsonBody(jsonRequest(compressed, "zstd"), {
    admission,
    maxDecodedBodyBytes: 4096,
  });

  assert.equal(parsed.input.length, 2000);
  assert.equal(acquire.diagnostics().decodedBodyBytes, raw.length);
  assert.equal(acquire.diagnostics().decodedBodyAdmissionBytes, 1024);
  admission();
});

test("compressed decode and JSON errors release tentative decoded reservations", async () => {
  const acquire = createRequestAdmission({ maxBytes: 1024, maxQueued: 2, waitTimeoutMs: 1000 });
  const empty = await gzipAsync(Buffer.alloc(0));
  const emptyAdmission = await acquire(jsonRequest(empty));
  await assert.rejects(
    readJsonBody(jsonRequest(empty), { admission: emptyAdmission }),
    (error) => error.statusCode === 400 && /Invalid JSON/.test(error.message),
  );
  assert.equal(acquire.diagnostics().decodedBodyBytes, 0);
  assert.equal(acquire.diagnostics().decompressionsActive, 0);
  emptyAdmission();

  const invalidJson = await gzipAsync(Buffer.from("{"));
  const invalidAdmission = await acquire(jsonRequest(invalidJson));
  await assert.rejects(
    readJsonBody(jsonRequest(invalidJson), { admission: invalidAdmission }),
    (error) => error.statusCode === 400 && /Invalid JSON/.test(error.message),
  );
  assert.equal(acquire.diagnostics().decodedBodyBytes, 0);
  assert.equal(acquire.diagnostics().decompressionsActive, 0);
  invalidAdmission();

  const oversized = await compressedRequest({ input: "x".repeat(2000) });
  const oversizedAdmission = await acquire(jsonRequest(oversized.compressed));
  await assert.rejects(
    readJsonBody(jsonRequest(oversized.compressed), {
      admission: oversizedAdmission,
      maxDecodedBodyBytes: 512,
    }),
    (error) => error.statusCode === 413,
  );
  assert.equal(acquire.diagnostics().decodedBodyBytes, 0);
  assert.equal(acquire.diagnostics().decompressionsActive, 0);
  oversizedAdmission();
});

test("inspectCompressedDecodedSizeHint reads RFC 1952 gzip ISIZE and RFC 8878 zstd Frame_Content_Size safely", async () => {
  const payload = Buffer.from(JSON.stringify({ input: "a".repeat(70000) }));
  const gzipped = await gzipAsync(payload);
  assert.equal(inspectCompressedDecodedSizeHint(gzipped, "gzip"), payload.length);
  assert.equal(inspectCompressedDecodedSizeHint(gzipped, "x-gzip"), payload.length);
  assert.equal(inspectCompressedDecodedSizeHint(gzipped, "identity, gzip"), payload.length);
  assert.equal(inspectCompressedDecodedSizeHint(gzipped, "gzip, zstd"), null);
  assert.equal(inspectCompressedDecodedSizeHint(gzipped, "deflate"), null);
  assert.equal(inspectCompressedDecodedSizeHint(gzipped.subarray(0, 17), "gzip"), null);
  assert.equal(inspectCompressedDecodedSizeHint(await gzipAsync(Buffer.alloc(0)), "gzip"), null);

  if (zlib.zstdCompressSync) {
    for (const size of [10, 255, 256, 700, 65791, 65792, 70000]) {
      const zstdBody = zlib.zstdCompressSync(Buffer.alloc(size, 0x78));
      assert.equal(inspectCompressedDecodedSizeHint(zstdBody, "zstd"), size);
    }
    assert.equal(inspectCompressedDecodedSizeHint(zlib.zstdCompressSync(Buffer.alloc(0)), "zstd"), null);
  }
  if (zstdCompressAsync) {
    // Node versions differ in whether the async encoder declares the content size by default.
    const body = await zstdCompressAsync(Buffer.alloc(700, 0x78), { params: { [zlib.constants.ZSTD_c_contentSizeFlag]: 0 } });
    assert.equal(inspectCompressedDecodedSizeHint(body, "zstd"), null);
  }

  // RFC 8878 synthetic frame headers: 8-byte FCS (fcsFlag=3) with Window_Descriptor + 4-byte DID.
  const zstd8 = Buffer.alloc(18);
  zstd8.set([0x28, 0xb5, 0x2f, 0xfd], 0);
  zstd8[4] = (3 << 6) | 3; // fcsFlag=3, singleSegment=0, didFlag=3 (4 bytes)
  zstd8.writeBigUInt64LE(123456789012n, 10);
  assert.equal(inspectCompressedDecodedSizeHint(zstd8, "zstd"), 123456789012);

  // Huge uint64 FCS clamps cleanly to Number.MAX_SAFE_INTEGER.
  const zstdHuge = Buffer.from(zstd8);
  zstdHuge.writeBigUInt64LE(0xffffffffffffffffn, 10);
  assert.equal(inspectCompressedDecodedSizeHint(zstdHuge, "zstd"), Number.MAX_SAFE_INTEGER);

  // Streaming zstd (fcsFlag=0, singleSegment=0) has no declared content size.
  const zstdStreaming = Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0x00, 0x20, 0x01]);
  assert.equal(inspectCompressedDecodedSizeHint(zstdStreaming, "zstd"), null);

  // Reserved/unused FHD bits set -> ignore untrusted header.
  const zstdReserved = Buffer.from(zstd8);
  zstdReserved[4] |= 0x08;
  assert.equal(inspectCompressedDecodedSizeHint(zstdReserved, "zstd"), null);
  assert.equal(inspectCompressedDecodedSizeHint(zstd8.subarray(0, 12), "zstd"), null);
});

test("high-ratio gzip and zstd bodies reserve once, avoid exclusive retry, and free decompression before parse", async () => {
  const value = { input: "x".repeat(4000) };
  const raw = Buffer.from(JSON.stringify(value));
  const cases = [["gzip", await gzipAsync(raw)]];
  if (zlib.zstdCompressSync) cases.push(["zstd", zlib.zstdCompressSync(raw)]);

  for (const [encoding, compressed] of cases) {
    assert.ok(raw.length > compressed.length * 10, `${encoding} fixture should compress >10x`);
    const acquire = createRequestAdmission({ maxBytes: 16 * 1024, maxQueued: 2, waitTimeoutMs: 1000 });
    const firstAdmission = await acquire(jsonRequest(compressed, encoding));
    const reserveCalls = [];
    let decompressionCalls = 0;
    const origReserve = firstAdmission.reserveDecodedBody;
    const origDecompress = firstAdmission.acquireDecompression;
    firstAdmission.reserveDecodedBody = (bytes, options) => {
      reserveCalls.push(bytes);
      return origReserve(bytes, options);
    };
    firstAdmission.reserveDecodedBody.supportsResize = true;
    firstAdmission.acquireDecompression = (options) => {
      decompressionCalls += 1;
      return origDecompress(options);
    };

    let decompressionsDuringParse = -1;
    const parsed = await readJsonBody(jsonRequest(compressed, encoding), {
      admission: firstAdmission,
      maxDecodedBodyBytes: 64 * 1024,
      parse(text) {
        decompressionsDuringParse = acquire.diagnostics().decompressionsActive;
        return JSON.parse(text);
      },
    });
    assert.deepEqual(parsed, value);
    assert.deepEqual(reserveCalls, [raw.length], `${encoding} should reserve exact hinted size once`);
    assert.equal(decompressionCalls, 1, `${encoding} should decompress in a single pass`);
    assert.equal(decompressionsDuringParse, 0, `${encoding} should release decompression slot before JSON.parse`);

    // A second concurrent high-ratio body fits in the same pool without waiting for an exclusive lock.
    const secondAdmission = await acquire(jsonRequest(compressed, encoding));
    const second = await readJsonBody(jsonRequest(compressed, encoding), {
      admission: secondAdmission,
      maxDecodedBodyBytes: 64 * 1024,
    });
    assert.deepEqual(second, value);
    assert.equal(acquire.diagnostics().decodedBodiesActive, 2);
    assert.equal(acquire.diagnostics().decodedBodyBytes, raw.length * 2);

    secondAdmission();
    firstAdmission();
    assert.equal(acquire.diagnostics().decodedBodyBytes, 0);
  }
});

test("multi-member gzip, unhinted streaming zstd, and tampered ISIZE keep retry and error guarantees", async () => {
  // Multi-member gzip where the trailing member's ISIZE is tiny compared to total output.
  const firstHalf = Buffer.from(`{"input":"${"x".repeat(2000)}`);
  const secondHalf = Buffer.from('"}');
  const multiMember = Buffer.concat([await gzipAsync(firstHalf), await gzipAsync(secondHalf)]);
  const totalRawLength = firstHalf.length + secondHalf.length;
  assert.ok(totalRawLength > multiMember.length * 4);

  const acquire = createRequestAdmission({ maxBytes: 1024, maxQueued: 2, waitTimeoutMs: 1000 });
  const multiAdmission = await acquire(jsonRequest(multiMember, "gzip"));
  const multiParsed = await readJsonBody(jsonRequest(multiMember, "gzip"), {
    admission: multiAdmission,
    maxDecodedBodyBytes: 4096,
  });
  assert.equal(multiParsed.input.length, 2000);
  assert.equal(acquire.diagnostics().decodedBodyBytes, totalRawLength);
  multiAdmission();

  // Streaming zstd without Frame_Content_Size falls back cleanly to the retry path.
  if (zlib.createZstdCompress) {
    const raw = Buffer.from(JSON.stringify({ input: "y".repeat(2000) }));
    const chunks = [];
    await new Promise((resolve, reject) => {
      const compressor = zlib.createZstdCompress({ params: { [zlib.constants.ZSTD_c_contentSizeFlag]: 0 } });
      compressor.on("data", (chunk) => chunks.push(chunk));
      compressor.on("end", resolve);
      compressor.on("error", reject);
      compressor.end(raw);
    });
    const streamZstd = Buffer.concat(chunks);
    assert.equal(inspectCompressedDecodedSizeHint(streamZstd, "zstd"), null);
    const streamAdmission = await acquire(jsonRequest(streamZstd, "zstd"));
    const streamParsed = await readJsonBody(jsonRequest(streamZstd, "zstd"), {
      admission: streamAdmission,
      maxDecodedBodyBytes: 4096,
    });
    assert.equal(streamParsed.input.length, 2000);
    assert.equal(acquire.diagnostics().decodedBodyBytes, raw.length);
    streamAdmission();
  }

  // Tampered gzip ISIZE (4 GiB) must still report 400 (corrupt gzip) rather than false 413 and release budget.
  const tampered = Buffer.from(await gzipAsync(Buffer.from('{"ok":true}')));
  tampered.writeUInt32LE(0xffffffff, tampered.length - 4);
  const tamperedAdmission = await acquire(jsonRequest(tampered, "gzip"));
  await assert.rejects(
    readJsonBody(jsonRequest(tampered, "gzip"), {
      admission: tamperedAdmission,
      maxDecodedBodyBytes: 512,
    }),
    (error) => error.statusCode === 400 && /Invalid compressed request body/.test(error.message),
  );
  assert.equal(acquire.diagnostics().decodedBodyBytes, 0);
  assert.equal(acquire.diagnostics().decompressionsActive, 0);
  tamperedAdmission();
});
