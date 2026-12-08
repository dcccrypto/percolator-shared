import { getSupabase } from "./client.js";
/**
 * Network for all DB writes/reads.
 *
 * Set via NETWORK env var on each service (devnet | mainnet).
 * Defaults to 'devnet' to prevent accidental mainnet writes on unset deployments.
 * Services MUST set NETWORK=mainnet explicitly for mainnet Railway environments.
 */
export function getNetwork() {
    const raw = process.env.NETWORK;
    if (raw === "mainnet")
        return "mainnet";
    return "devnet";
}
export async function getMarkets() {
    const { data, error } = await getSupabase()
        .from("markets")
        .select("*")
        .eq("network", getNetwork());
    if (error)
        throw error;
    return (data ?? []);
}
export async function getMarketBySlabAddress(slabAddress) {
    const { data, error } = await getSupabase()
        .from("markets")
        .select("*")
        .eq("slab_address", slabAddress)
        .eq("network", getNetwork())
        .single();
    if (error && error.code !== "PGRST116")
        throw error;
    return data ?? null;
}
export async function insertMarket(market) {
    const { error } = await getSupabase().from("markets").insert({
        ...market,
        network: getNetwork(),
    });
    // Ignore unique constraint violations (market already exists)
    if (error && error.code !== "23505") {
        throw error;
    }
}
export async function upsertMarketStats(stats) {
    const { error } = await getSupabase()
        .from("market_stats")
        .upsert(stats, { onConflict: "slab_address" });
    // Ignore FK violations (23503) — slab may not be in markets table yet
    if (error && error.code !== "23503")
        throw error;
}
export async function insertTrade(trade) {
    const { error } = await getSupabase().from("trades").insert({
        ...trade,
        network: getNetwork(),
    });
    // BH8: Ignore unique constraint violations (23505 = unique_violation)
    // This allows the TradeIndexer to safely retry without crashing on duplicates
    if (error && error.code !== "23505") {
        throw error;
    }
}
export async function tradeExistsBySignature(txSignature) {
    const { data, error } = await getSupabase()
        .from("trades")
        .select("id")
        .eq("tx_signature", txSignature)
        .eq("network", getNetwork())
        .limit(1);
    if (error)
        throw error;
    return (data?.length ?? 0) > 0;
}
export async function insertOraclePrice(price) {
    const { error } = await getSupabase().from("oracle_prices").insert({
        slab_address: price.slab_address,
        price_e6: price.price_e6,
        timestamp: price.timestamp,
        tx_signature: price.tx_signature ?? null,
        network: getNetwork(),
    });
    // Ignore FK violations (23503) — market may not be in DB yet
    if (error && error.code !== "23503")
        throw error;
}
export async function getRecentTrades(slabAddress, limit = 50) {
    let { data, error } = await getSupabase()
        .from("trades")
        .select("*")
        .eq("slab_address", slabAddress)
        .eq("network", getNetwork())
        .order("created_at", { ascending: false })
        .limit(limit);
    // PERC-8215: Fallback when network column migration not yet applied.
    // If the error mentions 'network', retry without the filter so trades remain available.
    // Remove once 20260329180000_add_network_column.sql is applied.
    if (error && error.message?.includes("network")) {
        console.warn("[getRecentTrades] PERC-8215: network column missing on trades — falling back to unfiltered query. " +
            "Apply 20260329180000_add_network_column.sql to fix.");
        const fallback = await getSupabase()
            .from("trades")
            .select("*")
            .eq("slab_address", slabAddress)
            .order("created_at", { ascending: false })
            .limit(limit);
        data = fallback.data;
        error = fallback.error;
    }
    if (error)
        throw error;
    return (data ?? []);
}
export async function get24hVolume(slabAddress) {
    const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
    let { data, error } = await getSupabase()
        .from("trades")
        .select("size")
        .eq("slab_address", slabAddress)
        .eq("network", getNetwork())
        .gte("created_at", since);
    // PERC-8215: Fallback when network column migration not yet applied.
    if (error && error.message?.includes("network")) {
        console.warn("[get24hVolume] PERC-8215: network column missing on trades — falling back to unfiltered query. " +
            "Apply 20260329180000_add_network_column.sql to fix.");
        const fallback = await getSupabase()
            .from("trades")
            .select("size")
            .eq("slab_address", slabAddress)
            .gte("created_at", since);
        data = fallback.data;
        error = fallback.error;
    }
    if (error)
        throw error;
    let total = 0n;
    for (const row of data ?? []) {
        // size is stored as string for BigInt precision
        try {
            const abs = BigInt(row.size) < 0n ? -BigInt(row.size) : BigInt(row.size);
            total += abs;
        }
        catch {
            total += BigInt(Math.abs(Number(row.size)));
        }
    }
    return { volume: total.toString(), tradeCount: (data ?? []).length };
}
export async function getGlobalRecentTrades(limit = 50) {
    let { data, error } = await getSupabase()
        .from("trades")
        .select("*")
        .eq("network", getNetwork())
        .order("created_at", { ascending: false })
        .limit(limit);
    // PERC-8215: Fallback when network column migration not yet applied.
    if (error && error.message?.includes("network")) {
        console.warn("[getGlobalRecentTrades] PERC-8215: network column missing on trades — falling back to unfiltered query. " +
            "Apply 20260329180000_add_network_column.sql to fix.");
        const fallback = await getSupabase()
            .from("trades")
            .select("*")
            .order("created_at", { ascending: false })
            .limit(limit);
        data = fallback.data;
        error = fallback.error;
    }
    if (error)
        throw error;
    return (data ?? []);
}
// #23: bound the DB read. Unlike every sibling "history" query in this file,
// this had no LIMIT at all — a caller passing a wide enough `sinceEpoch` could pull an
// unbounded number of rows from `oracle_prices` for a single slab. Default mirrors
// getFundingHistorySince's caller-overridable-limit shape; the default itself (unlike
// getFundingHistorySince, which has none) is what actually closes the gap, since a caller
// that (like every current caller) passes no limit must still get a bounded query.
const DEFAULT_PRICE_HISTORY_LIMIT = 1000;
export async function getPriceHistory(slabAddress, sinceEpoch, limit = DEFAULT_PRICE_HISTORY_LIMIT) {
    const { data, error } = await getSupabase()
        .from("oracle_prices")
        .select("*")
        .eq("slab_address", slabAddress)
        .eq("network", getNetwork())
        .gte("timestamp", sinceEpoch)
        .order("timestamp", { ascending: true })
        .limit(limit > 0 ? limit : DEFAULT_PRICE_HISTORY_LIMIT);
    if (error)
        throw error;
    return (data ?? []);
}
export async function insertFundingHistory(record) {
    const { error } = await getSupabase().from("funding_history").insert({
        ...record,
        network: getNetwork(),
    });
    if (error)
        throw error;
}
export async function getFundingHistory(slabAddress, limit = 100) {
    let { data, error } = await getSupabase()
        .from("funding_history")
        .select("*")
        .eq("market_slab", slabAddress)
        .eq("network", getNetwork())
        .order("timestamp", { ascending: false })
        .limit(limit);
    // PERC-8215: Fallback when network column migration not yet applied.
    // Remove once 20260329180000_add_network_column.sql is applied.
    if (error && error.message?.includes("network")) {
        console.warn("[getFundingHistory] PERC-8215: network column missing on funding_history — falling back to unfiltered query. " +
            "Apply 20260329180000_add_network_column.sql to fix.");
        const fallback = await getSupabase()
            .from("funding_history")
            .select("*")
            .eq("market_slab", slabAddress)
            .order("timestamp", { ascending: false })
            .limit(limit);
        data = fallback.data;
        error = fallback.error;
    }
    if (error)
        throw error;
    return data ?? [];
}
export async function getFundingHistorySince(slabAddress, sinceTimestamp, limit) {
    // #186: bound the DB read. Without a LIMIT, a far-past `since` matches every row for the
    // slab and forces a full per-slab scan + full materialization in the Node process on each
    // request. The caller passes its row cap here so the bound is enforced DB-side, not after.
    let query = getSupabase()
        .from("funding_history")
        .select("*")
        .eq("market_slab", slabAddress)
        .eq("network", getNetwork())
        .gte("timestamp", sinceTimestamp)
        .order("timestamp", { ascending: true });
    if (limit !== undefined && limit > 0)
        query = query.limit(limit);
    let { data, error } = await query;
    // PERC-8215: Fallback when network column migration not yet applied.
    // Remove once 20260329180000_add_network_column.sql is applied.
    if (error && error.message?.includes("network")) {
        console.warn("[getFundingHistorySince] PERC-8215: network column missing on funding_history — falling back to unfiltered query. " +
            "Apply 20260329180000_add_network_column.sql to fix.");
        let fallbackQuery = getSupabase()
            .from("funding_history")
            .select("*")
            .eq("market_slab", slabAddress)
            .gte("timestamp", sinceTimestamp)
            .order("timestamp", { ascending: true });
        if (limit !== undefined && limit > 0)
            fallbackQuery = fallbackQuery.limit(limit);
        const fallback = await fallbackQuery;
        data = fallback.data;
        error = fallback.error;
    }
    if (error)
        throw error;
    return data ?? [];
}
