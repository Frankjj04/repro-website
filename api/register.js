/* POST /api/register — a player applying to a scouting event or the camp.
   GET  /api/register?full  which camps are full, for the public pages: only
                            yes/no, never how many paid (Frank, 2026-12-01). */

import { query, isConfigured } from '../lib/db.js';
import { validateApplication, decodePhoto, clean } from '../lib/validate.js';
import { WAIVER_VERSION, CONSENT_VERSION, EVENTS, isCamp } from '../js/registro-config.js';
import { autoInviteCamp } from './invite.js';
import { loadPayment } from '../lib/settings.js';
import { checkoutLink } from '../lib/stripe.js';

import { hit, ipOf, tooMany } from '../lib/ratelimit.js';

/* BE PRO Camp, first come first serve (coach via Frank, 2026-12-01): a spot
   is only taken once it is paid, and at `cap` paid players the camp stops
   taking sign-ups. Ids of the camps that are full right now. */
export async function fullCamps(ids = EVENTS.filter((e) => isCamp(e) && e.cap).map((e) => e.id)) {
  const caps = EVENTS.filter((e) => isCamp(e) && e.cap && ids.includes(e.id));
  if (!caps.length) return [];
  const { rows } = await query(
    `SELECT event, COUNT(*)::int AS n FROM applicants
      WHERE event = ANY($1) AND paid_at IS NOT NULL AND deleted_at IS NULL
      GROUP BY event`, [caps.map((e) => e.id)]);
  const paid = Object.fromEntries(rows.map((r) => [r.event, Number(r.n)]));
  return caps.filter((e) => (paid[e.id] || 0) >= e.cap).map((e) => e.id);
}

export default async function handler(req, res) {
  if (req.method === 'GET' && req.query && 'full' in req.query) {
    if (!isConfigured()) return res.status(200).json({ full: [] });
    try {
      // A minute at the edge is plenty: the sign-up itself checks again.
      res.setHeader('Cache-Control', 'public, s-maxage=60, max-age=0');
      // The camp's price is public (coach, 2026-12-01: "Sí, en la página está
      // bien"). Scouting prices stay private: only camps are listed here.
      const logistics = (await loadPayment()).logistics || {};
      const prices = {};
      for (const e of EVENTS.filter(isCamp)) if ((logistics[e.id] || {}).price) prices[e.id] = logistics[e.id].price;
      return res.status(200).json({ full: await fullCamps(), prices });
    } catch (err) {
      console.error('full check failed:', err);
      return res.status(200).json({ full: [] });
    }
  }
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'method_not_allowed' });
  }

  if (!isConfigured()) {
    return res.status(503).json({ error: 'not_configured',
      message: 'Registration is not connected yet.' });
  }

  // Honeypot: a real person never fills a field they cannot see. Answer 200 so
  // a bot cannot tell it was caught.
  if (clean((req.body || {}).website, 80)) return res.status(200).json({ ok: true });

  // 20 sign-ups an hour per address: a family or a coach with several players
  // fits; a script filling the roster and the database does not.
  const rl = await hit(query, 'register', ipOf(req), 20, 60 * 60);
  if (!rl.ok) return tooMany(res, rl, 'Too many applications from this connection. Please wait a while and try again.');

  const { application: a, code, error, event } = validateApplication(req.body);
  if (error) return res.status(400).json({ error: 'invalid', code, message: error, ...(event ? { event } : {}) });

  // Every scouting player sends a headshot so the coach can put a face to the
  // name. The camp's short form has none (coach, 2026-12-01).
  let photo = { buf: null, type: 'image/jpeg' };
  if (!a.camp) {
    if (!req.body.photo) return res.status(400).json({ error: 'invalid', code: 'photo_missing', message: 'A headshot is required.' });
    photo = decodePhoto(req.body.photo);
    if (photo.code) return res.status(400).json({ error: 'invalid', code: photo.code, message: 'The headshot could not be used.' });
  }

  const ip = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim() || null;
  const userAgent = clean(req.headers['user-agent'], 300);
  const lang = req.body.lang === 'en' ? 'en' : 'es';
  const now = new Date();          // our clock, not the browser's

  // Already signed up for one of these dates: say which, before writing
  // anything, so a player who picks three dates is not half-registered.
  try {
    // The camp is full: say so before anything is written.
    const full = await fullCamps(a.events);
    if (full.length) {
      return res.status(409).json({ error: 'invalid', code: 'camp_full', event: full[0],
        message: 'The camp is full.' });
    }

    // On the camp's short form the email is the parent's, so brothers and
    // sisters share it: there the same name is what makes it a repeat.
    const { rows: dup } = await query(
      `SELECT event FROM applicants
        WHERE lower(email) = $1 AND event = ANY($2) AND deleted_at IS NULL
          AND ($3::text = '' OR lower(name) = $3)`, [a.email, a.events, a.camp ? a.name.toLowerCase() : '']);
    if (dup.length) {
      return res.status(409).json({ error: 'duplicate', events: dup.map((r) => r.event),
        message: 'This email has already applied to this event.' });
    }

    // One record per date, all in one statement: either every date is saved
    // or none is.
    const cols = ['event', 'status', 'name', 'dob', 'birthplace', 'nationalities', 'phone', 'email', 'height', 'weight',
      'mls_next', 'strong_leg', 'position_primary', 'position_secondary', 'video_url',
      'emergency_name', 'emergency_phone', 'emergency_relationship', 'guardian_name',
      'waiver_version', 'waiver_accepted_at', 'ip', 'photo', 'photo_type',
      'signature_name', 'consent_share', 'consent_share_at', 'consent_version', 'form_lang', 'user_agent',
      'parent_email', 'parent_confirmed_at', 'parent_confirm_source',
      'instagram', 'tiktok', 'profile', 'parent_name', 'parent_phone'];
    const shared = [a.name, a.dob, a.birthplace, a.nationalities, a.phone, a.email, a.height, a.weight,
      a.mlsNext, a.strongLeg, a.positionPrimary, a.positionSecondary, a.videoUrl,
      a.emergencyName, a.emergencyPhone, a.emergencyRelationship, a.guardianName,
      WAIVER_VERSION, now, ip, photo.buf, photo.type,
      a.signatureName, a.consentShare, a.consentShare ? now : null,
      a.consentShare ? CONSENT_VERSION : '', lang, userAgent,
      a.parentEmail || '', a.parentConfirmed ? now : null, a.parentConfirmed ? 'form' : '',
      a.instagram || '', a.tiktok || '', JSON.stringify(a.profile || {}), a.parentName || '', a.parentPhone || ''];
    const params = [];
    const tuples = a.events.map((eventId) => {
      // Nobody picks camp players: they are invited the moment they sign up.
      const camp = isCamp(EVENTS.find((e) => e.id === eventId));
      const row = [eventId, camp ? 'selected' : 'pending', ...shared];
      const marks = row.map((v) => { params.push(v); return '$' + params.length; });
      return '(' + marks.join(',') + ')';
    });
    const { rows } = await query(
      `INSERT INTO applicants (${cols.join(', ')}) VALUES ${tuples.join(', ')} RETURNING id, event`, params);

    // The camp's payment link goes out now — or, if the price and link are
    // not in Datos del pago yet, later from the coach's card.
    let camp = null;
    const pay = [];
    for (const r of rows) {
      if (!isCamp(EVENTS.find((e) => e.id === r.event))) continue;
      camp = await autoInviteCamp(Number(r.id));
      // "Pagar ahora" on the thank-you screen (coach, 2026-12-01): the same
      // personal link as the email, so the payment lands on this player.
      try {
        const l = ((await loadPayment()).logistics || {})[r.event] || {};
        let href = checkoutLink(l.payLink, Number(r.id));
        // The parent's email already typed on Stripe's page.
        if (href && /^https:\/\/[^/]*stripe\.com\//.test(href)) {
          const u = new URL(href); u.searchParams.set('prefilled_email', a.email); href = u.href;
        }
        if (href) pay.push({ event: r.event, price: l.price || '', href });
      } catch { /* the email still carries the link */ }
    }
    return res.status(201).json({ ok: true, id: Number(rows[0].id), ids: rows.map((r) => Number(r.id)),
      ...(camp ? { camp } : {}), ...(pay.length ? { pay } : {}) });
  } catch (err) {
    if (err && err.code === '23505') {
      return res.status(409).json({ error: 'duplicate',
        message: 'This email has already applied to this event.' });
    }
    console.error('register failed:', err);
    return res.status(500).json({ error: 'server_error',
      message: 'We could not save your application.' });
  }
}
