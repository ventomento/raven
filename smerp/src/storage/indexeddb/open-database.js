/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

const DB_VERSION = 1;

export const STORES = Object.freeze({
  ENVELOPES: "envelopes",
  CONVERSATIONS: "conversations",
  RELAYS: "relays",
});

export const CONVERSATION_SENT_AT = "conversationSentAt";

export function openDatabase(databaseName) {

  return new Promise((resolve, reject) => {

    const request = indexedDB.open(databaseName, DB_VERSION);

    request.onerror = () => reject(request.error);

    // Only ever runs on a new database, as long as DB_VERSION is 1.
    request.onupgradeneeded = () => {

      const db = request.result;

      db.createObjectStore(STORES.ENVELOPES, { keyPath: "hash" })
        .createIndex(CONVERSATION_SENT_AT, ["publicKeyHex", "sentAt", "receivedAt"]);

      db.createObjectStore(STORES.CONVERSATIONS, { keyPath: "publicKeyHex" });
      db.createObjectStore(STORES.RELAYS, { keyPath: "relayUrl" });
    };

    request.onsuccess = () => {

      const db = request.result;

      // Another tab deleting or upgrading the database waits until every
      // connection closes; close ours instead of holding it up.
      db.onversionchange = () => db.close();

      resolve(db);
    };
  });
}
