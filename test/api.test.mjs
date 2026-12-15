/* Tests for everything that does not need a database: validation, refusals,
   the password gate, and that every refusal the server can send has a
   translated message on the sign-up page.

   Run: npm test */

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { EventEmitter } from 'node:events';

/* The tests run on a fixed day, before the November events end — otherwise
   they would start failing on their own as real event dates pass. */
const FIXED_NOW = Date.parse('2026-11-05T18:00:00Z');
const RealDate = Date;
globalThis.Date = class extends RealDate {
  constructor(...args) { super(...(args.length ? args : [FIXED_NOW])); }
  static now() { return FIXED_NOW; }
};

process.env.DATABASE_URL = 'postgres://test/test';
process.env.ADMIN_PASSWORD = 'correct-horse';
process.env.SESSION_SECRET = 'test-secret-not-a-real-one';

const { default: register } = await import('../api/register.js');
const { default: applicant } = await import('../api/applicant.js');
const { default: applicants } = await import('../api/applicants.js');
const auth = await import('../lib/auth.js');
const { validateApplication, videoUrl, phone, handle } = await import('../lib/validate.js');
const { REFUSALS } = await import('../js/registro.js');
const { default: invite, blockers } = await import('../api/invite.js');
const { default: permiso } = await import('../api/permiso.js');
const { buildInvite, asksFor } = await import('../lib/invite.js');
const { missingDetails, cleanPayment, isReady, EMPTY } = await import('../lib/settings.js');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); console.log('  ok   ' + name); passed++; }
  catch (e) { console.log('  FAIL ' + name + '\n       ' + e.message); failed++; }
}

function mockRes() {
  const r = { statusCode: 0, body: null, headers: {} };
  r.status = (c) => { r.statusCode = c; return r; };
  r.json = (b) => { r.body = b; return r; };
  r.setHeader = (k, v) => { r.headers[k] = v; };
  return r;
}

const yearsAgo = (n) => {
  const d = new Date();
  d.setUTCFullYear(d.getUTCFullYear() - n);
  d.setUTCDate(d.getUTCDate() - 3);
  return d.toISOString().slice(0, 10);
};

const adult = () => ({
  event: 'nov-10-11',
  name: '  Jugador   De Prueba ',
  dob: '2006-04-10',
  birthplace: 'Guadalajara, México',
  nationalities: 'México, USA',
  residence: 'Las Vegas, Nevada',
  phone: '+52 33 1234 5678',
  email: 'Prueba@Example.com',
  height: '1.78 m',
  weight: '72 kg',
  strongLeg: 'right',
  positionPrimary: 'CM',
  positionSecondary: 'CAM',
  club: 'Nevada Rush',
  level: 'mls_next',
  yearsExp: '6',
  contract: false,
  proAcademy: false,
  relocate: true,
  passport: false,
  travel: true,
  available: 'now',
  interest: 'both',
  scholarship: false,
  videoUrl: 'youtu.be/abc123',
  emergencyName: 'María López',
  emergencyPhone: '702-555-0100',
  emergencyRelationship: 'Mother',
  waiverAccepted: true,
  signatureName: 'Jugador De Prueba',
  website: '',
});

async function post(body) {
  const res = mockRes();
  await register({ method: 'POST', body, headers: {} }, res);
  return res;
}

/* The 2027 dates open for sign-ups, priced — so the tests about the November
   dates are not tripped up by the January–April ones. */
const { EVENTS } = await import('../js/registro-config.js');
const Y27 = Object.fromEntries(EVENTS.filter((e) => e.open && ((e.start || '') >= '2026-12' || e.kind === 'camp'))
  .map((e) => [e.id, { price: '$150', payLink: 'https://buy.stripe.com/z' }]));

console.log('validation');

await test('a complete adult application is valid and normalised', () => {
  const { application: a, error } = validateApplication(adult());
  assert.equal(error, undefined);
  assert.equal(a.name, 'Jugador De Prueba');
  assert.equal(a.email, 'prueba@example.com');
  assert.equal(a.phone, '+523312345678');
  assert.equal(a.emergencyPhone, '7025550100');
  assert.equal(a.videoUrl, 'https://youtu.be/abc123');
  assert.equal(a.isMinor, false);
  assert.equal(a.guardianName, '');
  assert.equal(a.consentShare, false);
  // Height and weight are stored in cm and kg, whatever shape they were typed in.
  assert.equal(a.height, '178 cm');
  assert.equal(a.weight, '72 kg');
  assert.equal(a.mlsNext, true);   // level MLS NEXT
  assert.deepEqual(a.events, ['nov-10-11']);
});

await test('permission to share only counts as an explicit true', () => {
  assert.equal(validateApplication({ ...adult(), consentShare: 'true' }).application.consentShare, false);
  assert.equal(validateApplication({ ...adult(), consentShare: true }).application.consentShare, true);
});

await test('video link is optional: players may send it on WhatsApp instead', () => {
  const r = validateApplication({ ...adult(), videoUrl: '' });
  assert.equal(r.code, undefined);
  assert.equal(r.application.videoUrl, '');
});

await test('dangerous or broken video links are refused', () => {
  assert.equal(videoUrl('javascript:alert(1)'), null);
  assert.equal(videoUrl('data:text/html,hi'), null);
  assert.equal(videoUrl('not a link'), null);
  assert.equal(videoUrl('https://www.hudl.com/video/3/1'), 'https://www.hudl.com/video/3/1');
});

await test('international phones: 7 to 15 digits', () => {
  assert.equal(phone('123456'), null);
  assert.equal(phone('+1234567890123456'), null);
  assert.equal(phone('+421 905 123 456'), '+421905123456');
});

for (const [field, value, code] of [
  ['event', 'nope', 'event'],
  ['name', '', 'name'],
  ['dob', '', 'dob'],
  ['dob', '1800-01-01', 'dob_bad'],
  ['birthplace', '', 'birthplace'],
  ['nationalities', ' ', 'nationalities'],
  ['residence', '', 'residence'],
  ['phone', '12', 'phone'],
  ['email', 'x@y', 'email'],
  ['height', '', 'height'],
  ['height', '40', 'height'],
  ['weight', '', 'weight'],
  ['weight', '900', 'weight'],
  ['club', '', 'club'],
  ['level', 'world_cup', 'level'],
  ['yearsExp', 'many', 'years_exp'],
  ['contract', 'no', 'contract'],
  ['proAcademy', null, 'pro_academy'],
  ['relocate', undefined, 'relocate'],
  ['passport', 'yes', 'passport'],
  ['travel', 1, 'travel'],
  ['available', 'someday', 'available'],
  ['interest', 'tennis', 'interest'],
  ['gpa', '9.9', 'gpa'],
  ['scholarship', '', 'scholarship'],
  ['strongLeg', 'middle', 'strong_leg'],
  ['positionPrimary', 'QB', 'position_primary'],
  ['positionSecondary', '', 'position_secondary'],
  ['videoUrl', 'javascript:x', 'video_url'],
  ['emergencyName', '', 'emergency_name'],
  ['emergencyPhone', '', 'emergency_phone'],
  ['emergencyRelationship', '', 'emergency_relationship'],
  ['waiverAccepted', 'true', 'waiver'],
  ['signatureName', '  ', 'signature'],
]) {
  await test(`refuses bad ${field} with code ${code}`, () => {
    assert.equal(validateApplication({ ...adult(), [field]: value }).code, code);
  });
}

await test('each date takes only its own birth years, both ends included', () => {
  // The coach: 2003-2008, 2008-2011, 2011-2014 — nobody older, nobody younger.
  // Players under 13 also need the parent fields; this test is about the years.
  const check = (event, dob) => validateApplication({ ...adult(), event, dob, signatureName: 'A B',
    parentEmail: 'mama@ejemplo.com', parentConfirm: true, parentName: 'Ana B', parentPhone: '702 555 0100' });
  for (const [event, ok, bad] of [
    ['nov-10-11', ['2003-01-01', '2008-12-31'], ['2002-12-31', '2009-01-01']],
    ['nov-17-18', ['2008-01-01', '2011-12-31'], ['2007-12-31', '2012-01-01']],
    ['nov-24-25', ['2011-01-01', '2014-12-31'], ['2010-12-31', '2015-01-01']],
  ]) {
    for (const dob of ok) assert.equal(check(event, dob).error, undefined, event + ' ' + dob);
    for (const dob of bad) assert.equal(check(event, dob).code, 'event_age', event + ' ' + dob);
  }
});

await test('for a minor, the person signing is recorded as the guardian', () => {
  const ok = validateApplication({ ...adult(), event: 'nov-17-18', dob: '2010-03-02', signatureName: 'Ana Pérez',
    parentName: 'Ana Pérez', parentPhone: '702 555 0100' });
  assert.equal(ok.application.isMinor, true);
  assert.equal(ok.application.guardianName, 'Ana Pérez');
});

await test('an adult signs for themselves; no guardian is recorded', () => {
  assert.equal(validateApplication({ ...adult(), guardianName: 'X' }).application.guardianName, '');
});

console.log('register endpoint');

await test('GET is refused', async () => {
  const res = mockRes();
  await register({ method: 'GET', headers: {} }, res);
  assert.equal(res.statusCode, 405);
});

await test('honeypot answers 200 without saving', async () => {
  const res = await post({ ...adult(), website: 'spam.example' });
  assert.equal(res.statusCode, 200);
});

// A real 1x1 JPEG, so the magic-byte check sees genuine bytes.
const JPEG_1PX = 'data:image/jpeg;base64,' +
  '/9j/4AAQSkZJRgABAQEAYABgAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0a' +
  'HBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/wAALCAABAAEBAREA/8QAFAABAAAAAAAA' +
  'AAAAAAAAAAAACf/EABQQAQAAAAAAAAAAAAAAAAAAAAD/2gAIAQEAAD8AKp//2Q==';

await test('a headshot is required', async () => {
  const res = await post({ ...adult() });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'photo_missing');
});

await test('a file that is not an image is refused as the headshot', async () => {
  const fake = 'data:image/jpeg;base64,' + Buffer.from('<html>not a photo</html>').toString('base64');
  const res = await post({ ...adult(), photo: fake });
  assert.equal(res.body.code, 'photo_type');
});

await test('a real JPEG passes the photo check', async () => {
  const { decodePhoto } = await import('../lib/validate.js');
  assert.equal(decodePhoto(JPEG_1PX).type, 'image/jpeg');
});

await test('photos need the password', async () => {
  const { default: photo } = await import('../api/photo.js');
  const res = mockRes();
  await photo({ method: 'GET', headers: {}, query: { id: '1' } }, res);
  assert.equal(res.statusCode, 401);
});

await test('refusals carry a code', async () => {
  const res = await post({ ...adult(), waiverAccepted: false });
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.code, 'waiver');
});

console.log('admin endpoints');

await test('applicants list needs the password', async () => {
  const res = mockRes();
  await applicants({ method: 'GET', headers: {}, query: {} }, res);
  assert.equal(res.statusCode, 401);
});

await test('changing an applicant needs the password', async () => {
  const res = mockRes();
  await applicant({ method: 'PATCH', headers: {}, query: { id: '1' }, body: { status: 'selected' } }, res);
  assert.equal(res.statusCode, 401);
});

await test('a forged cookie is refused', () => {
  const req = { headers: { cookie: 'bepro_admin=' + (Date.now() + 99999) + '.deadbeef' } };
  assert.equal(auth.isSignedIn(req), false);
});

await test('a real cookie is accepted, and it is a session cookie', () => {
  const set = auth.issueCookie();
  assert.ok(!/Max-Age/i.test(set));
  const req = { headers: { cookie: set.split(';')[0] } };
  assert.equal(auth.isSignedIn(req), true);
});

await test('signed in: a bad status is refused before touching the database', async () => {
  const cookie = auth.issueCookie().split(';')[0];
  const res = mockRes();
  await applicant({ method: 'PATCH', headers: { cookie }, query: { id: '1' }, body: { status: 'maybe' } }, res);
  assert.equal(res.statusCode, 400);
});

await test("signed in: a bad parent email is refused before touching the database", async () => {
  const cookie = auth.issueCookie().split(';')[0];
  const res = mockRes();
  await applicant({ method: 'PATCH', headers: { cookie }, query: { id: '1' },
    body: { parentEmail: 'not-an-email', parentConfirm: true } }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error, 'parent_email');
});

await test('signed in: a bad video link is refused before touching the database', async () => {
  const cookie = auth.issueCookie().split(';')[0];
  for (const bad of ['javascript:alert(1)', 'not a link', '']) {
    const res = mockRes();
    await applicant({ method: 'PATCH', headers: { cookie }, query: { id: '1' }, body: { videoUrl: bad } }, res);
    assert.equal(res.statusCode, 400, bad);
    assert.equal(res.body.error, 'video_url', bad);
  }
});

await test('signed in: recording a parent permission needs the box ticked', async () => {
  const cookie = auth.issueCookie().split(';')[0];
  const res = mockRes();
  await applicant({ method: 'PATCH', headers: { cookie }, query: { id: '1' },
    body: { parentEmail: 'mama@ejemplo.com', parentConfirm: false } }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error, 'parent_confirm');
});

console.log('sharing');

const { default: shares } = await import('../api/shares.js');
const { default: share } = await import('../api/share.js');
const { scoutProfile, isToken } = await import('../lib/scout.js');

await test('managing share links needs the password', async () => {
  for (const method of ['GET', 'POST', 'DELETE']) {
    const res = mockRes();
    await shares({ method, headers: {}, query: {}, body: {} }, res);
    assert.equal(res.statusCode, 401, method);
  }
});

await test('the coach cannot grant permission on a player\'s behalf', async () => {
  const cookie = auth.issueCookie().split(';')[0];
  const res = mockRes();
  await applicant({ method: 'PATCH', headers: { cookie }, query: { id: '1' }, body: { consentShare: true } }, res);
  assert.equal(res.statusCode, 400);
});

await test('a malformed share token is refused before touching the database', async () => {
  for (const t of [undefined, '', 'abc', 'x'.repeat(43) + '!', "' OR 1=1 --"]) {
    const res = mockRes();
    await share({ method: 'GET', headers: {}, query: { t } }, res);
    assert.equal(res.statusCode, 404);
    const res2 = mockRes();
    await share({ method: 'GET', headers: {}, query: { t, photo: '1' } }, res2);
    assert.equal(res2.statusCode, 404);
  }
  assert.ok(isToken('A'.repeat(43)));
});

await test('a scout profile never carries contact, emergency, guardian, notes or exact birth date', () => {
  const row = {
    id: 7, name: 'X', dob: new Date('2008-05-04T00:00:00Z'), birthplace: 'B', nationalities: 'N',
    height: 'h', weight: 'w', mls_next: true, strong_leg: 'left', position_primary: 'ST',
    position_secondary: 'LW', video_url: 'https://v.example', status: 'selected', has_photo: true,
    phone: '+1', email: 'e@x.com', emergency_name: 'E', emergency_phone: '1', guardian_name: 'G', coach_note: 'secret',
    parent_name: 'Papá Secreto', parent_phone: '+1999',
    profile: { residence: 'Las Vegas', club: 'Rush', level: 'ecnl', yearsExp: 5, school: 'Secret High', gpa: '3.9',
      passport: true, passportCountry: 'Secretland', contract: true, available: 'now' },
  };
  const p = scoutProfile(row, 'A'.repeat(43));
  const json = JSON.stringify(p);
  for (const leak of ['+1', 'e@x.com', 'secret', '2008-05-04', '"G"', '"E"', 'selected',
    'Papá Secreto', 'Secret High', '3.9', 'Secretland']) assert.ok(!json.includes(leak), leak);
  assert.equal(p.birthYear, '2008');
  // From the 2026-11-19 profile only residence, club, level and experience —
  // what the consent text (CONSENT_VERSION 2026-11-19) names.
  assert.deepEqual(Object.keys(p).sort(), ['age', 'birthYear', 'birthplace', 'club', 'height', 'id', 'level',
    'levelOther', 'mlsNext', 'name', 'nationalities', 'photo', 'positionPrimary', 'positionSecondary', 'residence',
    'strongLeg', 'videoUrl', 'weight', 'yearsExp']);
});

console.log('sign-up page');

const validateSrc = readFileSync(new URL('../lib/validate.js', import.meta.url), 'utf8');
const serverCodes = new Set([...validateSrc.matchAll(/fail\('([a-z_]+)'/g)].map((m) => m[1]));
['photo_missing', 'photo_bad', 'photo_big', 'photo_type'].forEach((c) => serverCodes.add(c));
serverCodes.add('duplicate').add('server_error').add('not_configured');

await test('every server refusal code has a message on the sign-up page', () => {
  const missing = [...serverCodes].filter((c) => !REFUSALS[c]);
  assert.deepEqual(missing, []);
});

await test('every rg_ key used exists in Spanish and English', () => {
  const i18nSrc = readFileSync(new URL('../js/i18n.js', import.meta.url), 'utf8')
    .replace("document.addEventListener('DOMContentLoaded', () => I18N.init());", '');
  const T = new Function(i18nSrc + '; return BEPRO_TRANSLATIONS;')();
  const pages = ['../registro.html', '../js/registro.js']
    .map((p) => readFileSync(new URL(p, import.meta.url), 'utf8')).join('\n');
  const used = new Set([...pages.matchAll(/['"](rg_[a-z0-9_]+)['"]/g)].map((m) => m[1]));
  for (const lang of ['es', 'en']) {
    const missing = [...used].filter((k) => T[lang][k] === undefined);
    assert.deepEqual(missing, [], lang + ' is missing keys');
  }
});

/* ---------- under 13: a parent fills the form ---------- */
const childDob = () => '2014-01-15';   // 11 or 12 years old, inside the nov-24-25 years

await test('under 13 needs a parent email and their confirmation', () => {
  const base = { ...adult(), dob: childDob(), event: 'nov-24-25', parentName: 'Ana B', parentPhone: '702 555 0100' };
  assert.equal(validateApplication(base).code, 'parent_email');
  assert.equal(validateApplication({ ...base, parentEmail: 'mama@ejemplo.com' }).code, 'parent_confirm');
  const ok = validateApplication({ ...base, parentEmail: 'Mama@Ejemplo.com', parentConfirm: true });
  assert.equal(ok.code, undefined);
  assert.equal(ok.application.parentEmail, 'mama@ejemplo.com');
  assert.equal(ok.application.parentConfirmed, true);
});

await test('13 and over does not ask for a parent email', () => {
  const a = validateApplication(adult()).application;
  assert.equal(a.parentEmail, '');
  assert.equal(a.parentConfirmed, false);
});

/* ---------- sign-in lockout ---------- */
const { nextState, clientIp, MAX_FAILS, LOCK_MINUTES } = await import('../lib/lockout.js');

await test('wrong tries add up and then lock the address', () => {
  const now = new Date('2026-09-19T20:00:00Z');
  let row = null;
  for (let i = 1; i < MAX_FAILS; i++) {
    const st = nextState(row, false, now);
    assert.equal(st.fails, i);
    assert.equal(st.locked, false);
    row = { fails: st.fails, locked_until: st.lockedUntil };
  }
  const last = nextState(row, false, now);
  assert.equal(last.locked, true);
  assert.equal(last.minutesLeft, LOCK_MINUTES);
});

await test('while locked, even the right password is refused', () => {
  const now = new Date('2026-09-19T20:00:00Z');
  const row = { fails: MAX_FAILS, locked_until: new Date('2026-09-19T20:10:00Z') };
  assert.equal(nextState(row, true, now).locked, true);
  assert.equal(nextState(row, false, now).minutesLeft, 10);
});

await test('the lock runs out and the count starts over', () => {
  const now = new Date('2026-09-19T20:20:00Z');
  const row = { fails: MAX_FAILS, locked_until: new Date('2026-09-19T20:10:00Z') };
  const st = nextState(row, false, now);
  assert.equal(st.locked, false);
  assert.equal(st.fails, 1);
});

await test('the right password clears the count', () => {
  const st = nextState({ fails: 3, locked_until: null }, true);
  assert.equal(st.fails, 0);
  assert.equal(st.locked, false);
});

await test('the client address is the first one in x-forwarded-for', () => {
  assert.equal(clientIp({ headers: { 'x-forwarded-for': '203.0.113.7, 70.1.1.1' } }), '203.0.113.7');
  assert.equal(clientIp({ headers: {} }), 'unknown');
});

/* ---------- the invitation email ---------- */

const invitee = (over = {}) => ({
  id: 7, event: 'nov-24-25', name: 'Diego Martínez López', dob: '2014-05-02',
  email: 'diego@example.com', formLang: 'es', videoUrl: '', status: 'selected',
  parentConfirmedAt: null, parentEmail: '', invitedAt: null, inviteCount: 0, ...over,
});

await test('the email asks for what this player is actually missing', () => {
  const now = new Date('2026-10-01T00:00:00Z');
  // 12 years old, nobody gave permission: ask the parent.
  assert.deepEqual(asksFor(invitee(), now), { parent: true });
  // Permission on record: nothing to ask.
  assert.deepEqual(asksFor(invitee({ parentConfirmedAt: '2026-09-20T00:00:00Z' }), now), { parent: false });
  // A 17-year-old is not a child: never the parent block.
  assert.deepEqual(asksFor(invitee({ dob: '2008-05-02' }), now), { parent: false });
});

await test('the invitation is written in the language the player used', () => {
  const es = buildInvite(invitee());
  const en = buildInvite(invitee({ formLang: 'en' }));
  assert.equal(es.lang, 'es');
  assert.match(es.subject, /fuiste seleccionado/);
  assert.match(es.text, /Hola Diego,/);
  assert.equal(en.lang, 'en');
  assert.match(en.subject, /you've been selected/);
  assert.match(en.text, /Hi Diego,/);
});

await test('only price and payment link are needed; venue, time and deadline are not (coach, 2026-09-23)', () => {
  const settings = cleanPayment({
    logistics: { ...Y27,
      'nov-10-11': { price: '$365', payLink: 'https://buy.stripe.com/a' },
      'nov-17-18': { price: '$365', payLink: 'https://buy.stripe.com/a' },
      'nov-24-25': { price: '$95', payLink: 'https://buy.stripe.com/b' },
    },
  });
  assert.deepEqual(missingDetails(settings), []);
  // Even a venue saved before today stays out of the email.
  settings.logistics['nov-24-25'].venue = 'Cancha Secreta';
  settings.deadline = { es: '1 de noviembre', en: 'November 1' };
  const es = buildInvite(invitee(), { settings });
  const en = buildInvite(invitee({ formLang: 'en' }), { settings });
  for (const m of [es, en]) assert.doesNotMatch(m.text + m.html, /Cancha Secreta|noviembre 1|1 de noviembre|November 1/);
  assert.match(es.text, /Cuando hagas tu pago te mandamos todos los detalles/);
  assert.match(es.text, /Los registros se cierran cuando se llena el evento\./);
  assert.match(en.text, /Registration closes when the event is full\./);
});

await test('the invitation says nothing about refunds (coach, 2026-09-23)', () => {
  // A stored refund line from before must not come back either.
  const settings = { ...cleanPayment({}), refund: { es: 'No se devuelve.', en: 'No refunds.' } };
  for (const lang of ['es', 'en']) {
    const mail = buildInvite(invitee({ formLang: lang }), { settings });
    assert.doesNotMatch(mail.text + mail.html, /devol|reembols|refund/i);
  }
  assert.ok(!missingDetails(cleanPayment({})).some((m) => /devuelve/.test(m)));
});

await test('the permission block appears only when a link was made for it', () => {
  const without = buildInvite(invitee());
  assert.equal(/permiso\.html/.test(without.text), false);

  const with_ = buildInvite(invitee(), { parentLink: 'https://bepro.futbol/permiso.html?t=abc' });
  assert.match(with_.text, /permiso\.html\?t=abc/);
  assert.match(with_.html, /permiso\.html\?t=abc/);

  // A player old enough never gets it, even if a link is passed by mistake.
  const grown = buildInvite(invitee({ dob: '2008-05-02' }), { parentLink: 'https://x/permiso.html?t=abc' });
  assert.equal(/permiso\.html/.test(grown.text), false);
});

await test('the invitation never asks for a video, even when none was sent (coach, 2026-09-24)', () => {
  for (const lang of ['es', 'en']) {
    const m = buildInvite(invitee({ videoUrl: '', formLang: lang }));
    assert.doesNotMatch(m.text + m.html, /video/i);
  }
});

await test('BE PRO Camp: the invitation and the messages talk about the camp, not scouting (coach, 2026-11-26)', () => {
  const settings = cleanPayment({ logistics: { ...Y27 } });
  const camper = invitee({ event: 'camp-1', dob: '2013-04-02', parentConfirmedAt: '2026-11-20' });
  for (const lang of ['es', 'en']) {
    const m = buildInvite({ ...camper, formLang: lang }, { settings });
    assert.match(m.subject + m.text, /BE PRO Camp/);
    assert.doesNotMatch(m.subject + m.text, /scouting|seleccionado|selected/i);
  }
  const scout = buildInvite(invitee(), { settings: cleanPayment({ logistics: { 'nov-24-25': { price: '$95', payLink: 'https://buy.stripe.com/b' } } }) });
  assert.match(scout.text, /scouting/, 'scouting invitations unchanged');
});

await test('BE PRO Camp is first come, first serve: thanks for signing up, spots go to the first to pay (Frank, 2026-12-01)', async () => {
  const { buildWhatsApp } = await import('../lib/invite.js');
  const settings = cleanPayment({ logistics: { ...Y27 } });
  const camper = invitee({ event: 'camp-1', dob: '2013-04-02', parentConfirmedAt: '2026-11-20', parentPhone: '7025550101', parentName: 'Ana' });
  const es = buildInvite({ ...camper, formLang: 'es' }, { settings });
  assert.match(es.text, /Hola, familia de .*\n[^]*Gracias por la inscripción al BE PRO Camp/);
  assert.match(es.text, /primeros en pagar/);
  assert.doesNotMatch(es.text, /Revisamos tu registro/, 'nobody reviews camp sign-ups');
  const en = buildInvite({ ...camper, formLang: 'en' }, { settings });
  assert.match(en.text, /first to pay/);
  assert.match(buildWhatsApp(camper, { settings }).text, /primeros en pagar/);
  assert.match(buildWhatsApp(camper, { settings, to: 'parent' }).text, /Gracias por registrar a/);
  const scout = buildInvite(invitee(), { settings: cleanPayment({ logistics: { 'nov-24-25': { price: '$95', payLink: 'https://buy.stripe.com/b' } } }) });
  assert.doesNotMatch(scout.text, /primeros en pagar/, 'scouting invitations unchanged');
  assert.match(scout.text, /se cierran cuando se llena el evento/);
});

await test('a full camp has its own message on the sign-up page, in both languages', () => {
  assert.deepEqual(REFUSALS.camp_full, ['event', 'rg_err_camp_full']);
  const src = readFileSync(new URL('../js/i18n.js', import.meta.url), 'utf8');
  for (const k of ['rg_err_camp_full', 'rg_done_camp_sent', 'rg_done_camp_later', 'camp_full']) {
    assert.equal(src.split('    ' + k + ':').length - 1, 2, k + ' in es and en');
  }
});

console.log('camp short form');
const campKid = (o = {}) => ({ events: ['camp-2'], name: 'Niña Camp', dob: '2013-05-05',
  positionPrimary: 'CM', positionSecondary: 'ST', parentName: 'Ana Pérez', parentPhone: '702 555 0199',
  parentEmail: 'Ana@Ejemplo.com', emergencyName: 'Luis Pérez', emergencyPhone: '702 555 0100',
  emergencyRelationship: 'Papá', medical: 'Asma', medicalAuth: true, waiverAccepted: true, signatureName: 'Ana Pérez',
  parentConfirm: true, website: '', ...o });

await test('camp only: the short form is enough — no photo, club, passport, height or scout questions (coach, 2026-12-01)', () => {
  const r = validateApplication(campKid());
  assert.equal(r.error, undefined, r.error);
  const a = r.application;
  assert.equal(a.camp, true);
  assert.equal(a.email, 'ana@ejemplo.com', 'everything goes to the parent');
  assert.equal(a.phone, '7025550199');
  assert.equal(a.strongLeg, '');
  assert.equal(a.consentShare, false, 'never shared with scouts');
  assert.equal(a.parentConfirmed, true);
  assert.equal(a.guardianName, 'Ana Pérez');
  assert.deepEqual(a.profile, { camp: true, medical: 'Asma', medicalAuth: true });
});

await test('camp only: each required piece is asked for, in order', () => {
  const cases = [['positionSecondary', 'position_secondary'], ['parentName', 'parent_name'], ['parentPhone', 'parent_phone'],
    ['emergencyName', 'emergency_name'], ['emergencyRelationship', 'emergency_relationship'],
    ['signatureName', 'signature'], ['parentEmail', 'parent_email']];
  for (const [k, code] of cases) assert.equal(validateApplication(campKid({ [k]: '' })).code, code, k);
  assert.equal(validateApplication(campKid({ medicalAuth: false })).code, 'medical_auth', 'emergency care permission is required');
  assert.equal(validateApplication(campKid({ waiverAccepted: false })).code, 'waiver');
  assert.equal(validateApplication(campKid({ parentConfirm: false })).code, 'parent_confirm');
  assert.equal(validateApplication(campKid({ dob: '2010-01-01' })).code, 'event_age', 'wrong camp group');
  assert.equal(validateApplication(campKid({ medical: '' })).application.profile.medical, '', 'medical is optional');
});

await test('camp plus a scouting date still needs the full form', () => {
  const r = validateApplication(campKid({ events: ['camp-1', '2027-01-colegio'], dob: '2010-05-05' }));
  assert.equal(r.code, 'birthplace');
});

await test('every camp-only field on the page has its words in both languages', () => {
  const src = readFileSync(new URL('../js/i18n.js', import.meta.url), 'utf8');
  for (const k of ['rg_c1', 'rg_c2', 'rg_c3', 'rg_c4', 'rg_c5', 'rg_c6', 'rg_parent_help_camp', 'rg_medical', 'rg_medical_help']) {
    assert.equal(src.split('    ' + k + ':').length - 1, 2, k);
  }
});

await test('a name with html in it cannot break out into the email', () => {
  const mail = buildInvite(invitee({ name: '<script>alert(1)</script> Pérez' }));
  assert.equal(mail.html.includes('<script>'), false);
  assert.match(mail.html, /&lt;script&gt;/);
});

await test('the email refuses to go out while the payment details are missing', () => {
  // Nothing typed yet: a half-written email about money must never reach a
  // family, so every missing piece is named.
  const empty = cleanPayment({});
  assert.equal(isReady(empty), false);
  assert.ok(missingDetails(empty).some((m) => m.startsWith('el costo del')));
  assert.ok(missingDetails(empty).some((m) => m.startsWith('el link de pago del')));

  // Everything filled in: ready.
  const full = cleanPayment({
    logistics: { ...Y27,
      'nov-10-11': { price: '$365', payLink: 'https://buy.stripe.com/a' },
      'nov-17-18': { price: '$365', payLink: 'https://buy.stripe.com/a' },
      'nov-24-25': { price: '$95', payLink: 'https://buy.stripe.com/b' },
    },
  });
  assert.deepEqual(missingDetails(full), []);
  assert.equal(isReady(full), true);
});

await test("the coach's typing is cleaned before it can reach an email", () => {
  const p = cleanPayment({
    bring: { es: ['Agua', '', '  Botines ', 'x'.repeat(500)], en: [] },
    logistics: { 'nov-10-11': { venue: 'Cancha A', time: '9 AM' }, 'no-such-event': { venue: 'x' } },
  });
  assert.deepEqual(p.bring.es.slice(0, 2), ['Agua', 'Botines']);
  assert.equal(p.bring.es[2].length, 120);
  assert.equal(p.logistics['no-such-event'], undefined);
  assert.equal(p.logistics['nov-10-11'].venue, 'Cancha A');
});

await test('an empty settings object never crashes the email', () => {
  const mail = buildInvite(invitee(), { settings: EMPTY });
  assert.match(mail.text, /Hola Diego,/);
});

await test('signed out: the invitation endpoints say nothing at all', async () => {
  for (const method of ['GET', 'POST']) {
    const res = mockRes();
    await invite({ method, headers: {}, query: { id: '1' } }, res);
    assert.equal(res.statusCode, 401, method);
  }
});

await test('signed in: a bad id never reaches the database', async () => {
  const cookie = auth.issueCookie().split(';')[0];
  for (const id of ['0', '-3', 'abc', '']) {
    const res = mockRes();
    await invite({ method: 'GET', headers: { cookie }, query: { id } }, res);
    assert.equal(res.statusCode, 400, id);
    assert.equal(res.body.error, 'bad_id');
  }
});

await test('a player who already paid is never sent another invitation (it would ask them to pay twice)', () => {
  const settings = { logistics: { 'nov-24-25': { price: '$95', payLink: 'https://buy.stripe.com/b' } } };
  const paid = blockers(invitee({ status: 'selected', paidAt: '2026-09-25T00:18:00Z' }), settings);
  assert.equal(paid.length, 1);
  assert.match(paid[0], /ya pagó/);
  assert.match(paid[0], /Reenviar detalles/);
  // Even a paid player who is somehow not marked Invitado gets the one clear reason.
  assert.match(blockers(invitee({ status: 'pending', paidAt: '2026-09-25T00:18:00Z' }), settings)[0], /ya pagó/);
  // Not paid: the usual checks, and no mention of paying.
  assert.ok(!blockers(invitee({ status: 'selected', paidAt: null }), settings).some((b) => /ya pagó/.test(b)));
});

/* ---------- the parent's permission link ---------- */

await test('a link that is not a real token is refused before any query', async () => {
  for (const t of ['', 'x', '../../etc/passwd', "' OR 1=1 --", 'a'.repeat(42)]) {
    const res = mockRes();
    await permiso({ method: 'GET', headers: {}, query: { t } }, res);
    assert.equal(res.statusCode, 404, JSON.stringify(t));
  }
});

await test('the permission page says who, and only who', async () => {
  const res = mockRes();
  await permiso({ method: 'POST', headers: {}, body: { t: 'a'.repeat(43), who: 'maybe' } }, res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error, 'who');
});

await test('the permission page is never indexed or cached', async () => {
  const res = mockRes();
  await permiso({ method: 'GET', headers: {}, query: { t: 'x' } }, res);
  assert.equal(res.headers['Cache-Control'], 'no-store');
  assert.equal(res.headers['X-Robots-Tag'], 'noindex, nofollow');
});


/* ---------- Instagram and TikTok ---------- */

await test('a social name is accepted however people paste it', () => {
  for (const given of ['diego10', '@diego10', 'instagram.com/diego10', 'https://www.instagram.com/diego10',
                       'https://instagram.com/diego10/', 'instagram.com/diego10?igsh=abc']) {
    assert.equal(handle(given, 'instagram.com/'), 'diego10', given);
  }
  assert.equal(handle('@diego.10_', 'tiktok.com/'), 'diego.10_');
  assert.equal(handle('tiktok.com/@diego10', 'tiktok.com/'), 'diego10');
});

await test('Instagram is optional and junk is refused; TikTok is no longer asked', () => {
  const ok = validateApplication({ ...adult(), instagram: '', tiktok: 'whatever' });
  assert.equal(ok.code, undefined);
  assert.equal(ok.application.instagram, '');
  assert.equal(ok.application.tiktok, '');
  assert.equal(validateApplication({ ...adult(), instagram: 'two words' }).code, 'instagram');
});

await test('the Instagram name is stored without the @ or the link', () => {
  const r = validateApplication({ ...adult(), instagram: '@Diego_10' });
  assert.equal(r.application.instagram, 'Diego_10');
});

await test('every date needs its own checkout link', () => {
  const base = {
    deadline: { es: '1 de noviembre', en: '' },
    logistics: { ...Y27,
      'nov-10-11': { venue: 'Cancha A', time: '9 AM', price: '$365', payLink: 'https://buy.stripe.com/aaa' },
      'nov-17-18': { venue: 'Cancha A', time: '9 AM', price: '$365', payLink: 'https://buy.stripe.com/aaa' },
      'nov-24-25': { venue: 'Cancha A', time: '9 AM', price: '$95', payLink: 'https://buy.stripe.com/bbb' },
    },
  };
  assert.deepEqual(missingDetails(cleanPayment(base)), []);

  // Drop one link and it is not: nobody on that date could pay.
  const short = JSON.parse(JSON.stringify(base));
  short.logistics['nov-24-25'].payLink = '';
  assert.deepEqual(missingDetails(cleanPayment(short)), ['el link de pago del 24 y 25 de noviembre']);
});

await test('only an https link is ever put in front of a family', () => {
  const p = cleanPayment({
    logistics: { ...Y27,
      'nov-10-11': { payLink: 'https://buy.stripe.com/ok' },
      'nov-17-18': { payLink: 'javascript:alert(1)' },
      'nov-24-25': { payLink: 'buy.stripe.com/no-scheme' },
    },
  });
  assert.equal(p.logistics['nov-10-11'].payLink, 'https://buy.stripe.com/ok');
  assert.equal(p.logistics['nov-17-18'].payLink, '');
  assert.equal(p.logistics['nov-24-25'].payLink, '');
});

await test('the payment button carries that date\'s own link', () => {
  const settings = cleanPayment({
    amount: { es: '$120', en: '' },
    logistics: { 'nov-24-25': { venue: 'Cancha A', time: '9 AM', payLink: 'https://buy.stripe.com/bbb' } },
  });
  const mail = buildInvite(invitee(), { settings });
  assert.match(mail.text, /Reservar mi lugar: https:\/\/buy\.stripe\.com\/bbb\?client_reference_id=bp-7/);
  assert.match(mail.html, /href="https:\/\/buy\.stripe\.com\/bbb\?client_reference_id=bp-7"/);

  // A player on another date never sees it.
  const other = buildInvite(invitee({ event: 'nov-10-11', dob: '2008-05-02' }), { settings });
  assert.equal(/buy\.stripe\.com/.test(other.text), false);
});

await test('each date can cost a different amount', () => {
  const settings = cleanPayment({
    logistics: { ...Y27,
      'nov-10-11': { venue: 'Cancha A', time: '9 AM', price: '$365', payLink: 'https://buy.stripe.com/a' },
      'nov-17-18': { venue: 'Cancha A', time: '9 AM', price: '$365', payLink: 'https://buy.stripe.com/a' },
      'nov-24-25': { venue: 'Cancha B', time: '9 AM', price: '$95', payLink: 'https://buy.stripe.com/b' },
    },
  });
  // Each player is told their own date's price, never another one's.
  assert.match(buildInvite(invitee(), { settings }).text, /Costo: \$95/);
  assert.match(buildInvite(invitee({ event: 'nov-10-11', dob: '2008-05-02' }), { settings }).text,
    /Costo: \$365/);
});

await test('a price is needed on every date', () => {
  const each = cleanPayment({
    deadline: { es: '1 de noviembre', en: '' },
    logistics: { ...Y27,
      'nov-10-11': { venue: 'A', time: '9', price: '$120', payLink: 'https://buy.stripe.com/a' },
      'nov-17-18': { venue: 'A', time: '9', price: '$120', payLink: 'https://buy.stripe.com/a' },
      'nov-24-25': { venue: 'B', time: '9', price: '$150', payLink: 'https://buy.stripe.com/b' },
    },
  });
  assert.deepEqual(missingDetails(each), []);

  // Take one price away and nothing covers that date.
  const gap = JSON.parse(JSON.stringify(each));
  gap.logistics['nov-17-18'].price = '';
  assert.ok(missingDetails(cleanPayment(gap)).some((m) => m.startsWith('el costo del')));
});
console.log('payments');

const stripe = await import('../lib/stripe.js');
const { recordCheckout, sendDetails } = await import('../lib/payments.js');
const { buildDetails, detailsMissing } = await import('../lib/details.js');
const { default: stripeHook } = await import('../api/stripe.js');

/* A stand-in for Postgres: just enough of the four queries payments use. */
function fakeDb(applicants) {
  const db = { applicants, payments: [], sql: [] };
  db.query = async (text, params = []) => {
    db.sql.push(text);
    if (/^SELECT id, event FROM applicants WHERE id = \$1/.test(text)) {
      return { rows: applicants.filter((a) => a.id === params[0] && !a.deletedAt).map((a) => ({ id: a.id, event: a.event })) };
    }
    if (/lower\(email\) = \$1 OR lower\(parent_email\) = \$1/.test(text)) {
      return { rows: applicants.filter((a) => !a.deletedAt && a.status === 'selected' &&
        (a.email.toLowerCase() === params[0] || (a.parentEmail || '').toLowerCase() === params[0])).map((a) => ({ id: a.id, event: a.event })) };
    }
    if (/^\s*INSERT INTO payments/.test(text)) {
      if (db.payments.some((p) => p.session === params[0])) return { rows: [] };
      db.payments.push({ session: params[0], applicantId: params[1], amount: params[4] });
      return { rows: [{ id: db.payments.length }] };
    }
    if (/UPDATE applicants SET paid_at/.test(text)) {
      const a = applicants.find((x) => x.id === params[0]);
      if (!a.paidAt) a.paidAt = 'now';
      a.paidAmount = params[1];
      return { rows: [] };
    }
    if (/^\s*INSERT INTO emails/.test(text)) {
      (db.emails = db.emails || []).push({ id: params[0], applicantId: params[1], kind: params[2], to: params[3] });
      return { rows: [] };
    }
    if (/UPDATE applicants SET details_sent_at/.test(text)) {
      const a = applicants.find((x) => x.id === params[0]);
      a.detailsSentAt = 'now'; a.detailsTo = params[1];
      return { rows: [] };
    }
    throw new Error('unexpected query: ' + text);
  };
  return db;
}

const session = (over = {}) => ({
  id: 'cs_test_1', payment_status: 'paid', amount_total: 36500, currency: 'usd',
  client_reference_id: 'bp-7', payment_link: 'plink_1',
  customer_details: { email: 'papa@example.com', name: 'Papá Martínez' }, ...over,
});

await test('the payment link carries the player, and only a Stripe link does', () => {
  assert.equal(stripe.checkoutLink('https://buy.stripe.com/abc', 42), 'https://buy.stripe.com/abc?client_reference_id=bp-42');
  assert.equal(stripe.checkoutLink('https://example.com/pay', 42), 'https://example.com/pay');
  assert.equal(stripe.checkoutLink('', 42), '');
  assert.equal(stripe.idFromRef('bp-42'), 42);
  for (const bad of ['42', 'bp-', 'bp-4x', "bp-1' OR 1=1", null, 'xx-42']) assert.equal(stripe.idFromRef(bad), null);
});

await test('a Stripe message is believed only with the right signature, and only while fresh', () => {
  const body = JSON.stringify({ type: 'checkout.session.completed' });
  const now = 1_800_000_000;
  const good = stripe.signForTest(body, 'whsec_x', now);
  assert.ok(stripe.verifyEvent(body, good, 'whsec_x', now));
  assert.equal(stripe.verifyEvent(body, good, 'whsec_other', now), null);
  assert.equal(stripe.verifyEvent(body + ' ', good, 'whsec_x', now), null);
  assert.equal(stripe.verifyEvent(body, good, 'whsec_x', now + 301), null);
  assert.equal(stripe.verifyEvent(body, 't=1,v1=zz', 'whsec_x', now), null);
  assert.equal(stripe.verifyEvent(body, '', 'whsec_x', now), null);
});

await test('amounts read the way people write them', () => {
  assert.equal(stripe.formatAmount(36500, 'usd'), '$365');
  assert.equal(stripe.formatAmount(9550, 'usd'), '$95.50');
  assert.equal(stripe.formatAmount(100000, 'mxn'), '1000 MXN');
});

await test('a payment lands on the player whose link was used, once', async () => {
  const db = fakeDb([invitee()]);
  const r = await recordCheckout(session(), db);
  assert.equal(r.recorded, true);
  assert.equal(r.applicantId, 7);
  assert.equal(db.applicants[0].paidAmount, '$365');
  // Stripe sends the same message again: nothing changes.
  const again = await recordCheckout(session(), db);
  assert.equal(again.duplicate, true);
  assert.equal(db.payments.length, 1);
});

await test('without a reference, one invited player with that email is matched — two are not', async () => {
  const one = fakeDb([invitee({ parentEmail: 'papa@example.com' })]);
  assert.equal((await recordCheckout(session({ client_reference_id: null }), one)).applicantId, 7);

  const two = fakeDb([invitee({ parentEmail: 'papa@example.com' }), invitee({ id: 8, parentEmail: 'papa@example.com' })]);
  const r = await recordCheckout(session({ client_reference_id: null }), two);
  assert.equal(r.applicantId, null);
  assert.equal(two.payments.length, 1, 'kept anyway, as unmatched');
});

await test('security: a cheaper payment carrying another player\'s reference does not mark them paid', async () => {
  const { priceCents, coversEvent } = await import('../lib/payments.js');
  assert.equal(priceCents('$365'), 36500);
  assert.equal(priceCents('$1,250.50'), 125050);
  assert.equal(priceCents('365 USD'), 36500);
  assert.equal(priceCents('a definir'), null);
  assert.equal(priceCents('Nov 10-11: $365'), 36500, 'the $ amount wins over the dates');
  assert.equal(priceCents('$365 o $300 si pagas antes'), null, 'two prices → not checked');
  assert.equal(priceCents('$1.250,50'), null, 'not US style → not checked');
  assert.equal(coversEvent({ amount_total: 32850, amount_subtotal: 36500, currency: 'usd' }, invitee().event, { logistics: { [invitee().event]: { price: '$365' } } }), true,
    'a coupon the coach gave still matches');
  assert.equal(coversEvent({ amount_total: 270000, amount_subtotal: 270000, currency: 'mxn',
    currency_conversion: { source_currency: 'usd', amount_subtotal: 36500, amount_total: 36500, fx_rate: '0.054' } },
    invitee().event, { logistics: { [invitee().event]: { price: '$365' } } }), true, 'a family paying in pesos (Adaptive Pricing) still matches');
  const prices = { logistics: { [invitee().event]: { price: '$365' } } };
  assert.equal(coversEvent({ amount_total: 36500, currency: 'usd' }, invitee().event, prices), true);
  assert.equal(coversEvent({ amount_total: 9500, currency: 'usd' }, invitee().event, prices), false);
  assert.equal(coversEvent({ amount_total: 36500, currency: 'mxn' }, invitee().event, prices), false);
  assert.equal(coversEvent({ amount_total: 100, currency: 'usd' }, invitee().event, { logistics: {} }), true, 'no price typed → cannot check');

  const cheap = fakeDb([invitee()]);
  const r = await recordCheckout(session({ amount_total: 9500 }), { query: cheap.query, settings: prices });
  assert.equal(r.applicantId, null, 'left for the coach to look at');
  assert.equal(cheap.applicants[0].paidAt, undefined);
  assert.equal(cheap.payments.length, 1, 'the payment is still recorded, as unmatched');

  const right = fakeDb([invitee()]);
  assert.equal((await recordCheckout(session(), { query: right.query, settings: prices })).applicantId, 7);

  const sibling = fakeDb([invitee({ deletedAt: 'x' }), invitee({ id: 8, parentEmail: 'papa@example.com' })]);
  assert.equal((await recordCheckout(session(), { query: sibling.query, settings: prices })).applicantId, null,
    'a link naming a player who no longer qualifies is never handed to a sibling by email');
  const cheapSib = fakeDb([invitee(), invitee({ id: 8, parentEmail: 'papa@example.com' })]);
  assert.equal((await recordCheckout(session({ amount_total: 9500, amount_subtotal: 9500 }), { query: cheapSib.query, settings: prices })).applicantId, null);
});

await test('an unpaid or empty session records nothing', async () => {
  const db = fakeDb([invitee()]);
  assert.equal((await recordCheckout(session({ payment_status: 'unpaid' }), db)).skipped, 'not_paid');
  assert.equal((await recordCheckout({}, db)).skipped, 'no_session');
  assert.equal(db.payments.length, 0);
});

const detailSettings = () => cleanPayment({
  bring: { es: ['Espinilleras', 'Agua'], en: [] },
  logistics: { 'nov-24-25': { venue: 'Kellogg Zaher, Las Vegas', time: '9:00 AM', price: '$95', payLink: 'https://buy.stripe.com/b' } },
});

await test('the details email has the venue, time, map and what to bring — in their language', () => {
  const es = buildDetails(invitee(), { settings: detailSettings(), amount: '$95' });
  assert.match(es.subject, /Pago recibido/);
  assert.match(es.text, /Recibimos tu pago de \$95/);
  assert.match(es.text, /Kellogg Zaher, Las Vegas\n9:00 AM/);
  assert.match(es.text, /- Espinilleras/);
  assert.match(es.html, /google\.com\/maps\/search/);
  const en = buildDetails(invitee({ formLang: 'en' }), { settings: detailSettings() });
  assert.match(en.subject, /Payment received/);
  assert.match(en.text, /- Agua/, 'no English list, so the Spanish one is used');
});

await test("each player is told only their own birth year's check-in (coach's schedule, 2026-09-24)", async () => {
  const { checkInFor } = await import('../lib/details.js');
  const d1011 = '2003, 2004, 2005: 9:30 AM\n2006, 2007, 2008: 11:00 AM';
  const d1718 = '2008, 2009: 9:30 AM\n2010, 2011: 11 AM';
  const d2425 = '2011, 2012: 11:30 AM\n2013, 2014: 1 PM';
  assert.equal(checkInFor(d1011, '2003-02-01'), '9:30 AM');
  assert.equal(checkInFor(d1011, '2005-12-31'), '9:30 AM');
  assert.equal(checkInFor(d1011, '2006-01-01'), '11:00 AM');
  assert.equal(checkInFor(d1011, '2008-06-15'), '11:00 AM');
  assert.equal(checkInFor(d1718, '2008-06-15'), '9:30 AM');
  assert.equal(checkInFor(d1718, '2011-03-03'), '11 AM');
  assert.equal(checkInFor(d2425, '2011-03-03'), '11:30 AM');
  assert.equal(checkInFor(d2425, '2014-09-09'), '1 PM');
  // Ranges work too, and a year nobody listed gets no guess.
  assert.equal(checkInFor('2003-2005: 9:30 AM\n2006-2008: 11:00 AM', '2004-01-01'), '9:30 AM');
  assert.equal(checkInFor(d1011, '2010-01-01'), null);
  assert.equal(checkInFor('9:00 AM', '2010-01-01'), null);

  const settings = cleanPayment({
    bring: { es: ['Short y calcetas negras'], en: [] },
    logistics: { 'nov-10-11': { venue: 'Ed Fountain Park #1, 1400 N Decatur Blvd, Las Vegas, NV 89108', time: d1011 } },
  });
  assert.equal(settings.logistics['nov-10-11'].time, d1011, 'the lines survive saving');
  const mail = buildDetails(invitee({ event: 'nov-10-11', dob: '2007-04-04' }), { settings });
  assert.match(mail.text, /Check-in: 11:00 AM/);
  assert.doesNotMatch(mail.text + mail.html, /9:30/, 'never the other group\'s time');
  // One time for everybody is shown as typed.
  const one = buildDetails(invitee(), { settings: cleanPayment({ logistics: { 'nov-24-25': { venue: 'X', time: '9:00 AM' } } }) });
  assert.match(one.text, /\nX\n9:00 AM\n/);
});

await test('no venue or time: the details email waits instead of going out half empty', async () => {
  assert.deepEqual(detailsMissing(cleanPayment({}), 'nov-24-25'), ['el lugar', 'la hora']);
  const db = fakeDb([invitee()]);
  const sent = [];
  const r = await sendDetails(db.applicants[0], { query: db.query, settings: cleanPayment({}), send: async (m) => sent.push(m) });
  assert.deepEqual(r.sent, []);
  assert.equal(sent.length, 0);
  assert.equal(db.applicants[0].detailsSentAt, undefined);
});

await test('the details go to the player, the parent and whoever paid — each once', async () => {
  const db = fakeDb([invitee({ parentEmail: 'Mama@example.com' })]);
  const sent = [];
  const r = await sendDetails(db.applicants[0], {
    query: db.query, settings: detailSettings(), send: async (m) => sent.push(m.to),
    extraTo: ['papa@example.com', 'mama@example.com'],
  });
  assert.deepEqual(sent, ['diego@example.com', 'Mama@example.com', 'papa@example.com']);
  assert.deepEqual(r.sent, sent);
  assert.equal(db.applicants[0].detailsSentAt, 'now');
});

// A request shaped the way Vercel hands it over: the bytes come only through
// 'data'/'end', and req.body is already parsed JSON (useless for the signature).
// Passing a ready Buffer as req.body is how a broken webhook passed these tests.
function hookReq(method, raw, headers) {
  const req = new EventEmitter();
  Object.assign(req, { method, headers, body: raw ? JSON.parse(raw) : undefined });
  setImmediate(() => { if (raw) req.emit('data', Buffer.from(raw)); req.emit('end'); });
  return req;
}

await test('the webhook refuses anything not signed by Stripe, before touching the database', async () => {
  const body = JSON.stringify({ type: 'checkout.session.completed', data: { object: session() } });
  const call = async (headers, secret) => {
    if (secret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET; else process.env.STRIPE_WEBHOOK_SECRET = secret;
    const res = mockRes();
    await stripeHook(hookReq('POST', body, headers), res);
    return res;
  };
  assert.equal((await call({}, undefined)).statusCode, 503);
  assert.equal((await call({}, 'whsec_x')).statusCode, 400);
  assert.equal((await call({ 'stripe-signature': stripe.signForTest(body, 'whsec_wrong') }, 'whsec_x')).statusCode, 400);
  const res = mockRes();
  await stripeHook(hookReq('GET', '', {}), res);
  assert.equal(res.statusCode, 405);

  // A correctly signed message about something else is acknowledged and ignored.
  const other = JSON.stringify({ type: 'customer.created', data: { object: {} } });
  const ok = mockRes();
  process.env.STRIPE_WEBHOOK_SECRET = 'whsec_x';
  await stripeHook(hookReq('POST', other, { 'stripe-signature': stripe.signForTest(other, 'whsec_x') }), ok);
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.body.ignored, 'customer.created');

  // A signed test event is acknowledged without touching the database.
  const testEv = JSON.stringify({ type: 'checkout.session.completed', livemode: false, data: { object: session() } });
  const t = mockRes();
  await stripeHook(hookReq('POST', testEv, { 'stripe-signature': stripe.signForTest(testEv, 'whsec_x') }), t);
  assert.equal(t.statusCode, 200);
  assert.equal(t.body.test, true);
  delete process.env.STRIPE_WEBHOOK_SECRET;
});

await test('the payments list and the details email stay behind the password', async () => {
  const { default: settingsApi } = await import('../api/settings.js');
  const r1 = mockRes();
  await settingsApi({ method: 'GET', query: { payments: '1' }, headers: {} }, r1);
  assert.equal(r1.statusCode, 401);
  const r2 = mockRes();
  await invite({ method: 'POST', query: { id: '7', kind: 'details' }, headers: {} }, r2);
  assert.equal(r2.statusCode, 401);
});



/* ---------- did the email arrive? (Resend → /api/resend) ---------- */

const mailStatus = await import('../lib/mail-status.js');
const { default: resendHook } = await import('../api/resend.js');
const RESEND_SECRET = 'whsec_' + Buffer.from('a-test-key-that-is-long-enough!!').toString('base64');

await test('a Resend message is accepted only with a valid, fresh signature over the exact bytes', () => {
  const body = JSON.stringify({ type: 'email.delivered', data: { email_id: 're_1' } });
  const h = mailStatus.signResendForTest(body, RESEND_SECRET);
  assert.equal(mailStatus.verifyResend(Buffer.from(body), h, RESEND_SECRET).type, 'email.delivered');
  // Wrong secret, changed body, no signature, stale timestamp: all refused.
  const other = 'whsec_' + Buffer.from('some-other-key-entirely-here!!!!').toString('base64');
  assert.equal(mailStatus.verifyResend(body, h, other), null);
  assert.equal(mailStatus.verifyResend(body.replace('delivered', 'bounced'), h, RESEND_SECRET), null);
  assert.equal(mailStatus.verifyResend(body, { ...h, 'svix-signature': '' }, RESEND_SECRET), null);
  const old = mailStatus.signResendForTest(body, RESEND_SECRET, 'msg_1', Math.floor(Date.now() / 1000) - 600);
  assert.equal(mailStatus.verifyResend(body, old, RESEND_SECRET), null);
  // Several signatures (Resend sends more while a secret is being rotated): one good one is enough.
  const multi = { ...h, 'svix-signature': 'v1,AAAA ' + h['svix-signature'] };
  assert.ok(mailStatus.verifyResend(body, multi, RESEND_SECRET));
});

/* A stand-in for the emails table: rows, and the rank rule applied like the SQL does. */
function fakeMailDb(rows) {
  const db = { rows, inserts: [] };
  db.query = async (text, params) => {
    if (/^\s*INSERT INTO emails/.test(text)) { db.inserts.push(params); return { rows: [] }; }
    if (/^\s*UPDATE emails/.test(text)) {
      const r = rows.find((x) => x.resend_id === params[0]);
      if (!r || mailStatus.RANK[r.status] > params[3]) return { rows: [] };
      Object.assign(r, { status: params[1], status_detail: params[2] });
      return { rows: [{ applicant_id: r.applicant_id }] };
    }
    throw new Error('unexpected query: ' + text);
  };
  return db;
}

await test('delivered, bounced and delayed land on the right email; a late weaker event never undoes a stronger one', async () => {
  const db = fakeMailDb([{ resend_id: 're_1', applicant_id: 7, status: 'sent' }]);
  const ev = (type, extra = {}) => ({ type, data: { email_id: 're_1', ...extra } });

  assert.deepEqual(await mailStatus.applyEvent(db.query, ev('email.delivered')), { updated: 'delivered', applicantId: 7 });
  assert.deepEqual(await mailStatus.applyEvent(db.query, ev('email.delivery_delayed')), { unchanged: 'delayed' });
  assert.equal(db.rows[0].status, 'delivered');

  await mailStatus.applyEvent(db.query, ev('email.bounced', { bounce: { message: 'Mailbox does not exist' } }));
  assert.equal(db.rows[0].status, 'bounced');
  assert.equal(db.rows[0].status_detail, 'Mailbox does not exist');

  // Suppressed (Resend refused: this address bounced before) and failed also mean it never arrived.
  const db2 = fakeMailDb([{ resend_id: 're_1', applicant_id: 7, status: 'sent' }, { resend_id: 're_2', applicant_id: 7, status: 'sent' }]);
  await mailStatus.applyEvent(db2.query, ev('email.suppressed', { suppressed: { message: 'on suppression list' } }));
  await mailStatus.applyEvent(db2.query, { type: 'email.failed', data: { email_id: 're_2', failed: { reason: 'quota' } } });
  assert.deepEqual(db2.rows.map((r) => [r.status, r.status_detail]), [['bounced', 'on suppression list'], ['bounced', 'quota']]);

  // Not ours to track, or about an email we never logged: acknowledged, nothing changes.
  assert.deepEqual(await mailStatus.applyEvent(db.query, ev('email.opened')), { ignored: 'email.opened' });
  assert.deepEqual(await mailStatus.applyEvent(db.query, { type: 'email.delivered', data: { email_id: 're_x' } }),
    { unchanged: 'delivered' });
});

await test('every email sent is written down with its Resend id — and a failed write never stops the email', async () => {
  const db = fakeMailDb([]);
  await mailStatus.logSent(db.query, { result: { id: 're_9' }, applicantId: 7, kind: 'details', to: 'a@example.com' });
  assert.deepEqual(db.inserts, [['re_9', 7, 'details', 'a@example.com']]);
  // No id back from the mailer (or a test double): nothing to track, no query.
  await mailStatus.logSent(db.query, { result: undefined, applicantId: 7, kind: 'details', to: 'a@example.com' });
  assert.equal(db.inserts.length, 1);
  // A broken database is logged, not thrown.
  const quiet = console.error; console.error = () => {};
  try {
    await mailStatus.logSent(async () => { throw new Error('db down'); }, { result: { id: 're_1' }, applicantId: 7, kind: 'invite', to: 'x@y.z' });
  } finally { console.error = quiet; }
});

await test('the details email logs one row per address it went to', async () => {
  const db = fakeDb([invitee({ parentEmail: 'mama@example.com' })]);
  let n = 0;
  await sendDetails(db.applicants[0], {
    query: db.query, settings: detailSettings(), send: async () => ({ id: 're_' + (++n) }),
  });
  assert.deepEqual(db.emails.map((e) => [e.id, e.kind, e.to]),
    [['re_1', 'details', 'diego@example.com'], ['re_2', 'details', 'mama@example.com']]);
});

await test('the Resend webhook refuses anything not signed, and is off until its secret is set', async () => {
  const body = JSON.stringify({ type: 'email.opened', data: { email_id: 're_1' } });
  const call = async (headers, secret) => {
    if (secret === undefined) delete process.env.RESEND_WEBHOOK_SECRET; else process.env.RESEND_WEBHOOK_SECRET = secret;
    const res = mockRes();
    await resendHook(hookReq('POST', body, headers), res);
    return res;
  };
  assert.equal((await call({}, undefined)).statusCode, 503);
  const quiet = console.warn; console.warn = () => {};
  try {
    assert.equal((await call({}, RESEND_SECRET)).statusCode, 400);
    const other = 'whsec_' + Buffer.from('some-other-key-entirely-here!!!!').toString('base64');
    assert.equal((await call(mailStatus.signResendForTest(body, other), RESEND_SECRET)).statusCode, 400);
  } finally { console.warn = quiet; }
  const get = mockRes();
  await resendHook(hookReq('GET', '', {}), get);
  assert.equal(get.statusCode, 405);
  delete process.env.RESEND_WEBHOOK_SECRET;
});

/* ---------- the invitation by WhatsApp (coach, 2026-11-12) ---------- */
const { buildWhatsApp, waDigits } = await import('../lib/invite.js');
const { waBlockers } = await import('../api/invite.js');

await test('the WhatsApp message carries the price and this player\'s own payment link', () => {
  const settings = cleanPayment({ logistics: { 'nov-24-25': { price: '$95', payLink: 'https://buy.stripe.com/b' } } });
  const now = new Date('2026-11-12T00:00:00Z');
  const es = buildWhatsApp(invitee({ dob: '2008-05-02' }), { settings, now });
  assert.match(es.text, /^¡Hola Diego!/);
  assert.match(es.text, /24 y 25 de noviembre/);
  assert.match(es.text, /\(\$95\)/);
  assert.match(es.text, /https:\/\/buy\.stripe\.com\/b\?client_reference_id=bp-7/);
  // Not emailed yet: no "check your spam" line.
  assert.doesNotMatch(es.text, /spam/);
  const en = buildWhatsApp(invitee({ dob: '2008-05-02', formLang: 'en', invitedAt: '2026-11-01T00:00:00Z' }), { settings, now });
  assert.match(en.text, /^Hi Diego!/);
  assert.match(en.text, /check your spam folder/);
  assert.doesNotMatch(en.text, /parent/);
  // Under 13 without permission, already emailed: points to the email for the permission link.
  const kid = buildWhatsApp(invitee({ invitedAt: '2026-11-01T00:00:00Z' }), { settings, now });
  assert.match(kid.text, /menor de 13/);
});

await test('WhatsApp numbers: 10 digits without + are US, everything else keeps its country code', () => {
  assert.equal(waDigits('(702) 555-1234'), '17025551234');
  assert.equal(waDigits('+52 33 1234 5678'), '523312345678');
  assert.equal(waDigits('+1 702 555 1234'), '17025551234');
  assert.equal(waDigits('523312345678'), '523312345678');
  assert.equal(waDigits(''), '');
});

await test('no WhatsApp payment message for a player who paid, is not invited, or has no link for the date', () => {
  const settings = cleanPayment({ logistics: { 'nov-24-25': { price: '$95', payLink: 'https://buy.stripe.com/b' } } });
  const ok = invitee({ phone: '+52 33 1234 5678' });
  assert.deepEqual(waBlockers(ok, settings), []);
  assert.equal(waBlockers({ ...ok, paidAt: '2026-11-02T00:00:00Z' }, settings).length, 1);
  assert.match(waBlockers({ ...ok, status: 'pending' }, settings).join(), /Invitado/);
  assert.match(waBlockers({ ...ok, event: 'nov-10-11' }, settings).join(), /link de pago/);
  assert.match(waBlockers({ ...ok, phone: '' }, settings).join(), /teléfono/);
});

await test('the WhatsApp preview is behind the password too', async () => {
  for (const method of ['GET', 'POST']) {
    const res = mockRes();
    await invite({ method, headers: {}, query: { id: '1', kind: 'wa' } }, res);
    assert.equal(res.statusCode, 401);
  }
});

/* ---------- past events close by themselves (coach, 2026-11-12) ---------- */
const cfg = await import('../js/registro-config.js');

await test('an event is over the day after it ends, in Las Vegas time', () => {
  const ev = cfg.EVENTS.find((e) => e.id === 'nov-10-11');
  // 11 Nov, 11 PM in Las Vegas is already 12 Nov in UTC: still not over.
  assert.equal(cfg.isPast(ev, new RealDate('2026-11-12T06:30:00Z')), false);
  assert.equal(cfg.isPast(ev, new RealDate('2026-11-12T08:30:00Z')), true);
  assert.equal(cfg.isOpen(ev, new RealDate('2026-11-12T08:30:00Z')), false);
  assert.equal(cfg.isOpen(ev, new RealDate('2026-11-05T08:30:00Z')), true);
  // Every scouting event needs its last day. The camp may wait for its dates
  // (coach, 2026-11-26): until then it stays open and never closes by itself.
  for (const e of cfg.EVENTS) {
    if (e.kind === 'camp' && !e.end) continue;
    assert.match(e.end, /^\d{4}-\d{2}-\d{2}$/, e.id + ' needs an end date');
  }
});

await test('a past event needs no price to be typed before inviting to the next ones', () => {
  const settings = cleanPayment({ logistics: { ...Y27,
    'nov-17-18': { price: '$365', payLink: 'https://buy.stripe.com/a' },
    'nov-24-25': { price: '$95', payLink: 'https://buy.stripe.com/b' } } });
  // On the test day (5 Nov) the 10-11 event is still ahead, so it is missing.
  assert.ok(missingDetails(settings).some((m) => /10 y 11/.test(m)));
  const RealNow = globalThis.Date;
  globalThis.Date = class extends RealDate {
    constructor(...a) { super(...(a.length ? a : ['2026-11-13T18:00:00Z'])); }
    static now() { return RealDate.parse('2026-11-13T18:00:00Z'); }
  };
  try { assert.deepEqual(missingDetails(settings), []); }
  finally { globalThis.Date = RealNow; }
});

await test('an invitation only needs the price and link of the player\'s own event', () => {
  const settings = cleanPayment({ logistics: { 'nov-24-25': { price: '$95', payLink: 'https://buy.stripe.com/b' } } });
  assert.deepEqual(missingDetails(settings, 'nov-24-25'), []);
  assert.ok(missingDetails(settings, 'nov-17-18').length === 2);
  // The whole-list check (the "Datos del pago" screen) still names every gap.
  assert.ok(missingDetails(settings).some((m) => /17 y 18/.test(m)));
});

/* ---------- 2027 events and the player profile (2026-11-19) ---------- */
console.log('2027 events and player profile');
const { parentContact } = await import('../lib/invite.js');
const minor = (o = {}) => ({ ...adult(), dob: '2009-06-01', events: ['2027-01-colegio'],
  parentName: 'Laura Torres', parentPhone: '702 555 0199', ...o });

await test('the 2027 birth years come from the ages on the coach\'s chart', () => {
  const by = Object.fromEntries(EVENTS.map((e) => [e.id, e]));
  assert.deepEqual(by['2027-01-colegio'].years, [2007, 2011]);     // 16–20
  assert.deepEqual(by['2027-02-mls'].years, [2013, 2016]);         // "MLS 2013 a 2016"
  assert.deepEqual(by['2027-02-mls'].groups, [[2013, 2014], [2015, 2016]]);
  assert.deepEqual(by['2027-02-femenil'].years, [2005, 2009]);     // "mujeres del 2009 al 2005"
  assert.equal(by['2026-12-femenil'].open, false, 'December women\'s event removed');
  assert.deepEqual(by['2027-03-ligamx'].years, [2008, 2011]);      // 16–19
  assert.deepEqual(by['2027-03-expansion'].years, [2006, 2009]);   // 18–21
  assert.deepEqual(by['2027-04-europa'].years, [2008, 2011]);      // 16–19
  assert.equal(new Set(EVENTS.map((e) => e.id)).size, EVENTS.length, 'ids are unique');
  // The coach's flyer (2026-12-01): six events, January to April, in order.
  assert.deepEqual(EVENTS.filter((e) => e.open && e.start >= '2027').map((e) => e.id),
    ['2027-01-colegio', '2027-02-mls', '2027-02-femenil', '2027-03-ligamx', '2027-03-expansion', '2027-04-europa']);
  assert.equal(by['2027-02-usl'].open, false, 'USL is off the calendar');
  assert.equal(by['2027-02-usl'].dropped, true);
});

await test('BE PRO Camp: Dec 21–23, two groups of 40 by birth year (coach, 2026-11-28)', () => {
  const camps = EVENTS.filter((e) => e.kind === 'camp');
  assert.deepEqual(camps.map((e) => [e.id, e.years, e.cap]), [['camp-1', [2008, 2011], 40], ['camp-2', [2012, 2014], 40]]);
  for (const c of camps) { assert.equal(c.start, '2026-12-21'); assert.equal(c.end, '2026-12-23'); }
});

await test('one form can sign a player up for several dates', () => {
  const r = validateApplication(minor({ events: ['2027-01-colegio', '2027-03-ligamx', '2027-03-ligamx', '2027-04-europa'] }));
  assert.equal(r.code, undefined);
  assert.deepEqual(r.application.events, ['2027-01-colegio', '2027-03-ligamx', '2027-04-europa']);
});

await test('every date picked must fit the birth year, and the refusal names which one', () => {
  // Born 2011: Colegio (2007–2011) yes, USL (2006–2010) no.
  const r = validateApplication(minor({ dob: '2011-02-02', events: ['2027-01-colegio', '2027-03-expansion'] }));
  assert.equal(r.code, 'event_age');
  assert.equal(r.event, '2027-03-expansion');
});

await test('no date picked, or a date not open yet, is refused', () => {
  assert.equal(validateApplication(minor({ events: [] })).code, 'event');
  assert.equal(validateApplication(minor({ events: ['2027-02-usl'] })).code, 'event_closed');
  assert.equal(validateApplication(minor({ events: ['nope'] })).code, 'event');
});

await test('under 18 needs the parent\'s name and phone; 18 and over does not keep them', () => {
  assert.equal(validateApplication(minor({ parentName: '' })).code, 'parent_name');
  assert.equal(validateApplication(minor({ parentPhone: '12' })).code, 'parent_phone');
  const ok = validateApplication(minor()).application;
  assert.equal(ok.parentPhone, '7025550199');
  const grown = validateApplication({ ...adult(), parentName: 'X', parentPhone: '702 555 0199' }).application;
  assert.equal(grown.parentName, '');
  assert.equal(grown.parentPhone, '');
});

await test('follow-up questions are required only after the answer that opens them', () => {
  assert.equal(validateApplication({ ...adult(), level: 'otro' }).code, 'level_other');
  assert.equal(validateApplication({ ...adult(), proAcademy: true }).code, 'pro_academy_name');
  assert.equal(validateApplication({ ...adult(), passport: true }).code, 'passport_country');
  const ok = validateApplication({ ...adult(), level: 'otro', levelOther: 'Liga local', proAcademy: true,
    proAcademyName: 'Chivas', passport: true, passportCountry: 'México' }).application.profile;
  assert.equal(ok.levelOther, 'Liga local');
  assert.equal(ok.proAcademyName, 'Chivas');
  assert.equal(ok.passportCountry, 'México');
  // An answer to a question that was closed again is not kept.
  const no = validateApplication({ ...adult(), proAcademy: false, proAcademyName: 'Chivas' }).application.profile;
  assert.equal(no.proAcademyName, '');
});

await test('school questions are optional except the scholarship one', () => {
  const r = validateApplication({ ...adult(), school: '', grade: '', gpa: '' });
  assert.equal(r.code, undefined);
  assert.equal(validateApplication({ ...adult(), gpa: '3,5' }).application.profile.gpa, '3.5');
});

await test('the parent gets their own version of the message, with the same payment link', () => {
  const settings = { logistics: { '2027-01-colegio': { price: '$150', payLink: 'https://buy.stripe.com/c' } } };
  const a = { id: 53, event: '2027-01-colegio', name: 'Gael Torres', dob: '2009-05-04', formLang: 'es',
    phone: '7025550101', parentName: 'Laura Torres', parentPhone: '7025550199', emergencyPhone: '1', status: 'selected' };
  const kid = buildWhatsApp(a, { settings });
  const mom = buildWhatsApp(a, { settings, to: 'parent' });
  assert.match(kid.text, /¡Hola Gael!/);
  assert.match(mom.text, /¡Hola Laura!/);
  assert.match(mom.text, /Gael fue seleccionado/);
  assert.equal(kid.payHref, mom.payHref);
  assert.ok(mom.text.includes(mom.payHref));
  assert.match(buildWhatsApp({ ...a, formLang: 'en' }, { settings, to: 'parent' }).text, /Gael has been selected/);
});

await test('who the parent message goes to: the form\'s parent, else the emergency contact, never for adults', () => {
  const base = { dob: '2009-05-04', emergencyName: 'Rosa', emergencyPhone: '7025550111', emergencyRelationship: 'Mamá' };
  assert.equal(parentContact({ ...base, parentName: 'Laura', parentPhone: '7025550199' }).phone, '7025550199');
  const old = parentContact(base);
  assert.equal(old.phone, '7025550111');
  assert.equal(old.fromForm, false);
  assert.equal(parentContact({ ...base, dob: '2000-01-01' }), null);
});

await test('closed calendar dates never ask the coach for a price', () => {
  const settings = cleanPayment({ logistics: { ...Y27,
    'nov-10-11': { price: '$1', payLink: 'https://buy.stripe.com/a' },
    'nov-17-18': { price: '$1', payLink: 'https://buy.stripe.com/a' },
    'nov-24-25': { price: '$1', payLink: 'https://buy.stripe.com/a' } } });
  assert.deepEqual(missingDetails(settings), []);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
