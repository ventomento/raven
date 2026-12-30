/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { StorageInterface, selectEnvelopes } from "../storage-interface.js";
import { STORES, CONVERSATION_SENT_AT, openDatabase } from "./open-database.js";

// IndexedDB clones records on the way in and out, so callers never share an
// object with the database.
export class IndexedDbStorage extends StorageInterface {

  constructor(key) {
    super();

    this.databaseName = `storage-${key}`;
    this.db = null;
  }

  async init() {
    this.db ??= await openDatabase(this.databaseName);
  }

  async close() {
    this.db?.close();
    this.db = null;
  }

  async envelopesGet(options = {}) {

    if (options.hash) {
      return this.#getByKey(STORES.ENVELOPES, options.hash);
    }

    if (options.publicKeyHex) {
      return this.#getConversationEnvelopes(options);
    }

    return selectEnvelopes(await this.#getAll(STORES.ENVELOPES), options);
  }

  async envelopesPut(record, conversation = null) {

    const stores = conversation
      ? [STORES.ENVELOPES, STORES.CONVERSATIONS]
      : [STORES.ENVELOPES];

    await this.#write(stores, tx => {

      tx.objectStore(STORES.ENVELOPES).put(record);

      if (conversation) {
        tx.objectStore(STORES.CONVERSATIONS).put(conversation);
      }
    });

    return record.hash;
  }

  async conversationsGet({ publicKeyHex } = {}) {

    return publicKeyHex
      ? this.#getByKey(STORES.CONVERSATIONS, publicKeyHex)
      : this.#getAll(STORES.CONVERSATIONS);
  }

  async conversationsPut(record) {

    await this.#write([STORES.CONVERSATIONS], tx =>
      tx.objectStore(STORES.CONVERSATIONS).put(record)
    );

    return record.publicKeyHex;
  }

  async relaysGet({ relayUrl } = {}) {

    return relayUrl
      ? this.#getByKey(STORES.RELAYS, relayUrl)
      : this.#getAll(STORES.RELAYS);
  }

  async relaysPut(record) {

    await this.#write([STORES.RELAYS], tx =>
      tx.objectStore(STORES.RELAYS).put(record)
    );

    return record.relayUrl;
  }

  async relaysDelete({ relayUrl }) {

    let counted;

    await this.#write([STORES.RELAYS], tx => {
      const store = tx.objectStore(STORES.RELAYS);
      counted = store.count(relayUrl);
      store.delete(relayUrl);
    });

    return counted.result;
  }

  // Resolves once the transaction is committed, not when its requests succeed:
  // a commit can still fail, for example when the disk is full. All of the
  // writes land, or none.
  #write(stores, run) {

    return new Promise((resolve, reject) => {

      const tx = this.db.transaction(stores, "readwrite");

      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error);

      try {
        run(tx);
      }
      catch (error) {
        reject(error);
        tx.abort();
      }
    });
  }

  #read(store, run) {

    return new Promise((resolve, reject) => {

      const request = run(this.db.transaction(store, "readonly").objectStore(store));

      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  }

  async #getByKey(storeName, key) {

    const record = await this.#read(storeName, store => store.get(key));

    return record ? [record] : [];
  }

  #getAll(storeName) {
    return this.#read(storeName, store => store.getAll());
  }

  // Newest first, through the index, so a page reads only its own records.
  #getConversationEnvelopes({ publicKeyHex, beforeSentAt, beforeReceivedAt, limit }) {

    // An array sorts after every number, so [key, []] is past the newest.
    const before = [publicKeyHex, beforeSentAt ?? []];

    if (beforeSentAt !== undefined && beforeReceivedAt !== undefined) {
      before.push(beforeReceivedAt);
    }

    const range = IDBKeyRange.bound([publicKeyHex], before, false, true);

    return new Promise((resolve, reject) => {

      const records = [];

      const request = this.db
        .transaction(STORES.ENVELOPES, "readonly")
        .objectStore(STORES.ENVELOPES)
        .index(CONVERSATION_SENT_AT)
        .openCursor(range, "prev");

      request.onerror = () => reject(request.error);

      request.onsuccess = () => {

        const cursor = request.result;

        if (cursor) {
          records.push(cursor.value);
        }

        if (!cursor || records.length === limit) {
          resolve(records);
          return;
        }

        cursor.continue();
      };
    });
  }
}
