/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import { PrivateIdentity, ContentTypes, notifyTopic, insist } from "../../../smep/src/internal.js";
import { Logger } from "../log/logger.js";
import { RealClock } from "../lib/clock.js";
import { TokenBucket } from "../lib/token-bucket.js";
import { SmerpHeaders, Status, parseRetryAfter } from "../protocol/index.js";

// The phone notification a sender pushes to ntfy (smerp_rfc section 7). It
// says how many messages arrived and, by its emoji, of what kind: never who
// sent them or what they say.
const NTFY_PUSH = Object.freeze({
    body: "smerp client · the raven system",
    timeout: 5000,
    maxBytes: 64 * 1024,
    defaultPauseMs: 60 * 1000,
});

// ntfy shows a tag that names an emoji as that emoji, in front of the title.
const TAGS = Object.freeze({
    [ContentTypes.TEXT_UTF8]: "envelope",
    [ContentTypes.IMAGE]: "frame_with_picture",
    [ContentTypes.VIDEO]: "clapper",
    [ContentTypes.AUDIO]: "musical_note",
    [ContentTypes.FILE]: "paperclip",
});

const FALLBACK_TAG = "paperclip";

export function ntfyTag(contentType) {
    return TAGS[contentType] ?? FALLBACK_TAG;
}

export function parseNtfyUrl(ntfyUrl) {

    insist(ntfyUrl, "string");

    const url = new URL(ntfyUrl);

    if (url.protocol !== "https:" && url.protocol !== "http:") {
        throw new Error("ntfyUrl must be an http(s) URL");
    }

    return ntfyUrl.trim().replace(/\/+$/, "");
}

// Rate limits pushes per peer with a token bucket. While the peer's bucket has
// tokens, every message pushes at once, on its own. When it runs dry, messages
// are counted, and the next token pushes them as one notification carrying
// the count and the emoji of the latest. Every push is its own notification on
// the phone (no X-Sequence-ID), so a count covers only the messages since the
// previous push. A peer that stays quiet until its bucket is full again is
// dropped, so state exists only for active peers.
//
// Everything is in memory and best effort: a timeout, no retry, nothing thrown.
// A failed push is lost. On 429 its messages are counted again and go out when
// the pause is over. The topic is a secret: it is never logged.
export class NtfyNotifier {

    static DEFAULTS = Object.freeze({ burst: 5, refillMs: 60 * 1000 });

    constructor({
        identity,
        transporter,
        ntfyUrl = "https://ntfy.sh",
        clock = RealClock,
        logger = new Logger(),
        burst = NtfyNotifier.DEFAULTS.burst,
        refillMs = NtfyNotifier.DEFAULTS.refillMs,
    }) {

        insist(identity, PrivateIdentity);
        insist(transporter);

        if (!Number.isInteger(burst) || burst < 1) {
            throw new Error("burst must be an integer >= 1");
        }

        if (!(typeof refillMs === "number" && refillMs > 0 && Number.isFinite(refillMs))) {
            throw new Error("refillMs must be a number > 0");
        }

        this.identity = identity;
        this.transporter = transporter;
        this.ntfyUrl = parseNtfyUrl(ntfyUrl);
        this.clock = clock;
        this.logger = logger;
        this.burst = burst;
        this.refillMs = refillMs;

        this.peers = new Map();
        this.pausedUntil = 0;
        this.stopped = false;
    }

    // No await here, so two quick sends can't both take the last token.
    messageSent(peerPublicKeyHex, contentType = ContentTypes.TEXT_UTF8) {

        if (this.stopped) {
            return;
        }

        const peer = peerPublicKeyHex.toLowerCase();
        const entry = this.entryFor(peer);

        entry.cancelIdle?.();
        entry.cancelIdle = null;

        if (entry.pending === 0 && !this.isPaused() && entry.bucket.tryTake()) {
            this.pushNow(peer, entry, 1, contentType);
            return;
        }

        this.count(peer, entry, 1, contentType);
    }

    // Cancels the timers and flushes what was counted, without waiting for
    // the pushes or for tokens. Not restartable; build a new one.
    stop() {

        this.stopped = true;

        for (const [peer, entry] of this.peers) {

            entry.cancelFlush?.();
            entry.cancelIdle?.();

            if (entry.pending > 0 && !this.isPaused()) {
                void this.push(peer, entry.pending, entry.lastContentType);
            }
        }

        this.peers.clear();
    }

    isPaused() {
        return this.clock.now() < this.pausedUntil;
    }

    entryFor(peer) {

        let entry = this.peers.get(peer);

        if (!entry) {

            entry = {
                bucket: new TokenBucket({
                    ratePerSecond: 1000 / this.refillMs,
                    burst: this.burst,
                    clock: this.clock,
                }),
                pending: 0,
                lastContentType: null,
                cancelFlush: null,
                cancelIdle: null,
            };

            this.peers.set(peer, entry);
        }

        return entry;
    }

    count(peer, entry, messages, contentType) {

        entry.pending += messages;
        entry.lastContentType = contentType;

        this.scheduleFlush(peer, entry);
    }

    scheduleFlush(peer, entry) {

        if (entry.cancelFlush) {
            return;
        }

        const at = Math.max(entry.bucket.nextTokenAt(), this.pausedUntil);

        entry.cancelFlush = this.clock.timer(Math.max(0, at - this.clock.now()), () => {
            entry.cancelFlush = null;
            this.flush(peer, entry);
        });
    }

    flush(peer, entry) {

        if (entry.pending === 0) {
            return;
        }

        if (this.isPaused() || !entry.bucket.tryTake()) {
            this.scheduleFlush(peer, entry);
            return;
        }

        const messages = entry.pending;
        const contentType = entry.lastContentType;

        entry.pending = 0;
        entry.lastContentType = null;

        this.pushNow(peer, entry, messages, contentType);
    }

    // Pushes, then puts the messages back on 429, or forgets the peer once it
    // has been quiet long enough for its bucket to be full again.
    pushNow(peer, entry, messages, contentType) {

        void this.push(peer, messages, contentType).then(throttled => {

            if (this.stopped) {
                return;
            }

            if (throttled) {
                const current = this.entryFor(peer);
                const newer = current.pending > 0 ? current.lastContentType : contentType;
                this.count(peer, current, messages, newer);
            }
        });

        this.scheduleIdle(peer, entry);
    }

    scheduleIdle(peer, entry) {

        entry.cancelIdle?.();

        entry.cancelIdle = this.clock.timer(this.burst * this.refillMs, () => {

            entry.cancelIdle = null;

            if (entry.pending === 0 && !entry.cancelFlush && this.peers.get(peer) === entry) {
                this.peers.delete(peer);
            }
        });
    }

    // Resolves to whether the server asked us to wait. Never rejects.
    async push(peer, messages, contentType) {

        try {

            const own = this.identity.publicKeyHex ?? await this.identity.exportPublicHex();
            const topic = await notifyTopic(this.identity, own, peer);

            const response = await this.transporter.transport({
                url: `${this.ntfyUrl}/${topic}`,
                options: {
                    method: "POST",
                    headers: {
                        "Title": messages === 1 ? "1 new message" : `${messages} new messages`,
                        "X-Tags": ntfyTag(contentType),
                    },
                    body: NTFY_PUSH.body,
                },
                timeout: NTFY_PUSH.timeout,
                maxBytes: NTFY_PUSH.maxBytes,
            });

            if (response.status === Status.TOO_MANY_REQUESTS) {
                const seconds = parseRetryAfter(response.headers?.[SmerpHeaders.retryAfter]);
                const waitMs = seconds === null ? NTFY_PUSH.defaultPauseMs : seconds * 1000;
                this.pausedUntil = Math.max(this.pausedUntil, this.clock.now() + waitMs);
                this.logger.warn("ntfy push rate limited", { waitMs });
                return true;
            }

            if (response.status !== 200) {
                this.logger.warn("ntfy push refused", { status: response.status });
            }
            else {
                this.logger.debug("ntfy push sent", { messages });
            }
        }
        catch (error) {
            this.logger.warn("ntfy push failed", { reason: error.message });
        }

        return false;
    }
}
