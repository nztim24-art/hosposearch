// /api/create-checkout.js
// Creates a Stripe Checkout session for a one-time job listing payment.
// Validates discount codes server-side and applies them to the Stripe amount.

const BASE_PRICES = {
  bronze:         5000,  // $50 AUD in cents
  silver:         7000,  // $70 AUD in cents
  gold:          10000,  // $100 AUD in cents
  silver_upgrade: 2000,  // $20 AUD in cents
  gold_upgrade:   5000,  // $50 AUD in cents
  shift:           995,  // $9.95 AUD in cents (Shift Cover: 3 days, Casual/event roles)
};

const PRICE_IDS = {
  bronze:         'price_1TYxkgGgUkBXedj25MHNk2OX',
  silver:         'price_1TYxkbGgUkBXedj236i5jbeg',
  gold:           'price_1TYxkdGgUkBXedj2pS9j0zcZ',
  silver_upgrade: 'price_1TkLi1GgUkBXedj2rGk7CBC1',
  gold_upgrade:   'price_1TkLhDGgUkBXedj21S867prY',
  shift:          'price_1Ua0w5GgUkBXedj2bP8sqTr1',
};

const TIER_NAMES = {
  bronze: 'Bronze Listing — HospoSearch',
  silver: 'Silver Listing — HospoSearch',
  gold:   'Gold Listing — HospoSearch',
  silver_upgrade: 'Silver Upgrade — HospoSearch',
  gold_upgrade:   'Gold Upgrade — HospoSearch',
  shift:          'Shift Cover Listing — HospoSearch',
};

async function validateCode(code) {
  const sbUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const sbKey = process.env.SUPABASE_SERVICE_KEY;
  if (!sbUrl || !sbKey || !code) return null;
  try {
    const r = await fetch(`${sbUrl}/rest/v1/discount_codes?code=eq.${encodeURIComponent(code.toUpperCase())}&active=eq.true&select=*`, {
      headers: { apikey: sbKey, Authorization: `Bearer ${sbKey}` }
    });
    const data = await r.json();
    if (!data?.length) return null;
    const c = data[0];
    // Check not expired
    if (c.expires_at && new Date(c.expires_at) < new Date()) return null;
    // Check uses remaining
    if (c.max_uses && c.used >= c.max_uses) return null;
    return c;
  } catch(e) { return null; }
}

async function incrementCodeUsage(code) {
  const sbUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const sbKey = process.env.SUPABASE_SERVICE_KEY;
  try {
    await fetch(`${sbUrl}/rest/v1/rpc/increment_code_usage`, {
      method: 'POST',
      headers: { apikey: sbKey, Authorization: `Bearer ${sbKey}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code_val: code.toUpperCase() })
    });
  } catch(e) { console.warn('Failed to increment code usage:', e.message); }
}

// Shift Cover rules, checked on the server so they can't be bypassed:
// Casual roles only, and one Shift Cover listing per venue per 7 days.
async function shiftCoverProblem(jobId) {
  const sbUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
  const sbKey = process.env.SUPABASE_SERVICE_KEY;
  if (!sbUrl || !sbKey) return 'Payment service not configured';
  if (!jobId) return 'Save the listing before paying for Shift Cover';
  const h = { apikey: sbKey, Authorization: `Bearer ${sbKey}` };
  const jr = await fetch(`${sbUrl}/rest/v1/jobs?id=eq.${encodeURIComponent(jobId)}&select=id,emp_id,type`, { headers: h });
  const job = jr.ok ? (await jr.json())[0] : null;
  if (!job) return 'Listing not found';
  if ((job.type || '').toLowerCase() !== 'casual') return 'Shift Cover is for Casual roles. Set the job type to Casual, or choose another listing type.';
  // A paid Shift Cover listing runs 3 days, so one bought in the last 7 days
  // still has expires_at after (now - 4 days).
  const since = new Date(Date.now() - 4*24*60*60*1000).toISOString();
  const rr = await fetch(`${sbUrl}/rest/v1/jobs?emp_id=eq.${encodeURIComponent(job.emp_id)}&tier=eq.shift&paid=eq.true&expires_at=gt.${since}&id=neq.${encodeURIComponent(jobId)}&select=id`, { headers: h });
  const recent = rr.ok ? await rr.json() : [];
  if (recent.length) return "You've already used Shift Cover this week. It's one per venue every 7 days. Choose Bronze, Silver or Gold for this listing.";
  return null;
}

// GET /api/create-checkout?session_id=cs_... — read-only status check used by the
// payment return page to report a confirmed purchase to Google Ads. Returns only
// whether it's paid, the amount and currency. Kept in this file (not a new
// function) so the project stays within Vercel's serverless function limit.
async function sessionStatus(req, res) {
  const id = String(req.query?.session_id || '');
  if (!/^cs_(live|test)_[A-Za-z0-9]+$/.test(id)) return res.status(400).json({ error: 'Invalid session' });
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  if (!stripeKey) return res.status(500).json({ error: 'Payment service not configured' });
  try {
    const r = await fetch(`https://api.stripe.com/v1/checkout/sessions/${id}`, {
      headers: { Authorization: `Bearer ${stripeKey}` },
    });
    const s = await r.json();
    if (!r.ok) return res.status(404).json({ error: 'Session not found' });
    return res.status(200).json({
      id: s.id,
      paid: s.payment_status === 'paid',
      amount: (s.amount_total || 0) / 100,
      currency: (s.currency || 'aud').toUpperCase(),
    });
  } catch (e) {
    return res.status(502).json({ error: 'Lookup failed' });
  }
}

export default async function handler(req, res) {
  if (req.method === 'GET') return sessionStatus(req, res);
  if (req.method !== 'POST') return res.status(405).json({ error: 'Method not allowed' });

  const { tier, jobTitle, venueEmail, jobId, discountCode } = req.body || {};

  const tierKey = tier?.toLowerCase() || 'bronze';
  const baseAmountCents = BASE_PRICES[tierKey] || BASE_PRICES.bronze;
  const stripeKey = process.env.STRIPE_SECRET_KEY;
  if (!stripeKey) return res.status(500).json({ error: 'Payment service not configured' });

  const origin = 'https://www.hosposearch.com';

  if (tierKey === 'shift') {
    const problem = await shiftCoverProblem(jobId);
    if (problem) return res.status(400).json({ error: problem });
  }

  // Validate discount code server-side
  let discountPct = 0;
  let validCode = null;
  if (discountCode && tierKey !== 'shift') {
    validCode = await validateCode(discountCode);
    if (validCode) discountPct = validCode.pct || 0;
  }

  const discountCents = Math.floor(baseAmountCents * (discountPct / 100));
  const finalAmountCents = baseAmountCents - discountCents;

  // 100% discount or $0 — skip Stripe, activate directly
  if (finalAmountCents <= 0 && jobId) {
    try {
      const sbUrl = process.env.SUPABASE_URL || process.env.VITE_SUPABASE_URL;
      const sbKey = process.env.SUPABASE_SERVICE_KEY;
      const days = 30; // all listings run 30 days
      const expiresAt = new Date(Date.now() + days*24*60*60*1000).toISOString();
      await fetch(`${sbUrl}/rest/v1/jobs?id=eq.${jobId}`, {
        method: 'PATCH',
        headers: { apikey: sbKey, Authorization: `Bearer ${sbKey}`, 'Content-Type': 'application/json', Prefer: 'return=minimal' },
        body: JSON.stringify({ paid: true, active: true, tier: tierKey, featured: ['silver','gold'].includes(tierKey), expires_at: expiresAt }),
      });
      if (validCode) await incrementCodeUsage(discountCode);
      return res.status(200).json({ free: true, url: `${origin}/app?payment=success&tier=${tierKey}&jobId=${jobId}` });
    } catch(e) {
      return res.status(500).json({ error: 'Free activation failed', detail: e.message });
    }
  }

  try {
    const params = new URLSearchParams();
    params.append('mode', 'payment');
    params.append('success_url', `${origin}/app?payment=success&tier=${tierKey}&jobId=${jobId || ''}&session_id={CHECKOUT_SESSION_ID}`);
    params.append('cancel_url', `${origin}/app?payment=cancelled`);
    if (venueEmail) params.append('customer_email', venueEmail);
    if (jobId) params.append('client_reference_id', jobId);
    if (jobId) params.append('metadata[jobId]', jobId);
    if (tierKey) params.append('metadata[tier]', tierKey);
    if (jobTitle) params.append('metadata[jobTitle]', jobTitle?.slice(0, 500));
    if (discountPct > 0 && validCode) params.append('metadata[discountCode]', discountCode.toUpperCase());

    // Use price_data with discounted amount, or fixed price ID if no discount
    if (discountPct > 0 && validCode) {
      params.append('line_items[0][price_data][currency]', 'aud');
      params.append('line_items[0][price_data][unit_amount]', finalAmountCents.toString());
      params.append('line_items[0][price_data][product_data][name]', TIER_NAMES[tierKey] || 'HospoSearch Listing');
      params.append('line_items[0][quantity]', '1');
    } else {
      params.append('line_items[0][price]', PRICE_IDS[tierKey] || PRICE_IDS.bronze);
      params.append('line_items[0][quantity]', '1');
      if (tierKey !== 'shift') params.append('allow_promotion_codes', 'true');
    }

    const response = await fetch('https://api.stripe.com/v1/checkout/sessions', {
      method: 'POST',
      headers: { 'Authorization': `Bearer ${stripeKey}`, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: params.toString(),
    });

    const session = await response.json();
    if (!response.ok) {
      console.error('Stripe error:', session.error?.message);
      return res.status(502).json({ error: 'Stripe error', detail: session.error?.message });
    }

    // Code usage is counted by the Stripe webhook once payment completes.

    return res.status(200).json({ url: session.url, sessionId: session.id });
  } catch (err) {
    console.error('create-checkout error:', err.message);
    return res.status(502).json({ error: 'Internal error', detail: err.message });
  }
}
