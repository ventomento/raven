import test from "node:test";
import assert from "node:assert/strict";

import { writeHeader, writeEnvelope } from "../src/envelope/envelope-writer.js";
import { readEnvelope } from "../src/envelope/envelope-reader.js";
import { EnvelopeLayout } from "../src/envelope/layout.js";

const { HEADER_SIZE, MAX_SIZE, SIZES } = EnvelopeLayout;

const PAYLOAD_SIZE_OFFSET = 74;

function randomBytes(length) {
  const arr = new Uint8Array(length);

  for (let i = 0; i < length; i++) {
    arr[i] = (Math.random() * 256) | 0;
  }

  return arr;
}

function createHeaderFields() {
  return {
    sender_public_key: randomBytes(SIZES.PUBKEY),
    recipient_public_key: randomBytes(SIZES.PUBKEY),
    timestamp: 1234567890123456789n,
    content_type: 7,
  };
}

function createBody(ciphertextLength = 64) {
  return {
    aes_gcm_iv: randomBytes(SIZES.NONCE),
    ciphertext_with_tag: randomBytes(ciphertextLength + SIZES.TAG),
  };
}

function envelopeOf(fields, body) {
  const header = writeHeader(fields, body.ciphertext_with_tag.length - SIZES.TAG);

  return writeEnvelope({ header, ...body });
}

test("write -> read roundtrip", () => {
  const fields = createHeaderFields();
  const body = createBody(128);

  const buffer = envelopeOf(fields, body);

  assert.ok(buffer instanceof ArrayBuffer);

  const envelope = readEnvelope(buffer);

  assert.equal(envelope.version, EnvelopeLayout.VERSION);
  assert.deepEqual(envelope.sender_public_key, fields.sender_public_key);
  assert.deepEqual(envelope.recipient_public_key, fields.recipient_public_key);
  assert.equal(envelope.timestamp, fields.timestamp);
  assert.equal(envelope.content_type, fields.content_type);
  assert.deepEqual(envelope.aes_gcm_iv, body.aes_gcm_iv);
  assert.deepEqual(envelope.ciphertext_with_tag, body.ciphertext_with_tag);

  assert.deepEqual(
    envelope.header,
    new Uint8Array(buffer, 0, HEADER_SIZE)
  );

  assert.equal(
    envelope.payload_size,
    SIZES.NONCE + body.ciphertext_with_tag.length
  );
});

test("minimum valid payload", () => {
  const buffer = envelopeOf(createHeaderFields(), createBody(0));

  const envelope = readEnvelope(buffer);

  assert.equal(envelope.payload_size, SIZES.MIN_PAYLOAD);
  assert.equal(envelope.ciphertext_with_tag.length, SIZES.TAG);
});

test("read envelope is frozen", () => {
  const envelope = readEnvelope(
    envelopeOf(createHeaderFields(), createBody())
  );

  assert.ok(Object.isFrozen(envelope));

  assert.throws(() => {
    envelope.version = 99;
  });
});

test("writeHeader returns the header bytes of the final envelope", () => {
  const body = createBody(32);
  const header = writeHeader(createHeaderFields(), 32);

  assert.equal(header.length, HEADER_SIZE);
  assert.deepEqual(new Uint8Array(writeEnvelope({ header, ...body }), 0, HEADER_SIZE), header);
});

test("payload_size counts the iv, the ciphertext and the tag", () => {
  const buffer = envelopeOf(createHeaderFields(), createBody(10));

  assert.equal(
    new DataView(buffer).getUint32(PAYLOAD_SIZE_OFFSET, false),
    buffer.byteLength - HEADER_SIZE
  );
});

test("writeHeader rejects invalid fields", () => {
  for (const [field, value] of [
    ["sender_public_key", randomBytes(31)],
    ["recipient_public_key", "ab".repeat(32)],
    ["content_type", 256],
    ["content_type", 1.5],
    ["timestamp", 123],
  ]) {
    assert.throws(() => writeHeader({ ...createHeaderFields(), [field]: value }, 64), field);
  }
});

test("rejects invalid version", () => {
  const buffer = envelopeOf(createHeaderFields(), createBody());

  new Uint8Array(buffer)[0] = 0xff;

  assert.throws(() => readEnvelope(buffer), /Invalid version/);
});

test("rejects truncated buffer", () => {
  const buffer = envelopeOf(createHeaderFields(), createBody());

  assert.throws(() => {
    readEnvelope(buffer.slice(0, buffer.byteLength - 1));
  });
});

test("rejects trailing bytes", () => {
  const buffer = envelopeOf(createHeaderFields(), createBody());

  const extended = new Uint8Array(buffer.byteLength + 1);
  extended.set(new Uint8Array(buffer));

  assert.throws(() => readEnvelope(extended.buffer), /Total size mismatch/);
});

test("rejects payload smaller than minimum", () => {
  const buffer = envelopeOf(createHeaderFields(), createBody());

  new DataView(buffer).setUint32(
    PAYLOAD_SIZE_OFFSET,
    SIZES.MIN_PAYLOAD - 1,
    false
  );

  assert.throws(() => readEnvelope(buffer), /payload_size too small/);
});

const MAX_CIPHERTEXT = MAX_SIZE - HEADER_SIZE - SIZES.MIN_PAYLOAD;

test("an envelope of exactly the maximum size is written and read", () => {
  const buffer = envelopeOf(createHeaderFields(), createBody(MAX_CIPHERTEXT));

  assert.equal(buffer.byteLength, MAX_SIZE);
  assert.equal(readEnvelope(buffer).payload_size, MAX_SIZE - HEADER_SIZE);
});

test("writeHeader rejects an envelope over the maximum", () => {
  assert.throws(() => writeHeader(createHeaderFields(), MAX_CIPHERTEXT + 1), /too large/);
});

test("rejects anything too short for a header, and anything but an ArrayBuffer", () => {
  assert.throws(() => readEnvelope(new ArrayBuffer(0)), /too small/);
  assert.throws(() => readEnvelope(new ArrayBuffer(HEADER_SIZE - 1)), /too small/);
  assert.throws(() => readEnvelope(new Uint8Array(200)), /Expected ArrayBuffer/);
});

test("rejects an envelope over the maximum size", () => {
  const buffer = new ArrayBuffer(MAX_SIZE + 1);
  const bytes = new Uint8Array(buffer);

  bytes[0] = EnvelopeLayout.VERSION;
  new DataView(buffer).setUint32(PAYLOAD_SIZE_OFFSET, MAX_SIZE + 1 - HEADER_SIZE, false);

  assert.throws(() => readEnvelope(buffer), /too large/);
});
