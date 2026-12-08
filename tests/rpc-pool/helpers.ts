import bs58 from "bs58";

export interface Call { url: string; method: string; params: unknown[]; aborted: () => boolean }
export type Handler = (call: Call, body: { id: number; method: string; params: unknown[] }) => Promise<Response> | Response;

export const json = (result: unknown, id = 1) => new Response(JSON.stringify({ jsonrpc: "2.0", id, result }), { status: 200 });
export const rpcErr = (code: number, message: string, id = 1) => new Response(JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } }), { status: 200 });
export const status = (s: number, headers: Record<string, string> = {}) => new Response("{}", { status: s, headers });
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Fake fetch routed by URL; honours the abort signal like the real one. */
export function fakeFetch(handlers: Record<string, Handler>) {
  const calls: Call[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body)) as { id: number; method: string; params: unknown[] };
    const signal = init.signal as AbortSignal;
    const call: Call = { url, method: body.method, params: body.params, aborted: () => signal.aborted };
    calls.push(call);
    const h = handlers[url];
    if (!h) throw new Error("no handler");
    const p = Promise.resolve(h(call, body));
    return await new Promise<Response>((resolve, reject) => {
      const onAbort = () => reject(new DOMException("aborted", "AbortError"));
      if (signal.aborted) return onAbort();
      signal.addEventListener("abort", onAbort, { once: true });
      p.then(resolve, reject);
    });
  }) as unknown as typeof fetch;
  return { impl, calls, urls: () => calls.map((c) => c.url) };
}

export const A = "https://a.example/KEYAAAA1111";
export const B = "https://b.example/?api-key=KEYBBBB2222";
export const C = "https://c.example/KEYCCCC3333";

/** A syntactically valid signed-tx prefix: 1 signature (64 bytes of `fill`) + some payload. */
export function fakeTx(fill = 7): { raw: Uint8Array; signature: string } {
  const sig = new Uint8Array(64).fill(fill);
  const raw = new Uint8Array(65 + 40);
  raw[0] = 1;
  raw.set(sig, 1);
  return { raw, signature: bs58.encode(sig) };
}
