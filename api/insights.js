// api/insights.js
// Vercel Serverless Function — the "Needs attention" engine for the Spark intelligence layer.
//
// This is DETERMINISTIC (no LLM, no randomness): it reads the live Meta campaigns and applies
// clear marketing rules to surface specific, grounded issues — money spent with no leads, CPL
// outliers vs. the account median, ad fatigue (frequency), and weak CTR. Because it's rule-based,
// the same inputs always give the same flags — no "generic AI brief" guesswork.
//
//   GET /api/insights                       → { ok, totals, attention:[...], generatedAt }
//   GET /api/insights?date_preset=last_7d   → different window
//   GET /api/insights?store=1               → also append a snapshot to Supabase (Phase 2 memory),
//                                             if SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY are set.
//
// Each attention item is { severity, metric, entity, message, detail, prompt } — `prompt` is a
// ready-made deep-dive question the UI can hand to /api/chat for an AI explanation on demand.

const { fetchCampaigns } = require('./meta.js');

/* ---------- pure helpers (unit-tested) ---------- */
function num(x) { const n = Number(x); return isFinite(n) ? n : 0; }

function median(nums) {
  const a = nums.filter((n) => isFinite(n)).slice().sort((x, y) => x - y);
  if (!a.length) return 0;
  const mid = Math.floor(a.length / 2);
  return a.length % 2 ? a[mid] : (a[mid - 1] + a[mid]) / 2;
}

// Compact Indian-style money formatting for messages (₹1.2L, ₹3.4Cr, ₹8,500).
function inr(n) {
  n = num(n);
  if (n >= 1e7) return '₹' + (n / 1e7).toFixed(1).replace(/\.0$/, '') + 'Cr';
  if (n >= 1e5) return '₹' + (n / 1e5).toFixed(1).replace(/\.0$/, '') + 'L';
  if (n >= 1e3) return '₹' + (n / 1e3).toFixed(1).replace(/\.0$/, '') + 'K';
  return '₹' + Math.round(n).toLocaleString('en-IN');
}

function totalsOf(camps) {
  const t = camps.reduce((acc, c) => {
    acc.spend += num(c.spend); acc.impressions += num(c.impressions);
    acc.clicks += num(c.clicks); acc.leads += num(c.leads);
    return acc;
  }, { spend: 0, impressions: 0, clicks: 0, leads: 0 });
  t.cpl = t.leads ? t.spend / t.leads : 0;
  t.ctr = t.impressions ? (t.clicks / t.impressions) * 100 : 0;
  return t;
}

// The rule set. Returns up to `cap` specific, severity-ranked flags.
function computeAttention(camps, cap) {
  cap = cap || 6;
  const flags = [];
  const spending = camps.filter((c) => num(c.spend) > 0);

  // 1) Lead campaigns burning money with zero leads (highest severity).
  const noLeads = spending.filter((c) => c.goal === 'Leads' && num(c.leads) === 0 && num(c.spend) >= 500);
  if (noLeads.length) {
    const wasted = noLeads.reduce((s, c) => s + num(c.spend), 0);
    const names = noLeads.map((c) => c.name);
    flags.push({
      severity: 'high', metric: 'leads', entity: names.slice(0, 5).join(', '),
      message: noLeads.length + ' lead campaign' + (noLeads.length > 1 ? 's have' : ' has') + ' spent ' + inr(wasted) + ' with 0 leads',
      detail: { count: noLeads.length, wasted, campaigns: names.slice(0, 8) },
      prompt: 'These lead campaigns are spending with zero leads: ' + names.slice(0, 6).join(', ') + '. What are the likely causes and exactly what should I change?'
    });
  }

  // 2) CPL outliers — more than 2x the account median (only campaigns that actually got leads).
  const withLeads = spending.filter((c) => num(c.leads) > 0 && num(c.cpl) > 0);
  const medCpl = median(withLeads.map((c) => num(c.cpl)));
  if (medCpl > 0) {
    withLeads.filter((c) => num(c.cpl) > 2 * medCpl).sort((a, b) => b.cpl - a.cpl).slice(0, 3).forEach((c) => {
      flags.push({
        severity: 'medium', metric: 'cpl', entity: c.name,
        message: '“' + c.name + '” CPL ' + inr(c.cpl) + ' is ' + (c.cpl / medCpl).toFixed(1) + '× your median (' + inr(medCpl) + ')',
        detail: { cpl: c.cpl, median: medCpl, leads: c.leads, spend: c.spend },
        prompt: 'Campaign “' + c.name + '” has a CPL of ' + Math.round(c.cpl) + ' vs my account median of ' + Math.round(medCpl) + '. Why might it be so high and how do I bring it down?'
      });
    });
  }

  // 3) Ad fatigue — high frequency on campaigns with real reach.
  spending.filter((c) => num(c.frequency) >= 2.8 && num(c.impressions) > 1000)
    .sort((a, b) => b.frequency - a.frequency).slice(0, 2).forEach((c) => {
      flags.push({
        severity: 'medium', metric: 'frequency', entity: c.name,
        message: '“' + c.name + '” frequency ' + num(c.frequency).toFixed(1) + ' — audience likely fatigued',
        detail: { frequency: c.frequency, impressions: c.impressions },
        prompt: '“' + c.name + '” has an ad frequency of ' + num(c.frequency).toFixed(1) + '. Is this ad fatigue, and what creative or audience changes should I make?'
      });
    });

  // 4) Weak CTR despite meaningful impressions.
  spending.filter((c) => num(c.impressions) >= 5000 && num(c.ctr) > 0 && num(c.ctr) < 0.5)
    .sort((a, b) => a.ctr - b.ctr).slice(0, 2).forEach((c) => {
      flags.push({
        severity: 'low', metric: 'ctr', entity: c.name,
        message: '“' + c.name + '” CTR ' + num(c.ctr).toFixed(2) + '% is low over ' + inr(c.impressions).replace('₹', '') + ' impressions',
        detail: { ctr: c.ctr, impressions: c.impressions },
        prompt: '“' + c.name + '” has a low CTR of ' + num(c.ctr).toFixed(2) + '%. How can I improve the creative hook or targeting?'
      });
    });

  const rank = { high: 0, medium: 1, low: 2 };
  return flags.sort((a, b) => rank[a.severity] - rank[b.severity]).slice(0, cap);
}

/* ---------- Supabase snapshot storage (Phase 2 memory; best-effort, no SDK) ---------- */
async function storeSnapshot(totals, attention, campaignCount) {
  const base = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base || !key) return { stored: false, reason: 'not-configured' };
  try {
    const row = {
      spend: totals.spend, impressions: totals.impressions, clicks: totals.clicks,
      leads: totals.leads, cpl: totals.cpl, ctr: totals.ctr,
      payload: { totals, attention, campaignCount }
    };
    const r = await fetch(base.replace(/\/$/, '') + '/rest/v1/snapshots', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', apikey: key, Authorization: 'Bearer ' + key, Prefer: 'return=minimal' },
      body: JSON.stringify(row)
    });
    return { stored: r.ok, status: r.status };
  } catch (e) { return { stored: false, reason: String(e && e.message ? e.message : e) }; }
}

/* ---------- handler ---------- */
module.exports = async function handler(req, res) {
  res.setHeader('Cache-Control', 's-maxage=120, stale-while-revalidate=300');
  const q = (req.query) || {};
  const datePreset = (q.date_preset || 'last_30d').toString();

  try {
    const meta = await fetchCampaigns(datePreset);
    if (!meta.ok) {
      res.status(200).json({
        ok: false, configured: meta.configured !== false,
        error: meta.error || 'Set META_ACCESS_TOKEN and META_AD_ACCOUNT_ID to enable insights.',
        attention: [], totals: null
      });
      return;
    }
    const camps = meta.campaigns || [];
    const totals = totalsOf(camps);
    const attention = computeAttention(camps);

    // Snapshot storage is write-gated: only the daily Vercel cron (which carries the secret) can
    // append rows, so a public page view never writes. If no secret is configured, allow it (dev).
    let storage;
    if (q.store === '1') {
      // Vercel auto-sends "Authorization: Bearer $CRON_SECRET" to cron paths when CRON_SECRET is set.
      const secret = process.env.CRON_SECRET || process.env.INSIGHTS_CRON_SECRET;
      const auth = (req.headers && (req.headers['authorization'] || req.headers['x-cron-secret'])) || '';
      const provided = String(q.secret || auth).replace(/^Bearer\s+/i, '');
      if (!secret || provided === secret) storage = await storeSnapshot(totals, attention, camps.length);
      else storage = { stored: false, reason: 'unauthorized' };
    }

    res.status(200).json({
      ok: true, generatedAt: new Date().toISOString(), datePreset,
      campaignCount: camps.length, totals, attention, storage
    });
  } catch (e) {
    res.status(200).json({ ok: false, error: String(e && e.message ? e.message : e), attention: [], totals: null });
  }
};

// Exported for unit testing
module.exports._test = { num, median, inr, totalsOf, computeAttention };
