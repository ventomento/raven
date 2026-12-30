/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { EnvelopeLayout } from "./layout.js";

const { VERSION, HEADER_SIZE, MAX_SIZE, SIZES } = EnvelopeLayout;

export function readEnvelope(buffer) {

  if (!(buffer instanceof ArrayBuffer)) {
    throw new Error("Expected ArrayBuffer");
  }

  if (buffer.byteLength > MAX_SIZE) {
    throw new Error("Envelope too large");
  }

  if (buffer.byteLength < HEADER_SIZE) {
    throw new Error("Envelope too small");
  }

  const view = new DataView(buffer);

  const version = view.getUint8(0);
  const payload_size = view.getUint32(74);

  if (version !== VERSION) {
    throw new Error("Invalid version");
  }

  if (payload_size < SIZES.MIN_PAYLOAD) {
    throw new Error("payload_size too small");
  }

  if (buffer.byteLength !== HEADER_SIZE + payload_size) {
    throw new Error("Total size mismatch");
  }

  return Object.freeze({
    version,
    sender_public_key: new Uint8Array(buffer.slice(1, 33)),
    recipient_public_key: new Uint8Array(buffer.slice(33, 65)),
    timestamp: view.getBigUint64(65),
    content_type: view.getUint8(73),
    payload_size,
    header: new Uint8Array(buffer, 0, HEADER_SIZE),
    aes_gcm_iv: new Uint8Array(buffer, HEADER_SIZE, SIZES.NONCE),
    ciphertext_with_tag: new Uint8Array(buffer, HEADER_SIZE + SIZES.NONCE),
  });
}
