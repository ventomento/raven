/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import {
  exportPublicKeyBytes,
  deriveSharedSecret,
} from "../crypto/x25519.js";

import { PrivateIdentity, PublicIdentity } from "../identity/identity.js";

import { deriveAesKey } from "../crypto/kdf.js";
import { KeyCache } from "../crypto/key-cache.js";

import {
  encryptAesGcm,
  decryptAesGcm,
} from "../crypto/aes-gcm.js";

import { randomIV } from "../crypto/random.js";
import { sha256 } from "../crypto/hash.js";
import { encodeUtf8, decodeUtf8 } from "../encoding/utf8.js";
import { bytesToHex } from "../encoding/hex.js";
import { writeHeader, writeEnvelope } from "../envelope/envelope-writer.js";
import { readEnvelope } from "../envelope/envelope-reader.js";
import { ContentTypes } from "../envelope/content-types.js";
import { insist } from "../util/util.js";

// One cache per identity, gone when the identity is.
const envelopeKeys = new WeakMap();

// The AES key an identity shares with a peer: the same in both directions.
function envelopeKey(identity, peerPublicKeyHex) {

  if (!envelopeKeys.has(identity)) {
    envelopeKeys.set(identity, new KeyCache());
  }

  return envelopeKeys.get(identity).get(peerPublicKeyHex, async () => {
    const peer = await PublicIdentity.fromPublicHex(peerPublicKeyHex);
    return deriveAesKey(await deriveSharedSecret(identity.privateKey, peer.publicKey));
  });
}

function encodePlaintext(
  plaintext
) {
  if (typeof plaintext == "string") {
    return encodeUtf8(plaintext);
  }

  if (plaintext instanceof Uint8Array) {
    return plaintext;
  }

  if (plaintext instanceof ArrayBuffer) {
    return new Uint8Array(plaintext);
  }

  throw new Error("Type Error");
}

export async function createEnvelope({
  sender,
  recipient,
  plaintext,
  contentType = ContentTypes.TEXT_UTF8,
}) {

  const plaintextBytes = encodePlaintext(plaintext);

  const recipient_public_key = await exportPublicKeyBytes(recipient.publicKey);

  const header = writeHeader({
    sender_public_key: await exportPublicKeyBytes(sender.publicKey),
    recipient_public_key,
    timestamp: BigInt(Math.floor(Date.now() / 1000)),
    content_type: contentType,
  }, plaintextBytes.length);

  const aes_gcm_iv = randomIV();

  const ciphertext_with_tag = await encryptAesGcm({
    key: await envelopeKey(sender, bytesToHex(recipient_public_key)),
    iv: aes_gcm_iv,
    plaintext: plaintextBytes,
    aad: header,
  });

  return writeEnvelope({ header, aes_gcm_iv, ciphertext_with_tag });
}

export async function envelopeHash(envelopeBytes) {
  const bytes = envelopeBytes instanceof ArrayBuffer
    ? new Uint8Array(envelopeBytes)
    : envelopeBytes;

  return bytesToHex(await sha256(bytes));
}

export async function decryptEnvelope({
  identity,
  envelope,
}) {
  const envelopeSenderPublicHex = bytesToHex(envelope.sender_public_key);
  const envelopeRecipientPublicHex = bytesToHex(envelope.recipient_public_key);

  const peerPublicHex =
    (identity.publicKeyHex === envelopeSenderPublicHex)
      ? envelopeRecipientPublicHex
      : envelopeSenderPublicHex;

  let plaintext = await decryptAesGcm({
    key: await envelopeKey(identity, peerPublicHex),
    iv: envelope.aes_gcm_iv,
    ciphertextWithTag: envelope.ciphertext_with_tag,
    aad: envelope.header,
  });

  if (envelope.content_type === ContentTypes.TEXT_UTF8) {
    plaintext = decodeUtf8(plaintext);
  }

  return Object.freeze({
    senderPublicKeyHex: envelopeSenderPublicHex,
    recipientPublicKeyHex: envelopeRecipientPublicHex,
    contentType: envelope.content_type,
    plaintext,
    timestamp: Number(envelope.timestamp),
  });
}

export async function encrypt({
  sender,
  recipient,
  plaintext,
  contentType = ContentTypes.TEXT_UTF8,
}) {
  insist(sender, PrivateIdentity);
  insist(recipient, PublicIdentity);
  insist(plaintext);
  insist(contentType);

  return createEnvelope({
    sender,
    recipient,
    plaintext,
    contentType,
  });
}

export async function decrypt({
  identity,
  envelopeBytes,
}) {
  insist(identity, PrivateIdentity);
  insist(envelopeBytes, ArrayBuffer);

  const envelope = readEnvelope(envelopeBytes);

  return decryptEnvelope({
    identity,
    envelope,
  });
}