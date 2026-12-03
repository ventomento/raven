import test from "node:test";
import assert from "node:assert/strict";

import { ContentTypes, notifyTopic } from "../../../smep/src/internal.js";
import { NtfyNotifier } from "../../src/notify/ntfy-notifier.js";
import { VirtualClock, FakeRelays } from "../helpers/fakes.js";
import { identity, RecordingLogger } from "../helpers/relay-fixtures.js";

const NTFY = "http://ntfy.test";
const BODY = "smerp client · the raven system";
const BURST = 5;
const REFILL = 60 * 1000;

// A push awaits WebCrypto, so tests wait for it to reach the transport (or, for
// "no push", give it ample time not to).
async function pushed(relays, count) {

    for (let i = 0; i < 500 && relays.requests.length < count; i++) {
        await new Promise(resolve => setTimeout(resolve, 1));
    }

    await settle();

    assert.equal(relays.requests.length, count);
}

async function settle() {
    await new Promise(resolve => setTimeout(resolve, 20));
}

async function startNotifier(t, options = {}) {

    const clock = new VirtualClock();
    const relays = new FakeRelays(clock);
    const me = await identity();
    const bob = await identity();

    const notifier = new NtfyNotifier({ identity: me, transporter: relays, ntfyUrl: NTFY, clock, ...options });

    t.after(() => notifier.stop());

    const titles = () => relays.requests.map(r => r.headers["Title"]);
    const tags = () => relays.requests.map(r => r.headers["X-Tags"]);

    return { notifier, clock, relays, me, bob, peer: bob.publicKeyHex, titles, tags };
}

// Spends the peer's whole bucket, one push per message.
async function drain(notifier, relays, peer) {

    const before = relays.requests.length;

    for (let i = 0; i < BURST; i++) {
        notifier.messageSent(peer);
    }

    await pushed(relays, before + BURST);
}

test("the first message pushes at once, to the pair's topic, as a notification of its own", async (t) => {

    const { notifier, relays, me, bob, peer } = await startNotifier(t);

    notifier.messageSent(peer);
    await pushed(relays, 1);

    const [push] = relays.requests;

    assert.equal(push.method, "POST");
    assert.equal(push.url, `${NTFY}/${await notifyTopic(bob, me.publicKeyHex, bob.publicKeyHex)}`);
    assert.deepEqual(push.headers, { "Title": "1 new message", "X-Tags": "envelope" });
    assert.equal(push.body, BODY);
});

test("the content type picks the emoji tag; anything but the known kinds is a paperclip", async (t) => {

    const { notifier, relays, peer, tags } = await startNotifier(t);

    const types = [ContentTypes.TEXT_UTF8, ContentTypes.IMAGE, ContentTypes.VIDEO, ContentTypes.AUDIO, ContentTypes.FILE];

    // One at a time: pushes in flight together may reach the transport in any order.
    for (const [i, type] of types.entries()) {
        notifier.messageSent(peer, type);
        await pushed(relays, i + 1);
    }

    const other = await startNotifier(t);

    other.notifier.messageSent(other.peer, ContentTypes.UNKNOWN);
    await pushed(other.relays, 1);
    other.notifier.messageSent(other.peer, 0x42);
    await pushed(other.relays, 2);

    assert.deepEqual(tags(), ["envelope", "frame_with_picture", "clapper", "musical_note", "paperclip"]);
    assert.deepEqual(other.tags(), ["paperclip", "paperclip"]);
});

test("a bucket's worth pushes one by one, then the rest wait for a token and go out as one", async (t) => {

    const { notifier, clock, relays, peer, titles, tags } = await startNotifier(t);

    await drain(notifier, relays, peer);

    notifier.messageSent(peer, ContentTypes.TEXT_UTF8);
    notifier.messageSent(peer, ContentTypes.FILE);
    notifier.messageSent(peer, ContentTypes.IMAGE);
    await pushed(relays, BURST);

    clock.advance(REFILL - 1);
    await pushed(relays, BURST);

    clock.advance(1);
    await pushed(relays, BURST + 1);

    assert.deepEqual(titles().slice(BURST), ["3 new messages"]);
    assert.deepEqual(tags().slice(BURST), ["frame_with_picture"]);
    assert.ok(relays.requests.every(r => !("X-Sequence-ID" in r.headers)));
});

test("each batched push counts only the messages since the previous push", async (t) => {

    const { notifier, clock, relays, peer, titles } = await startNotifier(t);

    await drain(notifier, relays, peer);

    notifier.messageSent(peer);
    notifier.messageSent(peer);
    clock.advance(REFILL);
    await pushed(relays, BURST + 1);

    notifier.messageSent(peer);
    clock.advance(REFILL);
    await pushed(relays, BURST + 2);

    assert.deepEqual(titles().slice(BURST), ["2 new messages", "1 new message"]);
});

test("while messages wait, a new one joins them instead of taking a fresh token", async (t) => {

    const { notifier, clock, relays, peer, titles } = await startNotifier(t);

    await drain(notifier, relays, peer);
    notifier.messageSent(peer);

    clock.advance(REFILL / 2);
    notifier.messageSent(peer);
    await pushed(relays, BURST);

    clock.advance(REFILL / 2);
    await pushed(relays, BURST + 1);

    assert.equal(titles().at(-1), "2 new messages");
});

test("after a quiet spell the bucket is full again", async (t) => {

    const { notifier, clock, relays, peer, titles } = await startNotifier(t);

    await drain(notifier, relays, peer);
    clock.advance(BURST * REFILL);
    await drain(notifier, relays, peer);

    assert.deepEqual(titles(), Array(2 * BURST).fill("1 new message"));
});

test("a peer quiet until its bucket is full again is dropped, with no timer left", async (t) => {

    const { notifier, clock, relays, peer } = await startNotifier(t);

    await drain(notifier, relays, peer);
    notifier.messageSent(peer);
    clock.advance(REFILL);
    await pushed(relays, BURST + 1);
    assert.equal(notifier.peers.size, 1);

    clock.advance(BURST * REFILL - 1);
    assert.equal(notifier.peers.size, 1);

    clock.advance(1);
    assert.equal(notifier.peers.size, 0);
    assert.equal(clock.alarms.length, 0);
});

test("peers have their own buckets, and a peer's case doesn't split its bucket", async (t) => {

    const { notifier, relays, peer } = await startNotifier(t);
    const carol = await identity();

    for (let i = 0; i < BURST; i++) {
        notifier.messageSent(i % 2 ? peer.toUpperCase() : peer);
    }
    notifier.messageSent(peer);
    notifier.messageSent(carol.publicKeyHex);
    await pushed(relays, BURST + 1);

    assert.equal(notifier.peers.size, 2);
    assert.equal(notifier.peers.get(peer).pending, 1);
    assert.equal(new Set(relays.requests.map(r => r.url)).size, 2);
});

test("a failed push isn't retried, and its messages aren't counted again", async (t) => {

    for (const answer of [() => ({ status: 500 }), () => { throw new Error("offline"); }]) {

        const { notifier, clock, relays, peer, titles } = await startNotifier(t);

        relays.hook = answer;
        notifier.messageSent(peer);
        await pushed(relays, 1);

        relays.hook = null;
        clock.advance(BURST * REFILL);
        await pushed(relays, 1);

        notifier.messageSent(peer);
        await pushed(relays, 2);

        assert.deepEqual(titles(), ["1 new message", "1 new message"]);
    }
});

test("a 429 pauses every peer for its Retry-After, then what was counted goes out", async (t) => {

    const { notifier, clock, relays, peer, titles, tags } = await startNotifier(t);
    const carol = await identity();

    relays.hook = () => ({ status: 429, headers: { "retry-after": "600" } });
    notifier.messageSent(peer, ContentTypes.FILE);
    await pushed(relays, 1);

    relays.hook = null;
    notifier.messageSent(peer, ContentTypes.AUDIO);
    notifier.messageSent(carol.publicKeyHex);
    await pushed(relays, 1);

    clock.advance(600 * 1000 - 1);
    await pushed(relays, 1);

    clock.advance(1);
    await pushed(relays, 3);

    assert.deepEqual(titles().slice(1).sort(), ["1 new message", "2 new messages"]);
    assert.ok(tags().includes("musical_note"));
});

test("a 429 with an invalid Retry-After pauses for the default", async (t) => {

    const { notifier, clock, relays, peer } = await startNotifier(t);

    relays.hook = () => ({ status: 429, headers: { "retry-after": "1e9" } });
    notifier.messageSent(peer);
    await pushed(relays, 1);

    assert.equal(notifier.pausedUntil, clock.now() + 60 * 1000);
});

test("stop flushes what was counted, cancels the timers and ignores later messages", async (t) => {

    const { notifier, clock, relays, peer, titles, tags } = await startNotifier(t);

    await drain(notifier, relays, peer);
    notifier.messageSent(peer, ContentTypes.VIDEO);
    notifier.messageSent(peer, ContentTypes.IMAGE);

    notifier.stop();
    await pushed(relays, BURST + 1);
    assert.equal(titles().at(-1), "2 new messages");
    assert.equal(tags().at(-1), "frame_with_picture");
    assert.equal(clock.alarms.length, 0);
    assert.equal(notifier.peers.size, 0);

    notifier.messageSent(peer);
    clock.advance(BURST * REFILL);
    await pushed(relays, BURST + 1);
});

test("stop with nothing counted, or during a pause, pushes nothing", async (t) => {

    const quiet = await startNotifier(t);

    quiet.notifier.messageSent(quiet.peer);
    await pushed(quiet.relays, 1);
    quiet.notifier.stop();
    await pushed(quiet.relays, 1);

    const paused = await startNotifier(t);

    paused.relays.hook = () => ({ status: 429, headers: { "retry-after": "600" } });
    paused.notifier.messageSent(paused.peer);
    await pushed(paused.relays, 1);
    paused.notifier.messageSent(paused.peer);
    paused.notifier.stop();
    await pushed(paused.relays, 1);
});

test("the bucket is an option: 5 pushes, one back a minute, by default", async (t) => {

    assert.deepEqual({ ...NtfyNotifier.DEFAULTS }, { burst: BURST, refillMs: REFILL });

    const { notifier, clock, relays, peer, titles } = await startNotifier(t, { burst: 2, refillMs: 1000 });

    notifier.messageSent(peer);
    notifier.messageSent(peer);
    notifier.messageSent(peer);
    await pushed(relays, 2);

    clock.advance(1000);
    await pushed(relays, 3);

    assert.deepEqual(titles(), ["1 new message", "1 new message", "1 new message"]);
});

test("options are checked, ntfyUrl loses trailing slashes", async () => {

    const id = await identity();
    const transporter = new FakeRelays(new VirtualClock());

    assert.equal(new NtfyNotifier({ identity: id, transporter }).ntfyUrl, "https://ntfy.sh");
    assert.equal(new NtfyNotifier({ identity: id, transporter, ntfyUrl: "http://localhost:81//" }).ntfyUrl, "http://localhost:81");

    for (const options of [
        { identity: null },
        { transporter: null },
        { burst: 0 },
        { burst: 1.5 },
        { burst: "5" },
        { refillMs: 0 },
        { refillMs: -1 },
        { refillMs: "soon" },
        { refillMs: Infinity },
        { ntfyUrl: 42 },
        { ntfyUrl: "not a url" },
        { ntfyUrl: "ftp://ntfy.test" },
    ]) {
        assert.throws(() => new NtfyNotifier({ identity: id, transporter, ...options }), JSON.stringify(options));
    }
});

test("the topic never reaches the log", async (t) => {

    const entries = [];
    const { notifier, relays, me, bob, peer } = await startNotifier(t, { logger: new RecordingLogger({ entries }) });

    relays.hook = () => ({ status: 500 });
    notifier.messageSent(peer);
    await pushed(relays, 1);

    const topic = await notifyTopic(bob, me.publicKeyHex, bob.publicKeyHex);

    assert.ok(entries.some(([, message]) => message === "ntfy push refused"));
    assert.ok(!JSON.stringify(entries).includes(topic));
});
