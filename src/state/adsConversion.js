// Google Ads purchase conversion.
//
// Runs on the Stripe return page. It asks our server whether the Stripe
// Checkout session was actually paid, and only then tells Google Ads, with the
// real amount and the session ID as the transaction ID (so a refresh or a second
// visit never double-counts). Google links it to the ad click itself via the
// Google tag's click-ID cookie, so only purchases that followed an ad click
// count as ad conversions.
//
// Everything is wrapped so a failure here (ad blocker, network, Stripe) can
// never break the page.

const SEND_TO = 'AW-18598021118/Qtq9CMqHjsIdEP6PnaRF';
const DONE_PREFIX = 'hs_ads_conv_';

export async function trackAdsPurchase(sessionId) {
  try {
    if (!sessionId || !/^cs_(live|test)_[A-Za-z0-9]+$/.test(sessionId)) return;
    try { if (localStorage.getItem(DONE_PREFIX + sessionId)) return; } catch (e) {}

    const r = await fetch(`/api/create-checkout?session_id=${encodeURIComponent(sessionId)}`);
    if (!r.ok) return;
    const s = await r.json();
    if (!s?.paid) return;

    if (typeof window.gtag === 'function') {
      window.gtag('event', 'conversion', {
        send_to: SEND_TO,
        value: Number(s.amount) || 0,
        currency: s.currency || 'AUD',
        transaction_id: s.id,
      });
    }
    try { localStorage.setItem(DONE_PREFIX + sessionId, '1'); } catch (e) {}
  } catch (e) {
    // Never let tracking affect the site.
  }
}
