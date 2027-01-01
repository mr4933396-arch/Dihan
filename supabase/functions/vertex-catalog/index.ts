import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const ORIGIN = "https://top-up-pozn.onrender.com";
const SUPABASE_URL = Deno.env.get("SUPABASE_URL") || "https://ghjzqytxqushxvjlvkls.supabase.co";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") || "";
const cors = {
  "Access-Control-Allow-Origin": ORIGIN,
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "apikey, authorization, content-type, x-catalog-cron-token",
  "Access-Control-Max-Age": "86400",
  "Vary": "Origin",
};

function reply(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json", "Cache-Control": "no-store" },
  });
}

async function vertexJson(path: string) {
  const rawKey = Deno.env.get("VERTEX_BAZAAR_API_KEY");
  if (!rawKey) throw new Error("Vertex Bazaar API key is not configured");
  const key = rawKey.trim();
  if (!key || /[^\x20-\x7E]/.test(key)) throw new Error("Vertex Bazaar API key format issue");
  const response = await fetch("https://vertexbazaar.com" + path, {
    method: "GET",
    headers: { "X-Api-Key": key, "Accept": "application/json" },
    signal: AbortSignal.timeout(15000),
  });
  const raw = await response.text();
  let data: any;
  try { data = raw ? JSON.parse(raw) : {}; }
  catch { throw new Error("Vertex Bazaar returned an invalid response"); }
  if (!response.ok) {
    const error = new Error("Vertex Bazaar catalog request failed");
    (error as any).status = response.status;
    throw error;
  }
  return data;
}

function adaptProductPricing(data: any) {
  const product = data?.data?.product ?? data?.product;
  if (!product || !Array.isArray(product.variations)) return data;
  // Convert Vertex USDT reseller cost to INR using the current site rate.
  // Retail margins: IMO 4%, Chamet 5%, other selected Vertex products 10%.
  // Never treat the catalog's usdt_rate as an INR exchange rate.
  if (["137", "120", "121", "138", "134"].includes(String(product.id))) {
    for (const variation of product.variations) {
      const cost = Number(variation.reseller_price_usdt ?? variation.reseller_price);
      if (!Number.isFinite(cost) || cost <= 0) {
        variation.customer_price_inr = null;
        variation.supplier_cost_inr = null;
        continue;
      }
      variation.supplier_cost_inr = Math.round(cost * 104 * 100) / 100;
      const id = String(product.id);
      const margin = id === "137" ? 1.04 : id === "138" ? 1.05 : 1.10;
      variation.customer_price_inr = Math.ceil(cost * 104 * margin);
      variation.supplier_key = "vertex";
    }
  }
  return data;
}

function publicCatalog(data: any): any {
  if (Array.isArray(data)) return data.map(publicCatalog);
  if (!data || typeof data !== "object") return data;
  const safe: Record<string, any> = {};
  for (const [key, value] of Object.entries(data)) {
    if (["reseller_price", "reseller_price_usdt", "supplier_cost_inr", "wholesale_price", "cost_price"].includes(key)) continue;
    safe[key] = publicCatalog(value);
  }
  return safe;
}

function cacheHeaders() {
  if (!SERVICE_KEY) throw new Error("Supabase service role key is unavailable in Edge Function environment");
  return { "apikey": SERVICE_KEY, "Authorization": "Bearer " + SERVICE_KEY, "Content-Type": "application/json" };
}

async function readCache(key: string) {
  const url = new URL(SUPABASE_URL + "/rest/v1/vertex_catalog_cache");
  url.searchParams.set("cache_key", "eq." + key);
  url.searchParams.set("select", "payload,content_hash,fetched_at");
  const response = await fetch(url, { headers: cacheHeaders(), signal: AbortSignal.timeout(8000) });
  if (!response.ok) throw new Error("Catalog cache read failed");
  const rows = await response.json();
  return Array.isArray(rows) && rows.length ? rows[0] : null;
}

async function writeCache(key: string, payload: any) {
  const serialized = JSON.stringify(payload);
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(serialized));
  const hash = Array.from(new Uint8Array(digest)).map(x => x.toString(16).padStart(2, "0")).join("");
  const previous = await readCache(key);
  if (previous?.content_hash === hash) {
    const updateUrl = new URL(SUPABASE_URL + "/rest/v1/vertex_catalog_cache");
    updateUrl.searchParams.set("cache_key", "eq." + key);
    const touch = await fetch(updateUrl, {
      method: "PATCH",
      headers: { ...cacheHeaders(), "Prefer": "return=minimal" },
      body: JSON.stringify({ fetched_at: new Date().toISOString() }),
      signal: AbortSignal.timeout(8000),
    });
    if (!touch.ok) throw new Error("Catalog cache timestamp update failed");
    return false;
  }
  const response = await fetch(SUPABASE_URL + "/rest/v1/vertex_catalog_cache?on_conflict=cache_key", {
    method: "POST",
    headers: { ...cacheHeaders(), "Prefer": "resolution=merge-duplicates,return=minimal" },
    body: JSON.stringify({ cache_key: key, payload, content_hash: hash, fetched_at: new Date().toISOString() }),
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error("Catalog cache write failed");
  return true;
}

async function getOrFetch(key: string, path: string, transform?: (data: any) => any, maxAgeMs = Number.POSITIVE_INFINITY) {
  let cached: any = null;
  try { cached = await readCache(key); } catch (error) { console.error("Cache read warning", error); }
  if (cached?.payload) {
    const age = Date.now() - new Date(cached.fetched_at).getTime();
    if (age <= maxAgeMs) return cached.payload;
  }
  try {
    const fresh = await vertexJson(path);
    const output = transform ? transform(fresh) : fresh;
    try { await writeCache(key, output); } catch (error) { console.error("Cache write warning", error); }
    return output;
  } catch (error) {
    if (cached?.payload) {
      console.warn("Vertex unavailable; serving last saved product details", key);
      return cached.payload;
    }
    throw error;
  }
}

async function getCronToken() {
  if (!SERVICE_KEY) throw new Error("Service role key unavailable");
  const response = await fetch(SUPABASE_URL + "/rest/v1/rpc/get_vertex_catalog_cron_token", {
    method: "POST",
    headers: { "apikey": SERVICE_KEY, "Authorization": "Bearer " + SERVICE_KEY, "Content-Type": "application/json" },
    body: "{}",
    signal: AbortSignal.timeout(8000),
  });
  if (!response.ok) throw new Error("Could not validate catalog scheduler");
  return await response.json();
}

function pageInfo(payload: any) {
  return payload?.data ?? payload ?? {};
}

async function mapLimit<T>(items: T[], limit: number, worker: (item: T) => Promise<void>) {
  let next = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= items.length) return;
      await worker(items[index]);
    }
  });
  await Promise.all(runners);
}

async function refreshCatalog() {
  let changed = 0;
  let pagesSaved = 0;
  let productsSeen = 0;
  const groups = ["top_up", "digital_gift_card"];

  for (const group of groups) {
    const first = await vertexJson("/api/v1/reseller/products?group=" + encodeURIComponent(group) + "&page=1");
    const firstInfo = pageInfo(first);
    const firstRows = Array.isArray(firstInfo.products) ? firstInfo.products : [];
    if (await writeCache("products:" + group + ":1", first)) changed++;
    pagesSaved++;
    productsSeen += firstRows.length;

    const perPage = Number(firstInfo.per_page || firstInfo.limit || 0);
    const total = Number(firstInfo.total || 0);
    const lastPage = Number(firstInfo.last_page || firstInfo.total_pages || 0);
    const pageCount = Math.max(1, Math.min(100, lastPage || (perPage > 0 && total > 0 ? Math.ceil(total / perPage) : 1)));

    for (let page = 2; page <= pageCount; page++) {
      const payload = await vertexJson("/api/v1/reseller/products?group=" + encodeURIComponent(group) + "&page=" + page);
      if (await writeCache("products:" + group + ":" + page, payload)) changed++;
      pagesSaved++;
      const info = pageInfo(payload);
      if (Array.isArray(info.products)) productsSeen += info.products.length;
    }
  }

  const categories = await vertexJson("/api/v1/reseller/categories");
  if (await writeCache("categories", categories)) changed++;

  const result = {
    ok: true,
    groups: groups.length,
    pages_saved: pagesSaved,
    products_seen: productsSeen,
    product_details: "Refreshed live when a customer opens a product; last saved details are used if Vertex is unavailable",
    changed_cache_entries: changed,
    synced_at: new Date().toISOString()
  };
  try { await writeCache("sync_status", result); } catch (error) { console.error("Sync status could not be saved", error); }
  return result;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const origin = req.headers.get("origin");
  if (origin && origin !== ORIGIN) return reply({ error: "Origin not allowed" }, 403);

  try {
    const url = new URL(req.url);
    const action = url.searchParams.get("action") || "categories";

    if (action === "refresh") {
      if (req.method !== "POST") return reply({ error: "Method not allowed" }, 405);
      const supplied = req.headers.get("x-catalog-cron-token") || "";
      const expected = await getCronToken();
      if (typeof expected !== "string" || !expected || supplied.length !== expected.length || supplied !== expected) {
        return reply({ error: "Unauthorized scheduler request" }, 401);
      }
      return reply(await refreshCatalog());
    }

    if (req.method !== "GET") return reply({ error: "Method not allowed" }, 405);
    if (action === "categories") return reply(await getOrFetch("categories", "/api/v1/reseller/categories"));

    if (action === "products") {
      const group = url.searchParams.get("group") || "top_up";
      if (!["top_up", "digital_gift_card"].includes(group)) return reply({ error: "Invalid product group" }, 400);
      const rawPage = Number(url.searchParams.get("page") || "1");
      const page = Number.isInteger(rawPage) && rawPage >= 1 && rawPage <= 1000 ? rawPage : 1;
      const path = "/api/v1/reseller/products?group=" + encodeURIComponent(group) + "&page=" + page;
      return reply(await getOrFetch("products:" + group + ":" + page, path));
    }

    if (action === "product") {
      const id = url.searchParams.get("id") || "";
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) return reply({ error: "Invalid product ID" }, 400);
      const path = "/api/v1/reseller/products/" + encodeURIComponent(id);
      if (url.searchParams.get("fresh") === "1") {
        const fresh = adaptProductPricing(await vertexJson(path));
        try { await writeCache("product:" + id, fresh); } catch (error) { console.error("Fresh product cache write warning", error); }
        return reply(publicCatalog(fresh));
      }
      return reply(publicCatalog(await getOrFetch("product:" + id, path, adaptProductPricing, 60_000)));
    }

    return reply({ error: "Unknown action. Use categories, products, product, or POST refresh." }, 400);
  } catch (error) {
    console.error("Vertex catalog proxy error", error);
    const status = Number((error as any)?.status) || 503;
    return reply({ error: error instanceof Error ? error.message : "Catalog service unavailable" }, status >= 400 && status < 600 ? status : 503);
  }
});