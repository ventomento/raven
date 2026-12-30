/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

export class StorageInterface {

  async init() {
    throw new Error("init() not implemented");
  }

  async close() {
    throw new Error("close() not implemented");
  }

  async envelopesGet(options = {}) {
    throw new Error("envelopesGet() not implemented");
  }

  // With a conversation, stores both or neither.
  async envelopesPut(record, conversation = null) {
    throw new Error("envelopesPut() not implemented");
  }

  async conversationsGet(options = {}) {
    throw new Error("conversationsGet() not implemented");
  }

  async conversationsPut(record) {
    throw new Error("conversationsPut() not implemented");
  }

  async relaysGet(options = {}) {
    throw new Error("relaysGet() not implemented");
  }

  async relaysPut(record) {
    throw new Error("relaysPut() not implemented");
  }

  async relaysDelete(options) {
    throw new Error("relaysDelete() not implemented");
  }
}

function newestFirst(a, b) {
  return (b.sentAt - a.sentAt) || (b.receivedAt - a.receivedAt);
}

function isBefore(envelope, { beforeSentAt, beforeReceivedAt }) {

  if (envelope.sentAt !== beforeSentAt || beforeReceivedAt === undefined) {
    return envelope.sentAt < beforeSentAt;
  }

  return envelope.receivedAt < beforeReceivedAt;
}

// What envelopesGet returns for a query without a hash, out of all envelopes.
export function selectEnvelopes(envelopes, options) {

  const { publicKeyHex, beforeSentAt, limit } = options;

  const selected = envelopes
    .filter(envelope => !publicKeyHex || envelope.publicKeyHex === publicKeyHex)
    .filter(envelope => beforeSentAt === undefined || isBefore(envelope, options))
    .sort(newestFirst);

  return limit ? selected.slice(0, limit) : selected;
}
