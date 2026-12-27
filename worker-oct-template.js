/**
 * ============================================================================
 * UNIVERSAL CRM -> OFFLINE CONVERSION TRACKING (OCT) ROUTER
 * Cloudflare Worker Template (Meta CAPI + Google Ads OCT + GA4 MP)
 * ============================================================================
 * Architecture:
 * 1. [UNIVERSAL] Helpers (Hashing, Phone normalization, Packed Attribution parser)
 * 2. [UNIVERSAL] Platform Dispatchers (Meta CAPI, Google Ads OCT, GA4 MP)
 * 3. [CHANGEABLE] CRM API Adapter (REST/GraphQL helper for specific CRM)
 * 4. [CHANGEABLE] Webhook Event Parser & Lifecycle Handlers (Lead / Deal Won)
 *
 * Required Env Variables / Secrets (Cloudflare Dashboard -> Settings -> Variables):
 * - META_PIXEL_ID, META_ACCESS_TOKEN, META_TEST_EVENT_CODE (optional)
 * - GADS_WEBHOOK_URL, GADS_LEAD_ACTION, GADS_PURCHASE_ACTION (optional)
 * - GA4_MEASUREMENT_ID, GA4_API_SECRET, GA4_DEBUG ('true' | 'false')
 * - TARGET_STAGE_ID (optional, for QualifiedLead / qualify_lead)
 * - [CRM-Specific]: e.g., CRM_DOMAIN, CRM_API_TOKEN, CRM_GCLID_KEY, CRM_DEAL_GCLID_KEY
 * ============================================================================
 */

// ============================================================================
// SECTION 1: [UNIVERSAL] DATA HELPERS & SECURITY (DO NOT CHANGE)
// ============================================================================

async function sha256(value) {
  if (!value) return '';
  const normalized = String(value).trim().toLowerCase();
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(normalized));
  return Array.from(new Uint8Array(buf))
    .map(b => b.toString(16).padStart(2, '0'))
    .join('');
}

function normalizePhone(phone) {
  return String(phone || '').replace(/[^\d]/g, '');
}

/**
 * Parses pipe-separated attribution string:
 * Format: gclid|wbraid|gbraid|fbp|fbc|gaClientId|eventId
 */
function parsePacked(packedRaw) {
  const normalized = String(packedRaw || '').replace(/\|\|/g, '|');
  const [
    gclid = '',
    wbraid = '',
    gbraid = '',
    fbp = '',
    fbc = '',
    gaClientId = '',
    eventId = ''
  ] = normalized.split('|');

  return {
    gclid: gclid.trim(),
    wbraid: wbraid.trim(),
    gbraid: gbraid.trim(),
    fbp: fbp.trim(),
    fbc: fbc.trim(),
    gaClientId: gaClientId.trim(),
    eventId: eventId.trim()
  };
}

// ============================================================================
// SECTION 2: [UNIVERSAL] PLATFORM DISPATCHERS (DO NOT CHANGE)
// ============================================================================

async function sendToMetaCAPI(data, env) {
  if (!env.META_PIXEL_ID || !env.META_ACCESS_TOKEN) return { skipped: true };
  const [firstName = '', ...rest] = String(data.name || '').trim().split(/\s+/);
  const lastName = rest.join(' ');

  const body = {
    data: [{
      event_name: data.metaEventName,
      event_time: Math.floor(Date.now() / 1000),
      event_id: data.eventId,
      action_source: 'system_generated',
      user_data: {
        em: data.email ? [await sha256(data.email)] : undefined,
        ph: data.phone ? [await sha256(normalizePhone(data.phone))] : undefined,
        fn: firstName ? [await sha256(firstName)] : undefined,
        ln: lastName ? [await sha256(lastName)] : undefined,
        fbp: data.attr.fbp || undefined,
        fbc: data.attr.fbc || undefined
      },
      custom_data: {
        value: data.value !== undefined ? Number(data.value) : undefined,
        currency: data.currency || undefined,
        gclid: data.attr.gclid || undefined,
        wbraid: data.attr.wbraid || undefined,
        gbraid: data.attr.gbraid || undefined
      }
    }]
  };

  if (env.META_TEST_EVENT_CODE) body.test_event_code = env.META_TEST_EVENT_CODE;

  const resp = await fetch(
    `https://graph.facebook.com/v21.0/${env.META_PIXEL_ID}/events?access_token=${env.META_ACCESS_TOKEN}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }
  );
  return resp.json().catch(() => ({ status: resp.status }));
}

async function sendToGoogleAdsOCT(data, env) {
  if (!env.GADS_WEBHOOK_URL) return { skipped: true };

  const payload = {
    gclid: data.attr.gclid || undefined,
    wbraid: data.attr.wbraid || undefined,
    gbraid: data.attr.gbraid || undefined,
    conversion_action: data.metaEventName === 'Purchase'
      ? env.GADS_PURCHASE_ACTION
      : env.GADS_LEAD_ACTION,
    conversion_date_time: new Date().toISOString(),
    conversion_value: Number(data.value || 0),
    currency_code: data.currency || 'USD',
    order_id: data.eventId,
    user_identifiers: {
      hashed_email: data.email ? await sha256(data.email) : undefined,
      hashed_phone_number: data.phone ? await sha256(normalizePhone(data.phone)) : undefined
    }
  };

  const resp = await fetch(env.GADS_WEBHOOK_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload)
  });
  return { status: resp.status, ok: resp.ok };
}

async function sendToGA4(data, env) {
  if (!env.GA4_MEASUREMENT_ID || !env.GA4_API_SECRET) return { skipped: true };

  const clientId = data.attr.gaClientId || `${Date.now()}.${Math.floor(Math.random() * 1000000000)}`;
  const body = {
    client_id: clientId,
    events: [{
      name: data.ga4EventName,
      params: {
        transaction_id: data.eventId,
        value: data.value !== undefined ? Number(data.value) : 0,
        currency: data.currency || 'USD',
        lead_source: data.leadSource || 'CRM',
        engagement_time_msec: 1,
        gclid: data.attr.gclid || undefined,
        wbraid: data.attr.wbraid || undefined,
        gbraid: data.attr.gbraid || undefined
      }
    }]
  };

  const base = env.GA4_DEBUG === 'true'
    ? 'https://www.google-analytics.com/debug/mp/collect'
    : 'https://www.google-analytics.com/mp/collect';

  const resp = await fetch(
    `${base}?measurement_id=${env.GA4_MEASUREMENT_ID}&api_secret=${env.GA4_API_SECRET}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    }
  );
  return env.GA4_DEBUG === 'true'
    ? resp.json().catch(() => ({ status: resp.status }))
    : { status: resp.status, ok: resp.ok };
}

async function dispatchAll(eventData, env) {
  const [metaRes, gadsRes, ga4Res] = await Promise.allSettled([
    sendToMetaCAPI(eventData, env),
    sendToGoogleAdsOCT(eventData, env),
    sendToGA4(eventData, env)
  ]);

  return {
    meta: metaRes.status === 'fulfilled' ? metaRes.value : String(metaRes.reason),
    gads: gadsRes.status === 'fulfilled' ? gadsRes.value : String(gadsRes.reason),
    ga4: ga4Res.status === 'fulfilled' ? ga4Res.value : String(ga4Res.reason)
  };
}

// ============================================================================
// SECTION 3: [CHANGEABLE] CRM API ADAPTER
// Currently configured for: PIPEDRIVE
// Replace this helper with your target CRM's Base URL, Auth header & endpoints.
// ============================================================================

async function crmRequest(path, method, body, env) {
  // [CHANGE] Update URL & Auth method for HubSpot / Zoho / GoHighLevel / etc.
  const url = `https://${env.PIPEDRIVE_DOMAIN}.pipedrive.com/api/v1/${path}${path.includes('?') ? '&' : '?'}api_token=${env.PIPEDRIVE_API_TOKEN}`;
  const resp = await fetch(url, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const json = await resp.json().catch(() => ({}));
  return { status: resp.status, ok: resp.ok, json };
}

// ============================================================================
// SECTION 4: [CHANGEABLE] WEBHOOK HANDLER & CRM EVENT MAPPING
// Currently configured for: PIPEDRIVE
// Adjust payload keys, event triggers, and backup/fetch logic per CRM.
// ============================================================================

export default {
  async fetch(request, env, ctx) {
    if (request.method !== 'POST') return new Response('Method Not Allowed', { status: 405 });

    const rawText = await request.text();
    const payload = (() => {
      try { return JSON.parse(rawText); } catch { return {}; }
    })();

    // [CHANGE] Map incoming webhook structure to standardized flags
    const rawEvent = String(payload.event || '').toLowerCase();
    const action = String(payload.meta?.action || rawEvent.split('.')[1] || rawEvent.split('.')[0] || '').toLowerCase();
    const object = String(payload.meta?.object || rawEvent.split('.')[0] || '').toLowerCase();
    const current = payload.current || payload.data || {};
    const previous = payload.previous || {};

    const isLeadId = typeof current.id === 'string' && current.id.includes('-');
    const isLeadEvent =
      object === 'lead' ||
      rawEvent.includes('lead') ||
      (isLeadId && !current.stage_id && !current.status);

    const isDealEvent =
      object === 'deal' ||
      rawEvent.includes('deal') ||
      Boolean(current.stage_id || current.status === 'won' || current.status === 'lost');

    console.log('CRM_WEBHOOK', {
      event: payload.event,
      object,
      action,
      isLeadEvent,
      isDealEvent,
      id: current.id,
      title: current.title
    });

    // ------------------------------------------------------------------------
    // FLOW 1: LEAD CREATED -> Backup Attribution + Clean Title + Dispatch
    // ------------------------------------------------------------------------
    if (isLeadEvent && (action === 'added' || action === 'create' || !action)) {
      const leadId = current.id;

      // [CHANGE] Extract packed attribution string from CRM custom field or title
      const packedRaw = (env.PD_GCLID_KEY && current[env.PD_GCLID_KEY]) || current.title || '';
      const attr = parsePacked(packedRaw);

      let personName = current.person_name || '';
      let email = current.email?.[0]?.value || '';
      let phone = current.phone?.[0]?.value || '';

      // [CHANGE] Optional CRM API enrichment + Note backup + Title cleanup
      if (env.PIPEDRIVE_DOMAIN && env.PIPEDRIVE_API_TOKEN && leadId) {
        if (!personName && current.person_id) {
          const personId = typeof current.person_id === 'object' ? current.person_id.value : current.person_id;
          const pRes = await crmRequest(`persons/${personId}`, 'GET', null, env);
          const p = pRes?.json?.data || {};
          personName = p.name || '';
          email = email || p.email?.[0]?.value || '';
          phone = phone || p.phone?.[0]?.value || '';
        }

        // Backup attribution in Notes so it survives Lead -> Deal conversion
        const existingNotes = await crmRequest(`notes?lead_id=${leadId}`, 'GET', null, env);
        const alreadySaved = (existingNotes?.json?.data || []).some(n => String(n.content || '').includes('[ATTRIBUTION]'));
        if (!alreadySaved && packedRaw) {
          const noteRes = await crmRequest('notes', 'POST', { lead_id: leadId, content: `[ATTRIBUTION] ${packedRaw}` }, env);
          console.log('CRM_NOTE_RES', noteRes.status, noteRes.json?.success, noteRes.json?.error || '');
        }

        // Clean up title for sales team readability
        const cleanTitle = personName ? `Web Lead - ${personName}` : `Web Lead #${String(leadId).slice(0, 6)}`;
        const patchRes = await crmRequest(`leads/${leadId}`, 'PATCH', { title: cleanTitle }, env);
        console.log('CRM_PATCH_RES', patchRes.status, patchRes.json?.success, patchRes.json?.error || '');
      }

      // [UNIVERSAL] Standardized event payload for dispatch
      const eventData = {
        metaEventName: 'Lead',
        ga4EventName: 'generate_lead',
        leadSource: 'Pipedrive CRM', // [CHANGE] Update source label
        eventId: attr.eventId || `lead_${leadId}`,
        value: 0,
        currency: 'USD',
        email,
        phone,
        name: personName,
        attr
      };

      const results = await dispatchAll(eventData, env);
      console.log('DISPATCH_LEAD', results);

      return Response.json({ ok: true, stage: 'lead_added', lead_id: leadId });
    }

    // ------------------------------------------------------------------------
    // FLOW 2: DEAL WON / STAGE CHANGE -> Read Attribution + Dispatch
    // ------------------------------------------------------------------------
    if (isDealEvent && (action === 'updated' || action === 'added' || action === 'change' || !action)) {
      // [CHANGE] Update Won / Target Stage conditions for your CRM
      const isNowWon = current.status === 'won' && previous.status !== 'won';
      const isTargetStage =
        env.TARGET_STAGE_ID &&
        String(current.stage_id) === String(env.TARGET_STAGE_ID) &&
        String(previous.stage_id) !== String(env.TARGET_STAGE_ID);

      if (!isNowWon && !isTargetStage) {
        return Response.json({ ok: true, skipped: 'status_or_stage_unchanged' });
      }

      const dealId = current.id;

      // [CHANGE] Extract packed attribution from Deal custom field or Note backup
      let packedRaw = (env.PD_DEAL_GCLID_KEY && current[env.PD_DEAL_GCLID_KEY]) || '';

      if (!packedRaw && env.PIPEDRIVE_DOMAIN && env.PIPEDRIVE_API_TOKEN) {
        const notesRes = await crmRequest(`notes?deal_id=${dealId}`, 'GET', null, env);
        const attrNote = (notesRes?.json?.data || []).find(n => String(n.content || '').includes('[ATTRIBUTION]'));
        if (attrNote) packedRaw = String(attrNote.content).split('[ATTRIBUTION]')[1]?.trim() || '';
      }

      const attr = parsePacked(packedRaw);
      let email = '', phone = '', name = current.person_name || '';

      // [CHANGE] Fetch contact details if missing in webhook payload
      if (current.person_id && env.PIPEDRIVE_DOMAIN && env.PIPEDRIVE_API_TOKEN) {
        const personId = typeof current.person_id === 'object' ? current.person_id.value : current.person_id;
        const pRes = await crmRequest(`persons/${personId}`, 'GET', null, env);
        const p = pRes?.json?.data || {};
        email = p.email?.[0]?.value || '';
        phone = p.phone?.[0]?.value || '';
        name = name || p.name || '';
      }

      // [UNIVERSAL] Standardized event payload for dispatch
      const eventData = {
        metaEventName: isNowWon ? 'Purchase' : 'QualifiedLead',
        ga4EventName: isNowWon ? 'close_convert_lead' : 'qualify_lead',
        leadSource: 'Pipedrive CRM', // [CHANGE] Update source label
        eventId: `${isNowWon ? 'purchase' : 'qualify'}_${dealId}`,
        value: current.value,
        currency: current.currency || 'USD',
        email,
        phone,
        name,
        attr
      };

      const results = await dispatchAll(eventData, env);
      console.log('DISPATCH_DEAL', { deal_id: dealId, ...results });

      return Response.json({ ok: true, stage: eventData.ga4EventName, deal_id: dealId });
    }

    return Response.json({ ok: true, ignored: `${action}.${object}` });
  }
};
