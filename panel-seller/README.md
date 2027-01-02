# PANEL SELLER

A standalone, mobile-first storefront foundation on the `panel-seller` branch.

## Separation
- This app lives under `panel-seller/` and is intended for a separate Render static-site service.
- Do not connect it to the WS TOP UP production database, payment gateway, wallet, supplier credentials, or customer/order records.
- Supplier credentials and API secrets must only be stored server-side after a secure backend is added.

## Current state
- Responsive storefront shell is in place.
- Real supplier catalog is intentionally not fabricated.
- Package names, variants, prices, availability, stock, checkout, account, and admin management require the original supplier/API access details and a backend integration.
- The current page is a frontend foundation, not a live ordering or payment system.

## Next integration steps
1. Confirm supplier base URL, API documentation, authentication method, and IP allowlist requirements.
2. Retrieve the full package catalog and map product IDs, durations, prices, and availability.
3. Add a separate backend and database for PANEL SELLER.
4. Store credentials as server-side environment variables only.
5. Implement authenticated admin, order creation, supplier delivery, payment verification, and order tracking.
6. Test with supplier sandbox/test products before enabling real customer payments.

## Deploy
Create a separate Render Static Site from this repository:
- Branch: `panel-seller`
- Root Directory: `panel-seller`
- Build Command: leave empty
- Publish Directory: `.`
