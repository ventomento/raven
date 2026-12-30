import { encodeBatch, MAX_BATCH_BYTES } from "../../src/protocol/index.js";

export class VirtualClock {

    constructor(start = 1_000_000) {
        this.t = start;
        this.alarms = [];
    }

    now = () => this.t;

    timer = (ms, fn) => {

        const alarm = { at: this.t + ms, fn };

        this.alarms.push(alarm);

        return () => {
            this.alarms = this.alarms.filter(a => a !== alarm);
        };
    };

    advance(ms) {
        this.t += ms;
        this.#fireDue();
    }

    async drive(promise, { maxMs = 24 * 60 * 60 * 1000 } = {}) {

        let settled = false;
        promise.then(() => { settled = true; }, () => { settled = true; });

        const end = this.t + maxMs;

        for (let quiet = 0; quiet < 200; quiet++) {

            for (let i = 0; i < 20 && !settled; i++) {
                await tick();
            }

            if (settled) {
                return promise;
            }

            this.alarms.sort((a, b) => a.at - b.at);

            const next = this.alarms[0];

            if (next && next.at <= end) {
                this.t = Math.max(this.t, next.at);
                this.#fireDue();
                quiet = 0;
            }
        }

        throw new Error("VirtualClock.drive: promise did not settle");
    }

    #fireDue() {

        for (;;) {

            this.alarms.sort((a, b) => a.at - b.at);

            if (!(this.alarms[0]?.at <= this.t)) {
                return;
            }

            this.alarms.shift().fn();
        }
    }
}

export class FakeRelays {

    constructor(clock) {
        this.clock = clock;
        this.records = new Map();
        this.relayPkhs = new Map();
        this.requests = [];
        this.hook = null;
        this.batchSize = Infinity;
    }

    add(relayUrl, body) {

        const list = this.records.get(relayUrl) ?? [];
        list.push({ id: list.length + 1, body });
        this.records.set(relayUrl, list);
    }

    setRelayPkh(relayUrl, pkh) {
        this.relayPkhs.set(relayUrl, pkh);
    }

    transport = async (args) => {

        const response = await this.respond(args);
        const relayPkh = this.relayPkhs.get(new URL(args.url).origin);

        if (relayPkh) {
            response.headers = { "x-smerp-relay-pkh": relayPkh, ...response.headers };
        }

        return response;
    };

    async respond({ url, options = {}, signal }) {

        const parsed = new URL(url);

        const request = {
            relayUrl: parsed.origin,
            method: options.method ?? "GET",
            cursor: Number(parsed.searchParams.get("cursor")),
            signed: parsed.searchParams.has("sig"),
            headers: options.headers ?? {},
            body: options.body,
            url,
            signal,
            at: this.clock.now(),
        };

        this.requests.push(request);

        const override = await this.hook?.(request);

        if (override) {
            return { headers: {}, body: new Uint8Array(0), ...override };
        }

        if (request.method === "POST") {
            return { status: 200, headers: {}, body: new Uint8Array(0) };
        }

        const batch = [];
        let size = 0;

        for (const record of this.records.get(request.relayUrl) ?? []) {

            if (record.id <= request.cursor) {
                continue;
            }

            if (
                batch.length === this.batchSize ||
                (batch.length > 0 && size + record.body.byteLength > MAX_BATCH_BYTES)
            ) {
                break;
            }

            batch.push(record);
            size += record.body.byteLength;
        }

        if (batch.length === 0) {
            return { status: 204, headers: {}, body: new Uint8Array(0) };
        }

        return {
            status: 200,
            headers: { "x-smerp-cursor": String(batch[batch.length - 1].id) },
            body: encodeBatch(batch.map(record => record.body)),
        };
    }

    requestsTo(relayUrl) {
        return this.requests.filter(r => r.relayUrl === relayUrl);
    }
}

export const tick = () => new Promise(resolve => setImmediate(resolve));

// A relay that never answers: the request ends only when its signal aborts.
export const hang = ({ signal }) => new Promise((resolve, reject) => {
    signal?.addEventListener("abort", () => reject(new Error("aborted")));
});
