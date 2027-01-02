import express from "express";
import cors from "cors";
import helmet from "helmet";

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
app.use(express.json({ limit: "32kb" }));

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
  try {
    const response = await supplierGet("catalog.php");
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
    res.status(error.status || 502).json({ error: error.name === "AbortError" ? "Supplier API timed out." : error.message });
  }
});

// No public supplier generate, balance, or reset routes until the supplier purchase API is verified.
app.use((err, _req, res, _next) => res.status(500).json({ error: "Server request failed." }));
app.listen(PORT, "0.0.0.0", () => console.log(`PANEL SELLER API listening on ${PORT}`));
