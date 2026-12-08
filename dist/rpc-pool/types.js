/** The only error kind the pool throws, generic on purpose: no URL, host or key ever appears in `message`. */
export class RpcPoolError extends Error {
    code;
    /** JSON-RPC error code when the node itself rejected the request (code === "request"). */
    rpcCode;
    constructor(code, message, rpcCode) {
        super(message);
        this.name = "RpcPoolError";
        this.code = code;
        this.rpcCode = rpcCode;
    }
}
/**
 * A send that may have been processed (timeout, dropped connection, 5xx after the body left) on every route.
 * The transaction might land: poll `signature`; never re-sign it with a fresh blockhash until the old one has expired.
 */
export class SendAmbiguousError extends RpcPoolError {
    signature;
    constructor(signature) {
        super("unavailable", "send outcome unknown on every route; poll the signature before re-sending");
        this.name = "SendAmbiguousError";
        this.signature = signature;
    }
}
