function defaultFactory() {
    const G = globalThis.WebSocket;
    if (!G)
        throw new Error("no WebSocket implementation: pass options.factory (e.g. from the ws package)");
    return (url) => new G(url);
}
function text(data) {
    if (typeof data === "string")
        return data;
    if (data instanceof ArrayBuffer)
        return new TextDecoder().decode(data);
    if (ArrayBuffer.isView(data))
        return new TextDecoder().decode(data);
    return String(data);
}
export class WebSocketAccountSource {
    id;
    url;
    opts;
    kind = "ws";
    constructor(id, url, opts = {}) {
        this.id = id;
        this.url = url;
        this.opts = opts;
    }
    async start(keys, onUpdate, onError, onAlive) {
        const factory = this.opts.factory ?? defaultFactory();
        const commitment = this.opts.commitment ?? "processed";
        const now = this.opts.now ?? Date.now;
        const heartbeat = this.opts.slotHeartbeat ?? true;
        const every = this.opts.heartbeatEveryMs ?? 1000;
        let ws;
        try {
            ws = factory(this.url);
        }
        catch {
            throw new Error(`stream ${this.id}: connect failed`);
        }
        const subToKey = new Map();
        const reqToKey = new Map(); // null = the slot heartbeat
        let pending = keys.length + (heartbeat ? 1 : 0);
        let started = false;
        let stopped = false;
        let lastAlive = 0;
        let reported = false; // error then close is one failure
        return await new Promise((resolve, reject) => {
            const fail = (why) => {
                if (stopped)
                    return;
                if (!started) {
                    stopped = true;
                    clearTimeout(timer);
                    try {
                        ws.close();
                    }
                    catch { /* already closed */ }
                    reject(new Error(`stream ${this.id}: ${why}`));
                }
                else {
                    if (reported)
                        return;
                    reported = true;
                    onError(new Error(`stream ${this.id}: ${why}`));
                }
            };
            const timer = setTimeout(() => fail("open/subscribe timeout"), this.opts.openTimeoutMs ?? 5000);
            const stop = () => {
                stopped = true;
                clearTimeout(timer);
                try {
                    ws.close();
                }
                catch { /* already closed */ }
            };
            const ready = () => {
                if (started || pending > 0)
                    return;
                started = true;
                clearTimeout(timer);
                resolve(stop);
            };
            ws.addEventListener("open", () => {
                let id = 1;
                for (const k of keys) {
                    reqToKey.set(id, k);
                    ws.send(JSON.stringify({ jsonrpc: "2.0", id: id++, method: "accountSubscribe", params: [k, { encoding: "base64", commitment }] }));
                }
                if (heartbeat) {
                    reqToKey.set(id, null);
                    ws.send(JSON.stringify({ jsonrpc: "2.0", id, method: "slotSubscribe", params: [] }));
                }
                ready(); // zero keys and no heartbeat
            });
            ws.addEventListener("message", (ev) => {
                let m;
                try {
                    m = JSON.parse(text(ev.data));
                }
                catch {
                    return;
                }
                if (m.id !== undefined && reqToKey.has(m.id)) {
                    if (m.error !== undefined || typeof m.result !== "number")
                        return fail("subscribe rejected");
                    const k = reqToKey.get(m.id);
                    if (k)
                        subToKey.set(m.result, k);
                    reqToKey.delete(m.id);
                    pending--;
                    return ready();
                }
                if (heartbeat && m.method === "slotNotification") {
                    const t = now();
                    if (onAlive && t - lastAlive >= every) {
                        lastAlive = t;
                        onAlive();
                    }
                    return;
                }
                if (m.method === "accountNotification" && m.params) {
                    const key = subToKey.get(m.params.subscription);
                    const r = m.params.result;
                    if (!key || !r?.value?.data || typeof r.context?.slot !== "number")
                        return;
                    onUpdate({ pubkey: key, slot: r.context.slot, data: r.value.data[0], source: this.id });
                }
            });
            ws.addEventListener("close", () => fail("socket closed"));
            ws.addEventListener("error", () => fail("socket error"));
        });
    }
}
