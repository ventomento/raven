/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { StorageInterface, selectEnvelopes } from "./storage-interface.js";

export class StorageMemory extends StorageInterface {

  constructor() {
    super();

    this.envelopes = new Map();
    this.conversations = new Map();
    this.relays = new Map();
  }

  async init() {}

  async close() {}

  async envelopesGet(options = {}) {

    return options.hash
      ? get(this.envelopes, options.hash)
      : structuredClone(selectEnvelopes([...this.envelopes.values()], options));
  }

  async envelopesPut(record, conversation = null) {

    // Both clones first: if one can't be made, nothing is stored.
    const envelope = structuredClone(record);
    const updated = structuredClone(conversation);

    this.envelopes.set(envelope.hash, envelope);

    if (updated) {
      this.conversations.set(updated.publicKeyHex, updated);
    }

    return record.hash;
  }

  async conversationsGet({ publicKeyHex } = {}) {
    return get(this.conversations, publicKeyHex);
  }

  async conversationsPut(record) {
    this.conversations.set(record.publicKeyHex, structuredClone(record));
    return record.publicKeyHex;
  }

  async relaysGet({ relayUrl } = {}) {
    return get(this.relays, relayUrl);
  }

  async relaysPut(record) {
    this.relays.set(record.relayUrl, structuredClone(record));
    return record.relayUrl;
  }

  async relaysDelete({ relayUrl }) {
    return this.relays.delete(relayUrl) ? 1 : 0;
  }
}

// The record under key, if any, or every record without a key. Always copies.
function get(records, key) {

  if (!key) {
    return structuredClone([...records.values()]);
  }

  return records.has(key) ? [structuredClone(records.get(key))] : [];
}
