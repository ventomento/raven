/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

// Keys derived per peer, which cost more than using them does. Anyone can make
// up public keys and send with them, so the size is limited: the oldest key
// goes first, and is derived again if needed.
export class KeyCache {

  constructor(maxKeys = 1000) {
    this.maxKeys = maxKeys;
    this.keys = new Map();
  }

  // A derivation that fails is not remembered.
  async get(peerPublicKeyHex, derive) {

    let key = this.keys.get(peerPublicKeyHex);

    if (!key) {

      key = await derive();

      if (this.keys.size >= this.maxKeys) {
        this.keys.delete(this.keys.keys().next().value);
      }

      this.keys.set(peerPublicKeyHex, key);
    }

    return key;
  }
}
