import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const ORIGIN = "https://top-up-pozn.onrender.com";
const BASE = "https://jubaly.com";
const cors = {
  "Access-Control-Allow-Origin": ORIGIN,
  "Access-Control-Allow-Methods": "GET, OPTIONS",
  "Access-Control-Allow-Headers": "apikey, authorization, content-type",
  "Access-Control-Max-Age": "86400",
  "Vary": "Origin",
};

function reply(data: unknown, status = 200, cacheControl = "no-store") {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...cors, "Content-Type": "application/json", "Cache-Control": cacheControl },
  });
}

function rfc3986(value: string) {
  return encodeURIComponent(value).replace(/[!'()*]/g, c =>
    "%" + c.charCodeAt(0).toString(16).toUpperCase()
  );
}

function canonicalQuery(params: URLSearchParams) {
  return [...params.entries()]
    .sort(([a, av], [b, bv]) => a === b ? av.localeCompare(bv) : a.localeCompare(b))
    .map(([k, v]) => rfc3986(k) + "=" + rfc3986(v))
    .join("&");
}

function hex(bytes: ArrayBuffer) {
  return [...new Uint8Array(bytes)].map(b => b.toString(16).padStart(2, "0")).join("");
}

async function signedRequest(route: string, params = new URLSearchParams()) {
  const apiKey = Deno.env.get("JUBALY_API_KEY")?.trim();
  const apiSecret = Deno.env.get("JUBALY_API_SECRET")?.trim();
  if (!apiKey || !apiSecret) throw new Error("Jubaly API credentials are missing from Edge Function secrets");

  const method = "GET";
  const timestamp = String(Math.floor(Date.now() / 1000));
  const nonceBytes = crypto.getRandomValues(new Uint8Array(18));
  const nonce = [...nonceBytes].map(b => b.toString(16).padStart(2, "0")).join("");
  const query = canonicalQuery(params);
  const rawBody = "";
  const message = [timestamp, method, route, query, nonce, rawBody].join("\n");

  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(apiSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(message)));
  const url = BASE + "/wp-json" + route + (query ? "?" + query : "");
  const upstream = await fetch(url, {
    method,
    headers: {
      "X-JBL-Key": apiKey,
      "X-JBL-Timestamp": timestamp,
      "X-JBL-Nonce": nonce,
      "X-JBL-Signature": signature,
      "Accept": "application/json",
    },
    signal: AbortSignal.timeout(18000),
  });
  const raw = await upstream.text();
  let data: any;
  try { data = raw ? JSON.parse(raw) : {}; }
  catch { throw new Error("Jubaly returned a non-JSON response (HTTP " + upstream.status + ")"); }
  if (!upstream.ok) {
    console.error("Jubaly catalog request failed", upstream.status, data?.code || data?.status || "unknown");
    return { ok: false, status: upstream.status, error: data?.message || data?.error || "Jubaly catalog request failed" };
  }
  return { ok: true, data };
}


let fxReferenceCache: { value: {usd_to_inr:number;usd_to_bdt:number;date:string;source:string}; expiresAt:number } | null = null;
async function getUsdReferenceRates() {
  if (fxReferenceCache && fxReferenceCache.expiresAt > Date.now()) return fxReferenceCache.value;
  const res = await fetch("https://api.frankfurter.dev/v2/rates?base=USD&quotes=INR,BDT", {
    headers: { "Accept": "application/json" },
    signal: AbortSignal.timeout(10000),
    cache: "no-store"
  });
  if (!res.ok) throw new Error("Live reference exchange rates are unavailable");
  const rows = await res.json();
  const list = Array.isArray(rows) ? rows : [rows];
  const rates: Record<string, number> = {};
  let rateDate = "";
  for (const row of list) {
    const quote = String(row?.quote || "").toUpperCase();
    const rate = Number(row?.rate);
    if ((quote === "INR" || quote === "BDT") && Number.isFinite(rate) && rate > 0) {
      rates[quote] = rate;
      if (String(row?.date || "") > rateDate) rateDate = String(row.date);
    }
  }
  if (!rates.INR || !rates.BDT) throw new Error("Required INR/BDT reference exchange rates are missing");
  const value = { usd_to_inr: rates.INR, usd_to_bdt: rates.BDT, date: rateDate, source: "Frankfurter reference rates" };
  fxReferenceCache = { value, expiresAt: Date.now() + 60 * 60 * 1000 };
  return value;
}
function supplierCostInr(cost: number, accountCurrency: string, jubalyUsdRate: unknown, fx: {usd_to_inr:number}) {
  const currency = String(accountCurrency || "").toUpperCase();
  if (!Number.isFinite(cost) || cost <= 0 || !Number.isFinite(fx.usd_to_inr) || fx.usd_to_inr <= 0) return null;
  if (currency === "INR") return cost;
  if (currency === "USD") return cost * fx.usd_to_inr;
  if (currency === "BDT") {
    const bdtPerUsd = Number(jubalyUsdRate);
    if (!Number.isFinite(bdtPerUsd) || bdtPerUsd <= 0) return null;
    return (cost / bdtPerUsd) * fx.usd_to_inr;
  }
  return null;
}

function customerFacingVariations(variations: any[], currency: string, jubalyUsdRate: unknown, fx: any, markup = 1.10) {
  const code = String(currency || "").toUpperCase();
  return (Array.isArray(variations) ? variations : []).map((variation: any) => {
    const safe = { ...variation };
    const cost = Number(variation.reseller_price);
    const costInr = supplierCostInr(cost, code, jubalyUsdRate, fx || {usd_to_inr:NaN});
    if (costInr !== null) safe.customer_price_inr = Math.ceil(costInr * markup);
    delete safe.reseller_price;
    return safe;
  });
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  const origin = req.headers.get("origin");
  if (origin && origin !== ORIGIN) return reply({ error: "Origin not allowed" }, 403);
  if (req.method !== "GET") return reply({ error: "Method not allowed" }, 405);

  try {
    const url = new URL(req.url);
    const action = url.searchParams.get("action") || "products";

    if (action === "products") {
      const params = new URLSearchParams();
      const search = url.searchParams.get("search");
      const pageRaw = url.searchParams.get("page") || "1";
      const page = Number(pageRaw);
      if (!Number.isInteger(page) || page < 1 || page > 1000) return reply({ error: "Invalid page" }, 400);
      if (search) params.set("search", search.slice(0, 120));
      params.set("page", String(page));
      const result = await signedRequest("/jubaly/v1/products", params);
      if (!result.ok) return reply(result, 502);
      // Public catalog browsing must never disclose reseller wholesale prices.
      const stripWholesale = (value: any): any => {
        if (Array.isArray(value)) return value.map(stripWholesale);
        if (!value || typeof value !== "object") return value;
        const safe: Record<string, any> = {};
        for (const [key, item] of Object.entries(value)) {
          if (key === "reseller_price" || key === "wholesale_price" || key === "cost_price") continue;
          safe[key] = stripWholesale(item);
        }
        return safe;
      };
      return reply({ ...result, data: stripWholesale(result.data) });
    }

    if (action === "all") {
      const first = await signedRequest("/jubaly/v1/products", new URLSearchParams({ page: "1" }));
      if (!first.ok) return reply(first, 502);
      const firstData = first.data?.data ?? first.data ?? {};
      const reportedPages = Number(firstData.total_pages || 1);
      if (!Number.isInteger(reportedPages) || reportedPages < 1 || reportedPages > 100) {
        return reply({ ok: false, error: "Jubaly catalog page count is outside the safe import limit; refusing to show an incomplete catalog." }, 502);
      }
      const totalPages = reportedPages;
      const allProducts = Array.isArray(firstData.products) ? [...firstData.products] : [];
      // Fetch remaining pages concurrently in small batches instead of waiting for each page serially.
      for (let batchStart = 2; batchStart <= totalPages; batchStart += 6) {
        const pageNumbers = Array.from({ length: Math.min(6, totalPages - batchStart + 1) }, (_, i) => batchStart + i);
        const results = await Promise.all(pageNumbers.map(async (page) => ({
          page,
          result: await signedRequest("/jubaly/v1/products", new URLSearchParams({ page: String(page) }))
        })));
        for (const item of results) {
          if (!item.result.ok) return reply({ ok: false, page: item.page, error: "Could not read all catalog pages" }, 502);
          const pageData = item.result.data?.data ?? item.result.data ?? {};
          if (Array.isArray(pageData.products)) allProducts.push(...pageData.products);
        }
      }
      const products = allProducts.map((p: any) => ({
        id: p.id,
        name: p.name,
        type: p.type,
        sku: p.sku || "",
        image: p.image || "",
        stock_status: p.stock_status || "",
        in_stock: p.in_stock !== false,
        purchasable: p.purchasable === true,
        api_orderable: p.api_orderable !== false,
        is_gift_card: p.is_gift_card === true,
        variation_count: Array.isArray(p.variations) ? p.variations.length : 0,
        required_fields: (Array.isArray(p.required_fields) ? p.required_fields : []).map((f: any) => ({ key: f.key, label: f.label, required: f.required })),
        secondary_title: p.info?.secondary_title || "",
        regions: p.info?.regions || ""
      }));
      return reply({
        ok: true,
        data: {
          usd_rate: firstData.usd_rate ?? null,
          total: firstData.total ?? products.length,
          total_pages: totalPages,
          returned: products.length,
          products
        }
      }, 200, "public, max-age=60, s-maxage=300, stale-while-revalidate=600");
    }

    if (action === "match") {
      const targets = [
        { key:"imo", name:"IMO Diamond", aliases:["imo diamond","imo"] },
        { key:"bigo", name:"Bigo Live Diamonds", aliases:["bigo live diamonds","bigo live"] },
        { key:"poppo", name:"Poppo Live Coins", aliases:["poppo live coins","poppo live"] },
        { key:"chamet", name:"Chamet", aliases:["chamet"] },
        { key:"telegram", name:"Telegram Stars & Premium", aliases:["telegram stars","telegram premium"] },
        { key:"truecaller", name:"Truecaller Premium", aliases:["truecaller premium"] },
        { key:"starmaker", name:"StarMaker Coins", aliases:["starmaker coins","starmaker"] },
        { key:"likee", name:"Likee Diamonds", aliases:["likee diamonds","likee"] },
        { key:"tango", name:"Tango Live", aliases:["tango live","tango"] },
        { key:"yoho", name:"YOHO Coins", aliases:["yoho coins","yoho"] },
        { key:"freefire", name:"Free Fire Diamonds", aliases:["free fire diamonds","free fire"] },
        { key:"bgmi", name:"BGMI UC", aliases:["bgmi uc","bgmi"] },
        { key:"pubg", name:"PUBG Mobile UC", aliases:["pubg mobile uc","pubg mobile"] },
        { key:"mlbb", name:"Mobile Legends Diamonds", aliases:["mobile legends diamonds","mobile legends","mlbb"] },
        { key:"itunes", name:"iTunes Gift Card", aliases:["itunes gift card","apple gift card"] },
        { key:"googleplay", name:"Google Play Gift Card", aliases:["google play gift card","google play"] },
        { key:"steam", name:"Steam Wallet", aliases:["steam wallet","steam gift card"] },
        { key:"netflix", name:"Netflix Subscription", aliases:["netflix subscription","netflix"] },
        { key:"fc-mobile", name:"FC Mobile (BD)", aliases:["fc mobile bd","fc mobile"] },
        { key:"genshin", name:"Genshin Impact (US)", aliases:["genshin impact us","genshin impact"] },
        { key:"super-sus", name:"Super Sus Goldstar", aliases:["super sus goldstar","super sus"] },
        { key:"blood-strike", name:"Blood Strike", aliases:["blood strike"] },
        { key:"honor-kings", name:"Honor of Kings (HOK)", aliases:["honor of kings","hok"] },
        { key:"razer-gold", name:"Razer Gold India", aliases:["razer gold india","razer gold"] },
        { key:"chatgpt-plus", name:"ChatGPT Plus Subscription", aliases:["chatgpt plus"] },
        { key:"canva-pro", name:"Canva Pro", aliases:["canva pro"] },
        { key:"efootball", name:"eFootball Top Up", aliases:["efootball"] },
        { key:"clash-of-clans", name:"Clash of Clans", aliases:["clash of clans"] },
        { key:"youtube-premium", name:"YouTube Premium", aliases:["youtube premium"] },
        { key:"tiktok-coins", name:"TikTok Coins", aliases:["tiktok coins"] },
        { key:"spotify", name:"Spotify Premium", aliases:["spotify premium","spotify"] }
      ];
      const normalize = (v: string) => v.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, " ").trim();
      const first = await signedRequest("/jubaly/v1/products", new URLSearchParams({ page:"1" }));
      if (!first.ok) return reply(first, 502);
      const firstData = first.data?.data ?? first.data ?? {};
      const pages = Math.max(1, Math.min(20, Number(firstData.total_pages || 1)));
      const all = Array.isArray(firstData.products) ? [...firstData.products] : [];
      for (let page=2; page<=pages; page++) {
        const next = await signedRequest("/jubaly/v1/products", new URLSearchParams({page:String(page)}));
        if (!next.ok) return reply({ok:false,page,error:"Could not read full supplier catalog"},502);
        const pd = next.data?.data ?? next.data ?? {};
        if (Array.isArray(pd.products)) all.push(...pd.products);
      }
      const matches = targets.map(t => {
        const aliases = t.aliases.map(normalize);
        const candidates = all.map((p:any) => {
          const name = normalize(p.name || "");
          const secondary = normalize(p.info?.secondary_title || "");
          const regions = String(p.info?.regions || "");
          let score = 0;
          for (const a of aliases) {
            if (name === a || secondary === a) score = Math.max(score,100);
            else if (name.includes(a) || a.includes(name) || secondary.includes(a) || a.includes(secondary)) score = Math.max(score,75);
            else {
              const tokens = a.split(" ").filter(Boolean);
              const overlap = tokens.filter((w:string)=>name.split(" ").includes(w)||secondary.split(" ").includes(w)).length;
              score = Math.max(score, tokens.length ? Math.round(overlap/tokens.length*60) : 0);
            }
          }
          return {id:p.id,name:p.name,secondary_title:p.info?.secondary_title||"",regions,stock_status:p.stock_status||"",purchasable:p.purchasable===true,variation_count:Array.isArray(p.variations)?p.variations.length:0,score};
        }).filter((p:any)=>p.score>=45).sort((a:any,b:any)=>b.score-a.score).slice(0,5);
        return {key:t.key,site_product:t.name,candidates};
      });
      return reply({ok:true,data:{usd_rate:firstData.usd_rate??null,total_supplier_products:all.length,site_products:targets.length,matches}});
    }

    if (action === "me" || action === "wallet") {
      return reply({ error: "This account endpoint is private and unavailable publicly." }, 404);
    }

    if (action === "details") {
      const rawIds = url.searchParams.get("ids") || "";
      const ids = [...new Set(rawIds.split(",").map(x => x.trim()).filter(Boolean))];
      if (!ids.length || ids.length > 20 || ids.some(id => !/^[A-Za-z0-9_-]{1,80}$/.test(id))) {
        return reply({ error: "Provide 1 to 20 valid comma-separated product IDs" }, 400);
      }
      const products = [];
      for (const id of ids) {
        const result = await signedRequest("/jubaly/v1/products/" + encodeURIComponent(id));
        if (!result.ok) {
          products.push({ requested_id: id, ok: false, error: result.error || "Product lookup failed" });
          continue;
        }
        const d = result.data?.data ?? result.data ?? {};
        const product = d?.product ?? d;
        products.push({
          ok: true,
          id: product.id ?? id,
          name: product.name ?? "",
          type: product.type ?? "",
          sku: product.sku ?? "",
          stock_status: product.stock_status ?? "",
          purchasable: product.purchasable === true,
          api_orderable: product.api_orderable !== false,
          is_gift_card: product.is_gift_card === true,
          required_fields: Array.isArray(product.required_fields) ? product.required_fields : [],
          variations: customerFacingVariations(product.variations, "", null, null),
        });
      }
      return reply({ ok: true, data: { count: products.length, products } });
    }

    if (action === "product") {
      const id = url.searchParams.get("id") || "";
      if (!/^[A-Za-z0-9_-]{1,80}$/.test(id)) return reply({ error: "Invalid product ID" }, 400);
      // Fetch product, reseller account currency and reference FX concurrently.
      // FX is independent of the two Jubaly requests; serial waiting made first-time
      // package loads unnecessarily slow, especially on cold Edge Function instances.
      const [result, meResult, customerFx] = await Promise.all([
        signedRequest("/jubaly/v1/products/" + encodeURIComponent(id)),
        signedRequest("/jubaly/v1/me"),
        getUsdReferenceRates()
      ]);
      if (!result.ok) return reply(result, 502);
      if (!meResult.ok) return reply(meResult, 502);
      const rawData = result.data?.data ?? result.data ?? {};
      const product = rawData.product ?? rawData;
      const me = meResult.data?.data ?? meResult.data ?? {};
      const currency = me.account_currency || me.currency || "";
      const safeProduct = {
        ...product,
        variations: customerFacingVariations(product.variations, currency, me.usd_rate, customerFx, ["176258", "1077201"].includes(String(product.id)) ? 1.05 : 1.10),
        reseller_account_currency: currency,
        reseller_usd_rate: me.usd_rate || null,
        customer_fx: customerFx
      };
      return reply({ ok: true, data: { product: safeProduct } }, 200, "public, max-age=20, s-maxage=30, stale-while-revalidate=120");
    }

    return reply({ error: "Unknown action. Use products or product." }, 400);
  } catch (error) {
    console.error("Jubaly catalog proxy error", error instanceof Error ? error.message : "unknown");
    return reply({ error: "Jubaly catalog is temporarily unavailable" }, 503);
  }
});