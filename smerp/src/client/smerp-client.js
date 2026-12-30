/* This Source Code Form is subject to the terms of the Mozilla Public
 * License, v. 2.0. If a copy of the MPL was not distributed with this
 * file, You can obtain one at https://mozilla.org/MPL/2.0/. */

import {
    PrivateIdentity,
    PublicIdentity,
    ContentTypes,
    encrypt,
    envelopeHash,
    notifyTopic,
    insist,
} from "../../../smep/src/internal.js";
import { StorageMemory } from "../storage/storage-memory.js";
import { TransportDefault } from "../transport/transport-default.js";
import { Logger } from "../log/logger.js";
import { RealClock } from "../lib/clock.js";
import { EventBus, EventTypes } from "../event/event-bus.js";
import { Scheduler } from "../sync/scheduler.js";
import { RelaySession, relayState } from "../session/relay-session.js";
import { Ingestor } from "../ingest/ingestor.js";
import { NotStartedError, DispatchError } from "./errors.js";
import { NtfyNotifier, parseNtfyUrl } from "../notify/ntfy-notifier.js";

export const ClientStatus = Object.freeze({
    STOPPED: "stopped",
    STARTING: "starting",
    RUNNING: "running",
    STOPPING: "stopping",
});

// Changes to these alone are saved but not announced: every sync makes one.
const QUIET_FIELDS = Object.freeze(["lastSuccessAt", "lastFailureAt"]);

export class SmerpClient {

    constructor({
        identity,
        transporter = TransportDefault,
        storage = new StorageMemory(),
        clock = RealClock,
        debug = false,
        logger = null,
        syncIntervalMs = 60 * 1000,
        concurrency = Scheduler.DEFAULTS.concurrency,
        notify = false,
        ntfyUrl = "https://ntfy.sh",
    }) {

        insist(identity, PrivateIdentity);
        insist(notify, "boolean");

        this.identity = identity;
        this.transporter = transporter;
        this.storage = storage;
        this.logger = logger ?? new Logger({ enabled: debug, clock });
        this.clock = clock;
        this.syncIntervalMs = syncIntervalMs;
        this.concurrency = concurrency;
        this.notify = notify;
        this.ntfyUrl = parseNtfyUrl(ntfyUrl);
        this.notifier = null;

        this.eventBus = new EventBus();
        this.status = ClientStatus.STOPPED;
        this.publicKeyHex = identity.publicKeyHex;

        this.ingestor = null;
        this.scheduler = null;
        this.sessions = new Map();
        this.syncing = null;
        this.relayChanges = Promise.resolve();
        this.syncIntervalId = null;
    }

    async start() {

        if (this.status !== ClientStatus.STOPPED) {
            return;
        }

        this.setStatus(ClientStatus.STARTING);

        try {

            await this.storage.init();

            this.ingestor = new Ingestor({
                identity: this.identity,
                storage: this.storage,
                logger: this.logger,
                clock: this.clock,
                onEnvelope: envelope =>
                    this.publish({ type: EventTypes.ENVELOPE, envelope }),
                onConversation: (conversation, created) =>
                    this.publish({ type: EventTypes.CONVERSATION, conversation, created }),
                onRejected: ({ hash, reason, relayUrl }) =>
                    this.publish({ type: EventTypes.REJECTED, hash, reason, relayUrl }),
            });

            await this.buildSessions();

            if (this.notify) {
                this.notifier = new NtfyNotifier({
                    identity: this.identity,
                    transporter: this.transporter,
                    ntfyUrl: this.ntfyUrl,
                    clock: this.clock,
                    logger: this.logger,
                });
            }
        }
        catch (error) {
            this.ingestor = null;
            await this.storage.close();
            this.setStatus(ClientStatus.STOPPED);
            throw error;
        }

        this.setStatus(ClientStatus.RUNNING);

        this.logger.info("started", { publicKeyHex: this.publicKeyHex, relays: this.sessions.size });

        void this.sync();

        this.syncIntervalId = setInterval(() => void this.sync(), this.syncIntervalMs);
    }

    async stop() {

        if (this.status !== ClientStatus.RUNNING) {
            return;
        }

        this.setStatus(ClientStatus.STOPPING);

        clearInterval(this.syncIntervalId);
        this.syncIntervalId = null;

        this.notifier?.stop();
        this.notifier = null;

        await this.relayChanges;
        await this.stopSessions();
        await this.storage.close();

        this.scheduler = null;
        this.ingestor = null;

        this.setStatus(ClientStatus.STOPPED);

        this.logger.info("stopped");
    }

    sync() {

        this.assertRunning();

        const done = this.scheduler.wake();

        if (!this.syncing) {

            this.logger.debug("sync start");
            this.publish({ type: EventTypes.SYNC, phase: "start" });

            this.syncing = done.then(() => {
                this.syncing = null;
                this.logger.debug("sync end");
                this.publish({ type: EventTypes.SYNC, phase: "end" });
            });
        }

        return this.syncing;
    }

    // Resolves as soon as one relay accepts the envelope, so a relay that hangs
    // holds nothing up. The posts still running go on, listed as pending; one
    // that fails later is published as an ERROR with the envelope's hash.
    async send(recipientPublicKeyHex, plaintext, { contentType = defaultContentType(plaintext) } = {}) {

        this.assertRunning();

        insist(recipientPublicKeyHex, "string");

        if (!(typeof plaintext === "string" || plaintext instanceof Uint8Array)) {
            throw new TypeError("plaintext must be string or Uint8Array");
        }

        const sessions = [...this.sessions.values()];

        const recipient = await PublicIdentity.fromPublicHex(recipientPublicKeyHex);

        const envelopeBytes = await encrypt({
            sender: this.identity,
            recipient,
            plaintext,
            contentType,
        });

        const hash = await envelopeHash(envelopeBytes);

        const { delivered, failed, pending } = await this.postToAll(sessions, envelopeBytes, hash);

        this.logger.info("send", {
            hash,
            delivered,
            failed: failed.map(({ relayUrl, error }) => ({ relayUrl, reason: error.message })),
            pending,
        });

        if (delivered.length === 0) {
            throw new DispatchError(failed);
        }

        // stop() may have run while the relay answered; the envelope is sent.
        if (this.status === ClientStatus.RUNNING) {
            void this.sync();
        }

        this.pushNotification(recipientPublicKeyHex, contentType);

        return { hash, delivered, failed, pending };
    }

    // Resolves on the first relay that accepts, or once all have failed.
    async postToAll(sessions, envelopeBytes, hash) {

        const delivered = [];
        const failed = [];
        const pending = new Set(sessions.map(session => session.relayUrl));
        let reported = false;

        const posts = sessions.map(async session => {

            const { relayUrl } = session;

            try {
                await session.post(envelopeBytes);
                delivered.push(relayUrl);
            }
            catch (error) {

                failed.push({ relayUrl, error });

                if (reported) {
                    this.logger.warn("late send failure", { hash, relayUrl, reason: error.message });
                    this.publish({ type: EventTypes.ERROR, error, relayUrl, hash });
                }

                throw error;
            }
            finally {
                pending.delete(relayUrl);
            }
        });

        await Promise.any(posts).catch(() => {});

        reported = true;

        return { delivered: [...delivered], failed: [...failed], pending: [...pending] };
    }

    // Hands a sent message to the notifier, which batches the pushes. Best
    // effort: never awaited by send(), never throws. Only when notify is on,
    // and never for a note to self. The content type picks the push's emoji.
    pushNotification(recipientPublicKeyHex, contentType) {

        try {

            const recipient = recipientPublicKeyHex.toLowerCase();

            if (!this.notifier || recipient === this.publicKeyHex) {
                return;
            }

            this.notifier.messageSent(recipient, contentType);
        }
        catch (error) {
            this.logger.warn("ntfy push failed", { reason: error.message });
        }
    }

    // The topic a peer's client pushes to when it sends to us: what our phone
    // subscribes to, to get notified for this conversation.
    async notifyTopic(publicKeyHex) {

        this.assertRunning();

        return notifyTopic(this.identity, publicKeyHex, this.publicKeyHex);
    }

    on(eventType, callback) {
        return this.eventBus.subscribe(eventType, callback);
    }

    async envelopesGet(options = {}) {

        this.assertRunning();

        return this.storage.envelopesGet(options);
    }

    async conversationsGet(options = {}) {

        this.assertRunning();

        const conversations = await this.storage.conversationsGet(options);

        return conversations.sort(
            (a, b) => (b.lastMessageAt ?? 0) - (a.lastMessageAt ?? 0)
        );
    }

    async markRead(publicKeyHex) {

        this.assertRunning();

        return this.ingestor.markRead(publicKeyHex);
    }

    async renameConversation(publicKeyHex, name) {

        this.assertRunning();

        return this.ingestor.rename(publicKeyHex, name);
    }

    async relaysGet(options = {}) {

        this.assertRunning();

        return this.storage.relaysGet(options);
    }

    async relaysPut(relay) {

        this.assertRunning();

        insist(relay.relayUrl, "string");
        insist(relay.relayType, "string");

        return this.changeRelays(async () => {

            const [existing] = await this.storage.relaysGet({ relayUrl: relay.relayUrl });

            const stored = { ...(existing && relayState(existing)), ...relay };

            await this.storage.relaysPut(stored);

            this.publish({ type: EventTypes.RELAY, relay: stored, deleted: false });

            return stored.relayUrl;
        });
    }

    async relaysDelete({ relayUrl }) {

        this.assertRunning();

        insist(relayUrl, "string");

        return this.changeRelays(async () => {

            const [existing] = await this.storage.relaysGet({ relayUrl });

            if (!existing) {
                return 0;
            }

            await this.storage.relaysDelete({ relayUrl });

            this.publish({ type: EventTypes.RELAY, relay: existing, deleted: true });

            return 1;
        });
    }

    // Cancels the running requests, so a relay that hangs is not waited for,
    // but lets what was already received be stored. Afterwards a post still
    // running can't save its session's state.
    async stopSessions() {

        const stopped = this.scheduler.stop();

        for (const session of this.sessions.values()) {
            session.cancel();
        }

        await stopped;

        this.sessions = new Map();
    }

    changeRelays(write) {

        const run = this.relayChanges.then(async () => {
            await this.stopSessions();

            try {
                return await write();
            }
            finally {

                await this.buildSessions();

                this.logger.info("relays changed", { relays: this.sessions.size });

                if (this.status === ClientStatus.RUNNING) {
                    void this.sync();
                }
            }
        });

        this.relayChanges = run.catch(() => {});

        return run;
    }

    async buildSessions() {

        this.scheduler = new Scheduler({
            concurrency: this.concurrency,
            clock: this.clock,
            onError: (error, session) => {
                this.logger.warn("sync step failed", { relayUrl: session.relayUrl, reason: error.message });
                this.publish({ type: EventTypes.ERROR, error, relayUrl: session.relayUrl });
            },
            onCapped: session => {
                this.logger.info("sync step budget used", { relayUrl: session.relayUrl });
            },
        });

        const sessions = new Map();

        for (const relay of await this.storage.relaysGet()) {

            if (relay.disabled) {
                continue;
            }

            const session = new RelaySession({
                relay,
                identity: this.identity,
                transporter: this.transporter,
                logger: this.logger.child({ relayUrl: relay.relayUrl }),
                clock: this.clock,
                consume: frames => this.ingestor.ingest(frames, relay.relayUrl),
                save: state => this.saveRelayState(session, state),
            });

            sessions.set(relay.relayUrl, session);
            this.scheduler.add(session);
        }

        this.sessions = sessions;
    }

    async saveRelayState(session, state) {

        if (this.sessions.get(session.relayUrl) !== session) {
            return;
        }

        const [stored] = await this.storage.relaysGet({ relayUrl: session.relayUrl });

        if (!stored) {
            return;
        }

        const relay = { ...stored, ...state };

        await this.storage.relaysPut(relay);

        const changed = Object.keys(state)
            .some(field => !QUIET_FIELDS.includes(field) && state[field] !== stored[field]);

        if (changed) {
            this.publish({ type: EventTypes.RELAY, relay, deleted: false });
        }

        if (relay.failureCount > (stored.failureCount ?? 0)) {
            this.publish({
                type: EventTypes.ERROR,
                error: new Error(relay.lastFailureReason ?? "relay failure"),
                relayUrl: relay.relayUrl,
            });
        }
    }

    assertRunning() {

        if (this.status !== ClientStatus.RUNNING) {
            throw new NotStartedError();
        }
    }

    setStatus(status) {

        this.status = status;

        this.publish({ type: EventTypes.STATUS, status });
    }

    publish(event) {
        this.eventBus.publish(event);
    }
}

function defaultContentType(plaintext) {

    return typeof plaintext === "string"
        ? ContentTypes.TEXT_UTF8
        : ContentTypes.UNKNOWN;
}
