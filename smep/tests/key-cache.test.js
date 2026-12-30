import test from "node:test";
import assert from "node:assert/strict";

import { KeyCache } from "../src/crypto/key-cache.js";
import { encrypt, decrypt } from "../src/protocol/protocol.js";
import { PrivateIdentity, PublicIdentity } from "../src/identity/identity.js";

test("derives a key once, and the oldest goes when it is full", async () => {

  const cache = new KeyCache(2);
  const derived = [];
  const get = (peer) => cache.get(peer, async () => { derived.push(peer); return { peer }; });

  const a = await get("a");
  assert.equal(await get("a"), a);
  await get("b");
  await get("c");
  assert.deepEqual([...cache.keys.keys()], ["b", "c"]);

  assert.deepEqual(await get("a"), { peer: "a" });
  assert.deepEqual(derived, ["a", "b", "c", "a"]);
});

test("a failed derivation rejects and is tried again", async () => {

  const cache = new KeyCache();

  await assert.rejects(cache.get("a", async () => { throw new Error("bad key"); }), /bad key/);
  assert.equal(await cache.get("a", async () => "key"), "key");
});

test("envelopes with one peer share a derivation; peers and identities don't mix", async (t) => {

  const [alice, bob, carol] = await Promise.all([1, 2, 3].map(() => PrivateIdentity.generate()));
  const to = (identity) => new PublicIdentity(identity.publicKey);

  const deriveBits = t.mock.method(crypto.subtle, "deriveBits");
  const derivations = () => deriveBits.mock.callCount();

  const first = await encrypt({ sender: alice, recipient: to(bob), plaintext: "one" });
  const second = await encrypt({ sender: alice, recipient: to(bob), plaintext: "two" });
  assert.equal(derivations(), 1);

  assert.equal((await decrypt({ identity: bob, envelopeBytes: first })).plaintext, "one");
  assert.equal((await decrypt({ identity: bob, envelopeBytes: second })).plaintext, "two");
  assert.equal(derivations(), 2);

  // Alice reads her own sent envelope with the key she encrypted it with.
  assert.equal((await decrypt({ identity: alice, envelopeBytes: first })).plaintext, "one");
  assert.equal(derivations(), 2);

  await assert.rejects(decrypt({ identity: carol, envelopeBytes: first }));

  const toCarol = await encrypt({ sender: alice, recipient: to(carol), plaintext: "three" });
  await assert.rejects(decrypt({ identity: bob, envelopeBytes: toCarol }));
  assert.equal((await decrypt({ identity: carol, envelopeBytes: toCarol })).plaintext, "three");
});
