/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { EnvelopeLayout } from "./layout.js";

const { VERSION, HEADER_SIZE, MAX_SIZE, SIZES } = EnvelopeLayout;

// The 78 header bytes (smep_rfc section 4) for a ciphertext of the given
// length, without its tag. They are the aad of the encryption, then the start
// of the envelope.
export function writeHeader(
  { sender_public_key, recipient_public_key, timestamp, content_type },
  ciphertextLength
) {
  expectBytes(sender_public_key, SIZES.PUBKEY, "sender_public_key");
  expectBytes(recipient_public_key, SIZES.PUBKEY, "recipient_public_key");

  if (!Number.isInteger(content_type) || content_type < 0 || content_type > 255) {
    throw new Error("content_type must be uint8");
  }

  const payload_size = SIZES.MIN_PAYLOAD + ciphertextLength;

  if (HEADER_SIZE + payload_size > MAX_SIZE) {
    throw new Error("Envelope too large");
  }

  const header = new Uint8Array(HEADER_SIZE);
  const view = new DataView(header.buffer);

  view.setUint8(0, VERSION);
  header.set(sender_public_key, 1);
  header.set(recipient_public_key, 33);
  view.setBigUint64(65, timestamp);
  view.setUint8(73, content_type);
  view.setUint32(74, payload_size);

  return header;
}

export function writeEnvelope({ header, aes_gcm_iv, ciphertext_with_tag }) {

  const envelope = new Uint8Array(HEADER_SIZE + SIZES.NONCE + ciphertext_with_tag.length);

  envelope.set(header);
  envelope.set(aes_gcm_iv, HEADER_SIZE);
  envelope.set(ciphertext_with_tag, HEADER_SIZE + SIZES.NONCE);

  return envelope.buffer;
}

function expectBytes(value, length, name) {
  if (!(value instanceof Uint8Array) || value.length !== length) {
    throw new Error(`${name} must be a Uint8Array of ${length} bytes`);
  }
}
