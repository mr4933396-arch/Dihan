import express from "express";
import cors from "cors";
import helmet from "helmet";
import crypto from "node:crypto";

const app = express();
const PORT = process.env.PORT || 10000;
const API_BASE = "https://licensemanager.site/api/v1/";
const allowedOrigins = new Set([
  "https://panel-seller.onrender.com",
  "http://localhost:5173",
  "http://localhost:3000"
]);

app.use(helmet());
app.use(cors({ origin(origin, callback) {
  if (!origin || allowedOrigins.has(origin)) return callback(null, true);
  return callback(new Error("Origin not allowed"));
}}));
app.use(express.json({ limit: "32kb", verify: (req, _res, buf) => { req.rawBody = Buffer.from(buf); } }));

function supabaseConfig() {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) return null;
  return { url: url.replace(/\/$/, ""), key };
}

async function supabaseRequest(path, options = {}) {
  const config = supabaseConfig();
  if (!config) {
    const err = new Error("Supabase server credentials are not configured.");
    err.status = 503;
    throw err;
  }
  const response = await fetch(new URL(path, config.url + "/"), {
    ...options,
    headers: {
      apikey: config.key,
      Authorization: `Bearer ${config.key}`,
      Accept: "application/json",
      ...(options.headers || {})
    }
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) {
    const err = new Error("Supabase database request failed.");
    err.status = 502;
    throw err;
  }
  return body;
}

async function supplierGet(path) {
  const token = process.env.PANEL_API_KEY;
  if (!token) {
    const err = new Error("PANEL_API_KEY is not configured on the panel-seller-api service.");
    err.status = 503;
    throw err;
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);
  try {
    const response = await fetch(new URL(path, API_BASE), {
      method: "GET",
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json" },
      signal: controller.signal
    });
    const body = await response.json().catch(() => null);
    if (!response.ok) {
      const err = new Error(body?.message || body?.error?.message || body?.error || "Supplier API request failed.");
      err.status = 502;
      throw err;
    }
    return body;
  } finally {
    clearTimeout(timeout);
  }
}

app.get("/health", (_req, res) => res.json({ ok: true, service: "panel-seller-api" }));

app.get("/api/db-health", async (_req, res) => {
  try {
    await supabaseRequest("rest/v1/orders?select=id&limit=1");
    res.json({ ok: true, database: "connected" });
  } catch (error) {
    res.status(error.status || 503).json({
      ok: false,
      database: supabaseConfig() ? "unavailable" : "credentials_missing",
      error: error.message
    });
  }
});

app.get("/api/catalog", async (_req, res) => {
  const startedAt = Date.now();
  console.log("[catalog] request received");
  try {
    const response = await supplierGet("catalog.php");
    console.log("[catalog] supplier response received", { ms: Date.now() - startedAt, hasData: !!response, keys: response && typeof response === "object" ? Object.keys(response) : [] });
    if (!response || typeof response !== "object") {
      return res.status(502).json({ error: "Invalid supplier catalog response." });
    }
    const data = response.data && typeof response.data === "object" ? response.data : response;
    const groups = Array.isArray(data.groups) ? data.groups : [];
    res.json({
      summary: data.summary || {},
      filters: data.filters || {},
      groups: groups.map(group => ({
        group_name: group.group_name || "Unnamed group",
        category: group.category || group.category_name || "",
        logo_url: group.logo_url || group.image_url || group.icon_url || group.logo || group.image || group.icon || "",
        count: group.count ?? (Array.isArray(group.products) ? group.products.length : 0),
        applications: Array.isArray(group.applications) ? group.applications : [],
        devices: Array.isArray(group.devices) ? group.devices : [],
        status: group.status || {},
        products: Array.isArray(group.products) ? group.products.map(product => ({
          id: product.id,
          name: product.name || "Unnamed package",
          logo_url: product.logo_url || product.image_url || product.icon_url || product.logo || product.image || product.icon || "",
          image_url: product.image_url || product.logo_url || product.icon_url || product.image || product.logo || product.icon || "",
          icon_url: product.icon_url || product.logo_url || product.image_url || product.icon || product.logo || product.image || "",
          price: product.price ?? null,
          in_stock: product.in_stock ?? false,
          stock_count: product.stock_count ?? 0,
          supports_v1: product.supports_v1 ?? false,
          supports_v2: product.supports_v2 ?? false,
          requires_android_id: product.requires_android_id ?? false,
          product_status: product.product_status || ""
        })) : []
      }))
    });
  } catch (error) {
    console.error("[catalog] failed", { ms: Date.now() - startedAt, name: error.name, message: error.message });
    res.status(error.status || 502).json({ error: error.name === "AbortError" ? "Supplier API timed out." : error.message });
  }
});



async function supplierPost(path, payload) {
  const token = process.env.PANEL_API_KEY;
  if (!token) { const err = new Error("Supplier API key is not configured."); err.status = 503; throw err; }
  const response = await fetch(new URL(path, API_BASE), {
    method: "POST",
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json" },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(30000)
  });
  const body = await response.json().catch(() => null);
  if (!response.ok || body?.ok === false) {
    const err = new Error(body?.error?.message || body?.message || "Supplier rejected the order.");
    err.status = 502; throw err;
  }
  return body;
}

async function famRequest(path, options = {}) {
  const key = process.env.FAMGATEWAY_API_KEY;
  if (!key) { const err = new Error("FamGateway API key is not configured."); err.status = 503; throw err; }
  const response = await fetch("https://famgateway.in/api/" + path, {
    ...options,
    headers: { "X-Api-Key": key, Accept: "application/json", ...(options.headers || {}) },
    signal: AbortSignal.timeout(20000)
  });
  const body = await response.json().catch(() => null);
  if (!response.ok) { const err = new Error(body?.message || "FamGateway request failed."); err.status = 502; throw err; }
  return body;
}

async function getOrder(id) {
  const rows = await supabaseRequest(`rest/v1/orders?id=eq.${encodeURIComponent(id)}&select=*&limit=1`);
  return rows?.[0] || null;
}

async function fulfilPaidOrder(order) {
  if (order.fulfillment_status === "completed") return order.supplier_response;
  const claimed = await fetch(new URL(`rest/v1/orders?id=eq.${encodeURIComponent(order.id)}&fulfillment_status=eq.pending`, supabaseConfig().url + "/"), {
    method: "PATCH",
    headers: { apikey: supabaseConfig().key, Authorization: `Bearer ${supabaseConfig().key}`, "Content-Type": "application/json", Prefer: "return=representation" },
    body: JSON.stringify({ fulfillment_status: "processing", updated_at: new Date().toISOString() })
  });
  const claimRows = await claimed.json().catch(() => []);
  if (!claimed.ok) throw new Error("Could not reserve order fulfillment.");
  if (!Array.isArray(claimRows) || claimRows.length === 0) {
    const latest = await getOrder(order.id);
    if (latest?.fulfillment_status === "completed") return latest.supplier_response;
    throw new Error("Order fulfillment is already processing. Please check again shortly.");
  }
  try {
    const generated = await supplierPost("generate.php", { product_id: Number(order.product_id), quantity: Number(order.quantity || 1) });
    await supabaseRequest(`rest/v1/orders?id=eq.${encodeURIComponent(order.id)}`, {
      method: "PATCH", headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify({ fulfillment_status: "completed", supplier_response: generated, updated_at: new Date().toISOString() })
    });
    return generated;
  } catch (error) {
    await supabaseRequest(`rest/v1/orders?id=eq.${encodeURIComponent(order.id)}`, {
      method: "PATCH", headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify({ fulfillment_status: "failed", supplier_response: { error: error.message }, updated_at: new Date().toISOString() })
    }).catch(() => {});
    throw error;
  }
}

app.post("/api/orders", async (req, res) => {
  try {
    const { product_id, customer_name, customer_phone, customer_email = "", display_currency = "INR" } = req.body || {};
    if (!/^\\d+$/.test(String(product_id || ""))) return res.status(400).json({ error: "Invalid package ID." });
    if (!String(customer_name || "").trim() || !/^\\d{10}$/.test(String(customer_phone || ""))) return res.status(400).json({ error: "নাম ও ১০ সংখ্যার মোবাইল নম্বর দিন।" });
    if (!["USD", "INR", "BDT"].includes(display_currency)) return res.status(400).json({ error: "Invalid currency." });
    const catalog = await supplierGet("catalog.php");
    const data = catalog?.data || catalog;
    let product = null, groupName = "";
    for (const group of (data?.groups || [])) {
      const found = (group.products || []).find(p => String(p.id) === String(product_id));
      if (found) { product = found; groupName = group.group_name || ""; break; }
    }
    if (!product) return res.status(404).json({ error: "প্যাকেজটি ক্যাটালগে পাওয়া যায়নি।" });
    if (String(product.product_status || "").toUpperCase().includes("MAINTENANCE") || String(product.product_status || "").toUpperCase().includes("OFFLINE") || product.in_stock !== true || Number(product.stock_count ?? 0) <= 0) {
      return res.status(409).json({ error: "এই প্যাকেজটি এখন স্টকে নেই বা চালু নেই।" });
    }
    const usd = Number(product.price);
    if (!Number.isFinite(usd) || usd <= 0) return res.status(400).json({ error: "প্যাকেজের দাম সঠিক নয়।" });
    const ratesResponse = await fetch("https://open.er-api.com/v6/latest/USD", { signal: AbortSignal.timeout(10000) });
    const ratesData = await ratesResponse.json();
    const inrRate = Number(ratesData?.rates?.INR);
    if (!ratesResponse.ok || !Number.isFinite(inrRate) || inrRate <= 0) throw new Error("Currency rate unavailable.");
    const amountInr = Number((usd * inrRate).toFixed(2));
    if (amountInr < 1) return res.status(400).json({ error: "Gateway minimum payment is ₹1." });
    const id = crypto.randomUUID();
    const inserted = await supabaseRequest("rest/v1/orders", {
      method: "POST", headers: { "Content-Type": "application/json", Prefer: "return=representation" },
      body: JSON.stringify({
        id, customer_name: String(customer_name).trim().slice(0,100), customer_email: String(customer_email).trim().slice(0,160) || null,
        customer_phone: String(customer_phone), product_id: String(product_id), product_name: String(product.name || groupName).slice(0,180),
        quantity: 1, display_currency, display_amount: usd, amount_inr: amountInr, payment_provider: "FamGateway",
        payment_status: "pending", fulfillment_status: "pending"
      })
    });
    const created = inserted?.[0];
    if (!created) throw new Error("Could not save order.");
    let payment;
    try {
      payment = await famRequest("create-order.php", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ amount: amountInr, customer_name: String(customer_name).trim(), customer_email: String(customer_email).trim(), customer_phone: String(customer_phone), redirect_url: "https://panel-seller.onrender.com/?order_id=" + encodeURIComponent(id) })
      });
      if (payment?.status !== "success" || !payment?.data?.order_id || !payment?.data?.checkout_url) throw new Error(payment?.message || "FamGateway did not return a checkout URL.");
    } catch (e) {
      await supabaseRequest(`rest/v1/orders?id=eq.${encodeURIComponent(id)}`, { method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ payment_status: "failed", fulfillment_status: "failed" }) }).catch(() => {});
      throw e;
    }
    await supabaseRequest(`rest/v1/orders?id=eq.${encodeURIComponent(id)}`, {
      method: "PATCH", headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
      body: JSON.stringify({ payment_order_id: payment.data.order_id, amount_inr: Number(payment.data.payable_amount || payment.data.amount || amountInr), updated_at: new Date().toISOString() })
    });
    res.json({ ok: true, order_id: id, payment_order_id: payment.data.order_id, amount_inr: Number(payment.data.payable_amount || payment.data.amount || amountInr), checkout_url: payment.data.checkout_url, qr_url: payment.data.qr_url || null });
  } catch (error) { res.status(error.status || 502).json({ error: error.message || "Order creation failed." }); }
});

app.get("/api/orders/:id/status", async (req, res) => {
  try {
    const order = await getOrder(req.params.id);
    if (!order) return res.status(404).json({ error: "Order not found." });
    if (order.payment_status !== "success") {
      const payment = await famRequest("verify-order.php?order_id=" + encodeURIComponent(order.payment_order_id || ""));
      const details = payment?.data || payment;
      const paid = String(details?.payment_status || details?.status || "").toLowerCase() === "success" || String(details?.status || "").toLowerCase() === "paid" || payment?.status === "success" && details?.utr;
      const paidAmount = Number(details?.payable_amount ?? details?.amount);
      if (paid && Number.isFinite(paidAmount) && Math.abs(paidAmount - Number(order.amount_inr)) < 0.01) {
        await supabaseRequest(`rest/v1/orders?id=eq.${encodeURIComponent(order.id)}&payment_status=eq.pending`, {
          method: "PATCH", headers: { "Content-Type": "application/json", Prefer: "return=minimal" },
          body: JSON.stringify({ payment_status: "success", payment_transaction_id: String(details?.utr || details?.transaction_id || ""), updated_at: new Date().toISOString() })
        });
      } else if (paid) {
        return res.status(409).json({ error: "Payment amount does not match. Order held for manual review." });
      }
    }
    const latest = await getOrder(order.id);
    if (latest.payment_status === "success" && latest.fulfillment_status !== "completed") {
      try { await fulfilPaidOrder(latest); } catch (e) {
        const after = await getOrder(order.id);
        return res.json({ ok: true, payment_status: "success", fulfillment_status: after?.fulfillment_status || "failed", message: e.message });
      }
    }
    const finalOrder = await getOrder(order.id);
    res.json({ ok: true, payment_status: finalOrder.payment_status, fulfillment_status: finalOrder.fulfillment_status, supplier_response: finalOrder.fulfillment_status === "completed" ? finalOrder.supplier_response : undefined });
  } catch (error) { res.status(error.status || 502).json({ error: error.message || "Status check failed." }); }
});

// Supplier generation is only triggered after FamGateway server-side payment verification.
app.use((err, _req, res, _next) => res.status(500).json({ error: "Server request failed." }));
app.listen(PORT, "0.0.0.0", () => console.log(`PANEL SELLER API listening on ${PORT}`));
