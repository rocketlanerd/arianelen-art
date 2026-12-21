// Supabase Edge Function "google": verbindet das Dashboard mit Gmail, Google Kalender und Google Health (Fitbit).
//
// Die Google-Zugangsdaten (Refresh-Tokens) liegen nur in der Tabelle public.google_accounts,
// die ausschliesslich mit dem service_role-Schlüssel lesbar ist. Der Browser bekommt nie ein Token,
// sondern nur fertige Listen (Mails, Termine).
//
// Benötigte Secrets (Supabase > Edge Functions > Secrets):
//   GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET  – aus der Google Cloud Console (OAuth-Client "Webanwendung")
//   OAUTH_STATE_SECRET (optional)           – Schlüssel für das Login-"state"; Standard: service_role-Schlüssel
//   APP_URL (optional)                      – Standard: https://arianelen.art/dashboard/
// Weiterleitungs-URI bei Google: https://<projekt>.supabase.co/functions/v1/google/callback
//
// Push: Ein Cron-Job (pg_cron, alle 2 Minuten) ruft diese Funktion mit dem Header x-cron-secret auf
// (Wert aus public.push_config). Dann werden neue Mails gesucht und als Web-Push verschickt.
//
// Muss mit "verify_jwt = false" laufen, weil Google beim Callback kein Supabase-Login mitschickt.
// Alle anderen Aufrufe prüfen das Login selbst.

import { createClient } from 'npm:@supabase/supabase-js@2';
import webpush from 'npm:web-push@3.6.7';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const CLIENT_ID = Deno.env.get('GOOGLE_CLIENT_ID') ?? '';
const CLIENT_SECRET = Deno.env.get('GOOGLE_CLIENT_SECRET') ?? '';
const STATE_SECRET = Deno.env.get('OAUTH_STATE_SECRET') || SERVICE_KEY;
const APP_URL = Deno.env.get('APP_URL') ?? 'https://arianelen.art/dashboard/';
const REDIRECT_URI = `${SUPABASE_URL}/functions/v1/google/callback`;
const ALLOWED_ORIGINS = ['https://arianelen.art', 'https://www.arianelen.art'];

const SCOPES = [
  'openid',
  'email',
  'https://www.googleapis.com/auth/gmail.modify', // lesen, als gelesen markieren, archivieren, Papierkorb
  'https://www.googleapis.com/auth/calendar.calendarlist.readonly',
  'https://www.googleapis.com/auth/calendar.events',
  'https://www.googleapis.com/auth/tasks', // Google Tasks lesen und bearbeiten
].join(' ');

// Google Health (Fitbit / Pixel Watch), nur lesend. Wird pro Konto zusätzlich freigegeben.
const HEALTH_SCOPES = [
  'https://www.googleapis.com/auth/googlehealth.activity_and_fitness.readonly',
  'https://www.googleapis.com/auth/googlehealth.sleep.readonly',
  'https://www.googleapis.com/auth/googlehealth.health_metrics_and_measurements.readonly',
].join(' ');
const HEALTH_API = 'https://health.googleapis.com/v4/users/me/dataTypes';

const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });
const configured = () => Boolean(CLIENT_ID && CLIENT_SECRET && STATE_SECRET);

class HttpError extends Error {
  constructor(public status: number, message: string) { super(message); }
}

// ---------- Hilfsfunktionen ----------

function cors(req: Request) {
  const origin = req.headers.get('origin') ?? '';
  return {
    'Access-Control-Allow-Origin': ALLOWED_ORIGINS.includes(origin) ? origin : ALLOWED_ORIGINS[0],
    'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    Vary: 'Origin',
  };
}

const b64url = (buf: ArrayBuffer | Uint8Array) =>
  btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const fromB64url = (s: string) => atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4));

async function hmac(data: string) {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(STATE_SECRET),
    { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return b64url(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)));
}

async function makeState(userId: string) {
  const payload = b64url(new TextEncoder().encode(JSON.stringify({ u: userId, exp: Date.now() + 10 * 60_000 })));
  return `${payload}.${await hmac(payload)}`;
}

async function readState(state: string): Promise<string | null> {
  const [payload, sig] = state.split('.');
  if (!payload || !sig || sig !== await hmac(payload)) return null;
  const { u, exp } = JSON.parse(fromB64url(payload));
  return typeof u === 'string' && exp > Date.now() ? u : null;
}

async function currentUser(req: Request): Promise<string> {
  const token = (req.headers.get('authorization') ?? '').replace(/^Bearer\s+/i, '');
  if (!token) throw new HttpError(401, 'Nicht angemeldet.');
  const { data, error } = await db.auth.getUser(token);
  if (error || !data.user) throw new HttpError(401, 'Nicht angemeldet.');
  const { data: ok } = await db.rpc('dashboard_user_check', { uid: data.user.id });
  if (!ok) throw new HttpError(403, 'Dieses Konto ist für das Dashboard nicht freigeschaltet.');
  return data.user.id;
}

type Account = { email: string; refresh_token: string; scope?: string | null };
const canModify = (a: Account) => (a.scope ?? '').includes('gmail.modify');
const hasHealth = (a: Account) => (a.scope ?? '').includes('googlehealth.');
const hasTasks = (a: Account) => (a.scope ?? '').split(' ').includes('https://www.googleapis.com/auth/tasks');

async function accounts(userId: string): Promise<Account[]> {
  const { data, error } = await db.from('google_accounts')
    .select('email, refresh_token, scope').eq('user_id', userId).order('created_at');
  if (error) throw new Error(error.message);
  return data ?? [];
}

const tokenCache = new Map<string, { token: string; exp: number }>();

// scope: optional nur einen Teil der freigegebenen Berechtigungen ins Token nehmen.
// Google Health lehnt Tokens ab, die auch Gmail- oder Kalender-Berechtigungen enthalten.
async function accessToken(acc: Account, scope?: string): Promise<string> {
  const key = acc.refresh_token + '|' + (scope ?? '');
  const hit = tokenCache.get(key);
  if (hit && hit.exp > Date.now() + 60_000) return hit.token;
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
      refresh_token: acc.refresh_token, grant_type: 'refresh_token',
      ...(scope ? { scope } : {}),
    }),
  });
  const j = await res.json();
  if (!res.ok) throw new Error(`Google-Konto ${acc.email} muss neu verbunden werden (${j.error ?? res.status}).`);
  tokenCache.set(key, { token: j.access_token, exp: Date.now() + j.expires_in * 1000 });
  return j.access_token;
}

async function gapi(acc: Account, url: string, init: RequestInit = {}, scope?: string) {
  const res = await fetch(url, {
    ...init,
    headers: { ...(init.headers ?? {}), authorization: `Bearer ${await accessToken(acc, scope)}`, 'content-type': 'application/json' },
  });
  if (res.status === 204) return null;
  const j = await res.json();
  if (!res.ok) throw new Error(`Google (${acc.email}): ${j.error?.message ?? res.status}`);
  return j;
}

// Nur die Health-Berechtigungen, die das Konto wirklich freigegeben hat
const healthScope = (acc: Account) => (acc.scope ?? '').split(' ').filter((x) => x.includes('/auth/googlehealth.')).join(' ');

const decodeEntities = (s: string) => s
  .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

function senderName(from: string) {
  const m = from.match(/^\s*"?([^"<]*?)"?\s*<([^>]+)>/);
  return m ? (m[1].trim() || m[2]) : from.trim();
}

// ---------- Mails ----------

async function accountFor(userId: string, email: string) {
  const acc = (await accounts(userId)).find((a) => a.email === email);
  if (!acc) throw new HttpError(400, 'Unbekanntes Google-Konto.');
  return acc;
}

const headerOf = (m: any, name: string) =>
  (m.payload?.headers ?? []).find((h: any) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';

function decodePart(data?: string) {
  if (!data) return '';
  const bin = fromB64url(data);
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
}

function htmlToText(html: string) {
  return decodeEntities(html
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|tr|li|h[1-6]|blockquote)>/gi, '\n')
    .replace(/<li[^>]*>/gi, '• ')
    .replace(/<a [^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/gi, (_, href, txt) => {
      const t = txt.replace(/<[^>]+>/g, '').trim();
      return t && t !== href ? `${t} (${href})` : href;
    })
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' '))
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

// Bevorzugt den Klartext-Teil einer Mail, sonst HTML als Text. Niemals HTML an den Browser geben.
function bodyText(payload: any): string {
  const parts: any[] = [];
  const walk = (p: any) => { if (!p) return; parts.push(p); (p.parts ?? []).forEach(walk); };
  walk(payload);
  const plain = parts.find((p) => p.mimeType === 'text/plain' && p.body?.data);
  if (plain) return decodePart(plain.body.data).replace(/\r\n/g, '\n').trim();
  const html = parts.find((p) => p.mimeType === 'text/html' && p.body?.data);
  if (html) return htmlToText(decodePart(html.body.data));
  return '';
}

const MAIL_QUERY = 'in:inbox newer_than:30d -category:promotions -category:social -category:updates -category:forums';
const AUTOMATED = /(no-?reply|do-?not-?reply|mailer-daemon|notifications?@|newsletter)/i;

// Alle Unterhaltungen im Posteingang der letzten 30 Tage. reply = wartet auf eine Antwort von mir
// (nicht beantwortet, kein Werbe-/Newsletter-/no-reply-Absender).
const INBOX_QUERY = 'in:inbox newer_than:30d';
const MAIL_LIMIT = 50;
const CATEGORY: Record<string, string> = {
  CATEGORY_PROMOTIONS: 'Werbung', CATEGORY_SOCIAL: 'Soziale Netzwerke',
  CATEGORY_UPDATES: 'Benachrichtigungen', CATEGORY_FORUMS: 'Foren',
};

// Viele Anfragen gleichzeitig mag Gmail nicht: in Paketen abarbeiten
async function inBatches<T, R>(items: T[], size: number, fn: (x: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...await Promise.all(items.slice(i, i + size).map(fn)));
  return out;
}

async function mailsFor(acc: Account) {
  const list = await gapi(acc, `https://gmail.googleapis.com/gmail/v1/users/me/threads?maxResults=${MAIL_LIMIT}&q=${encodeURIComponent(INBOX_QUERY)}`);
  const threads = await inBatches(list.threads ?? [], 10, (t: { id: string }) =>
    gapi(acc, `https://gmail.googleapis.com/gmail/v1/users/me/threads/${t.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`));
  const out = [];
  for (const t of threads) {
    const msgs = t.messages ?? [];
    const last = msgs[msgs.length - 1];
    if (!last) continue;
    const header = (m: any, name: string) =>
      (m.payload?.headers ?? []).find((h: any) => h.name.toLowerCase() === name.toLowerCase())?.value ?? '';
    const from = header(last, 'From');
    const labels = new Set(msgs.flatMap((m: any) => m.labelIds ?? []));
    // Letzte Nachricht ist von mir -> bereits beantwortet
    const answered = (last.labelIds ?? []).includes('SENT') || from.toLowerCase().includes(acc.email.toLowerCase());
    const category = Object.keys(CATEGORY).find((c) => labels.has(c));
    out.push({
      id: t.id,
      account: acc.email,
      from: senderName(from),
      subject: header(msgs[0], 'Subject'),
      snippet: decodeEntities(last.snippet ?? ''),
      date: new Date(Number(last.internalDate)).toISOString(),
      unread: labels.has('UNREAD'),
      answered,
      category: category ? CATEGORY[category] : null,
      reply: !answered && !category && !AUTOMATED.test(from),
      link: `https://mail.google.com/mail/?authuser=${encodeURIComponent(acc.email)}#inbox/${t.id}`,
    });
  }
  return out;
}

// ---------- Kalender ----------

async function eventsFor(acc: Account, timeMin: string, timeMax: string) {
  // Nur eigene Kalender (Besitz- oder Schreibrecht). Abonnierte Kalender wie Kalenderwochen,
  // Feiertage oder Geburtstage sind nur lesbar und werden so ausgeblendet.
  const cals = await gapi(acc, 'https://www.googleapis.com/calendar/v3/users/me/calendarList?minAccessRole=writer');
  const visible = (cals.items ?? []).filter((c: any) => c.selected !== false && !c.hidden);
  const lists = await Promise.all(visible.map(async (c: any) => {
    const qs = new URLSearchParams({ timeMin, timeMax, singleEvents: 'true', orderBy: 'startTime', maxResults: '100' });
    const r = await gapi(acc, `https://www.googleapis.com/calendar/v3/calendars/${encodeURIComponent(c.id)}/events?${qs}`);
    return (r.items ?? [])
      .filter((e: any) => e.status !== 'cancelled'
        && !(e.attendees ?? []).some((a: any) => a.self && a.responseStatus === 'declined'))
      .map((e: any) => mapEvent(e, acc.email, c.primary ? acc.email : (c.summaryOverride ?? c.summary)));
  }));
  return lists.flat();
}

function mapEvent(e: any, account: string, calendar: string) {
  return {
    id: e.id,
    account,
    calendar,
    title: e.summary ?? '(ohne Titel)',
    all_day: Boolean(e.start?.date),
    starts_at: e.start?.dateTime ?? e.start?.date,
    ends_at: e.start?.date ? null : e.end?.dateTime ?? null,
    location: e.location ?? null,
    link: e.htmlLink ?? null,
  };
}

// ---------- Push-Benachrichtigungen ----------

async function pushConfig() {
  const { data, error } = await db.from('push_config').select('*').eq('id', 1).single();
  if (error) throw new Error(error.message);
  if (data.vapid_public && data.vapid_private) return data;
  // Schlüssel einmalig hier erzeugen, damit der private Schlüssel den Server nie verlässt
  const k = webpush.generateVAPIDKeys();
  await db.from('push_config').update({ vapid_public: k.publicKey, vapid_private: k.privateKey }).eq('id', 1).is('vapid_public', null);
  const { data: again } = await db.from('push_config').select('*').eq('id', 1).single();
  return again;
}

async function sendPush(userId: string, payload: Record<string, unknown>) {
  const cfg = await pushConfig();
  const { data: subs } = await db.from('push_subscriptions').select('id, endpoint, p256dh, auth').eq('user_id', userId);
  let sent = 0;
  for (const s of subs ?? []) {
    try {
      await webpush.sendNotification(
        { endpoint: s.endpoint, keys: { p256dh: s.p256dh, auth: s.auth } },
        JSON.stringify(payload),
        { vapidDetails: { subject: 'https://arianelen.art', publicKey: cfg.vapid_public, privateKey: cfg.vapid_private }, TTL: 3600, urgency: 'high' },
      );
      sent++;
    } catch (e: any) {
      // Abo abgelaufen oder auf dem Gerät entfernt
      if (e?.statusCode === 404 || e?.statusCode === 410) await db.from('push_subscriptions').delete().eq('id', s.id);
      else console.error('push failed', e?.statusCode, e?.body ?? e?.message);
    }
  }
  return sent;
}

// Sucht seit dem letzten Lauf neu eingetroffene, ungelesene Mails und meldet sie per Push.
async function checkNewMails() {
  const runStart = Date.now();
  const { data: subs } = await db.from('push_subscriptions').select('user_id');
  const usersWithPush = new Set((subs ?? []).map((s) => s.user_id));
  const { data: accs } = await db.from('google_accounts').select('user_id, email, refresh_token, scope, notified_until');
  let notified = 0;
  for (const acc of accs ?? []) {
    const since = acc.notified_until ? new Date(acc.notified_until).getTime() : null;
    if (!usersWithPush.has(acc.user_id) || since === null) {
      await db.from('google_accounts').update({ notified_until: new Date(runStart).toISOString() })
        .eq('user_id', acc.user_id).eq('email', acc.email);
      continue;
    }
    try {
      const q = `${MAIL_QUERY} is:unread after:${Math.floor(since / 1000) - 60}`;
      const list = await gapi(acc, `https://gmail.googleapis.com/gmail/v1/users/me/messages?maxResults=10&q=${encodeURIComponent(q)}`);
      const msgs = await Promise.all((list.messages ?? []).map((m: { id: string }) =>
        gapi(acc, `https://gmail.googleapis.com/gmail/v1/users/me/messages/${m.id}?format=metadata&metadataHeaders=From&metadataHeaders=Subject`)));
      const fresh = msgs.filter((m: any) => Number(m.internalDate) > since
        && !(m.labelIds ?? []).includes('SENT') && !AUTOMATED.test(headerOf(m, 'From')));
      let until = Math.max(since, runStart - 120_000);
      for (const m of msgs) until = Math.max(until, Number(m.internalDate));
      if (fresh.length) {
        const first = fresh[0];
        const payload = fresh.length === 1
          ? { title: senderName(headerOf(first, 'From')), body: `${headerOf(first, 'Subject') || '(ohne Betreff)'}\n${decodeEntities(first.snippet ?? '')}`,
              tag: 'mail-' + first.threadId, url: '/dashboard/#mails', account: acc.email }
          : { title: `${fresh.length} neue Mails`, body: `${acc.email}: ${fresh.map((m: any) => senderName(headerOf(m, 'From'))).join(', ')}`,
              tag: 'mails-' + acc.email, url: '/dashboard/#mails', account: acc.email };
        notified += await sendPush(acc.user_id, payload);
      }
      await db.from('google_accounts').update({ notified_until: new Date(until).toISOString() })
        .eq('user_id', acc.user_id).eq('email', acc.email);
    } catch (e) {
      console.error('check failed', acc.email, e instanceof Error ? e.message : e);
    }
  }
  return { accounts: accs?.length ?? 0, notified };
}

async function isCron(req: Request) {
  const given = req.headers.get('x-cron-secret');
  if (!given) return false;
  const { data } = await db.from('push_config').select('cron_secret').eq('id', 1).single();
  const a = new TextEncoder().encode(given), b = new TextEncoder().encode(data?.cron_secret ?? '');
  if (!b.length || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

// ---------- Google Health ----------

const civil = (iso: string) => {
  const [year, month, day] = iso.split('-').map(Number);
  return { date: { year, month, day } };
};
const fromCivil = (c: any) => c?.date
  ? `${c.date.year}-${String(c.date.month).padStart(2, '0')}-${String(c.date.day).padStart(2, '0')}` : null;
const addDays = (iso: string, n: number) => new Date(Date.parse(iso + 'T00:00:00Z') + n * 86400000).toISOString().slice(0, 10);

// Manche Typen erlauben pro Abfrage höchstens 14 Tage, dann wird der Zeitraum aufgeteilt.
const ROLLUP_14 = new Set(['total-calories', 'heart-rate', 'active-minutes', 'calories-in-heart-rate-zone']);

async function dailyRollUp(acc: Account, type: string, from: string, to: string) {
  const step = ROLLUP_14.has(type) ? 14 : 90;
  const chunks: [string, string][] = [];
  for (let a = from; a < to; a = addDays(a, step)) {
    const b = addDays(a, step);
    chunks.push([a, b < to ? b : to]);
  }
  const parts = await Promise.all(chunks.map(async ([a, b]) => {
    const j = await gapi(acc, `${HEALTH_API}/${type}/dataPoints:dailyRollUp`, {
      method: 'POST',
      body: JSON.stringify({ range: { start: civil(a), end: civil(b) }, windowSizeDays: 1 }),
    }, healthScope(acc));
    return j?.rollupDataPoints ?? [];
  }));
  return parts.flat();
}

async function listPoints(acc: Account, type: string, filter: string, pageSize = 25, maxPages = 1) {
  const out: any[] = [];
  let pageToken = '';
  for (let i = 0; i < maxPages; i++) {
    const qs = new URLSearchParams({ filter, pageSize: String(pageSize) });
    if (pageToken) qs.set('pageToken', pageToken);
    const j = await gapi(acc, `${HEALTH_API}/${type}/dataPoints?${qs}`, {}, healthScope(acc));
    out.push(...(j?.dataPoints ?? []));
    pageToken = j?.nextPageToken ?? '';
    if (!pageToken) break;
  }
  return out;
}

const num = (v: unknown) => (v == null || v === '' ? null : Number(v));
const byDate = (a: any, b: any) => String(a.date).localeCompare(String(b.date));
const durMin = (d?: string) => (d ? Math.round(parseFloat(d) / 60) : null); // "1234s" -> Minuten

// Zeitraum (7 bis 31 Tage bis heute): Aktivität pro Tag, Schlaf, Herzwerte, Trainings; Gewicht der letzten 90 Tage.
async function healthFor(acc: Account, today: string, span: number) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(today)) today = new Date().toISOString().slice(0, 10);
  span = Math.min(31, Math.max(7, Math.round(span) || 7));
  const from = addDays(today, 1 - span);
  const to = addDays(today, 1);
  const dateFilter = (t: string) => `${t}.date >= "${from}" AND ${t}.date < "${to}"`;
  const tasks = {
    steps: dailyRollUp(acc, 'steps', from, to),
    azm: dailyRollUp(acc, 'active-zone-minutes', from, to),
    distance: dailyRollUp(acc, 'distance', from, to),
    calories: dailyRollUp(acc, 'total-calories', from, to),
    floors: dailyRollUp(acc, 'floors', from, to),
    sleep: listPoints(acc, 'sleep', `sleep.interval.civil_end_time >= "${from}" AND sleep.interval.civil_end_time < "${to}"`, 25, 2),
    rhr: listPoints(acc, 'daily-resting-heart-rate', dateFilter('daily_resting_heart_rate'), 100),
    hrv: listPoints(acc, 'daily-heart-rate-variability', dateFilter('daily_heart_rate_variability'), 100),
    spo2: listPoints(acc, 'daily-oxygen-saturation', dateFilter('daily_oxygen_saturation'), 100),
    resp: listPoints(acc, 'daily-respiratory-rate', dateFilter('daily_respiratory_rate'), 100),
    weight: listPoints(acc, 'weight', `weight.sample_time.civil_time >= "${addDays(today, -90)}" AND weight.sample_time.civil_time < "${to}"`, 200),
    exercise: listPoints(acc, 'exercise', `exercise.interval.civil_start_time >= "${from}" AND exercise.interval.civil_start_time < "${to}"`, 25),
  };
  const keys = Object.keys(tasks) as (keyof typeof tasks)[];
  const settled = await Promise.allSettled(Object.values(tasks));
  const r: Record<string, any[]> = {};
  const errors: string[] = [];
  settled.forEach((x, i) => {
    r[keys[i]] = x.status === 'fulfilled' ? x.value : [];
    if (x.status === 'rejected') errors.push(String(x.reason?.message ?? x.reason));
  });

  type Day = { date: string; steps: number | null; azm: number | null; distance_m: number | null; kcal: number | null; floors: number | null };
  const days = new Map<string, Day>();
  for (let i = 0; i < span; i++) {
    const d = addDays(from, i);
    days.set(d, { date: d, steps: null, azm: null, distance_m: null, kcal: null, floors: null });
  }
  const dayOf = (p: any) => days.get(fromCivil(p.civilStartTime) ?? '');
  for (const p of r.steps) { const d = dayOf(p); if (d) d.steps = Number(p.steps?.countSum ?? 0); }
  for (const p of r.azm) {
    const d = dayOf(p);
    const z = p.activeZoneMinutes ?? {};
    if (d) d.azm = Number(z.sumInFatBurnHeartZone ?? 0) + Number(z.sumInCardioHeartZone ?? 0) + Number(z.sumInPeakHeartZone ?? 0);
  }
  for (const p of r.distance) { const d = dayOf(p); if (d) d.distance_m = Math.round(Number(p.distance?.millimetersSum ?? 0) / 1000); }
  for (const p of r.calories) { const d = dayOf(p); if (d) d.kcal = Math.round(Number(p.totalCalories?.kcalSum ?? 0)); }
  for (const p of r.floors) { const d = dayOf(p); if (d) d.floors = Number(p.floors?.countSum ?? 0); }

  const sleep = r.sleep.map((p: any) => p.sleep).filter(Boolean).map((s: any) => {
    const stage = (t: string) => Number((s.summary?.stagesSummary ?? []).find((x: any) => x.type === t)?.minutes ?? 0) || null;
    return {
      date: fromCivil(s.interval?.civilEndTime),
      start: s.interval?.startTime ?? null,
      end: s.interval?.endTime ?? null,
      asleep_min: Number(s.summary?.minutesAsleep ?? 0),
      awake_min: Number(s.summary?.minutesAwake ?? 0),
      deep_min: stage('DEEP'), rem_min: stage('REM'), light_min: stage('LIGHT'),
    };
  }).sort((a: any, b: any) => String(b.end).localeCompare(String(a.end)));

  const daily = (list: any[], key: string, map: (x: any) => number | null) => list.map((p: any) => p[key]).filter(Boolean)
    .map((x: any) => ({ date: x.date ? fromCivil({ date: x.date }) : null, value: map(x) }))
    .filter((x: any) => x.value != null && !Number.isNaN(x.value)).sort(byDate);
  const resting_hr = daily(r.rhr, 'dailyRestingHeartRate', (x) => num(x.beatsPerMinute)).map((x: any) => ({ date: x.date, bpm: x.value }));
  const hrv = daily(r.hrv, 'dailyHeartRateVariability', (x) => num(x.averageHeartRateVariabilityMilliseconds));
  const spo2 = daily(r.spo2, 'dailyOxygenSaturation', (x) => num(x.averagePercentage));
  const resp = daily(r.resp, 'dailyRespiratoryRate', (x) => num(x.breathsPerMinute));

  const weights = r.weight.map((p: any) => p.weight).filter(Boolean)
    .map((w: any) => ({ date: fromCivil(w.sampleTime?.civilTime), time: w.sampleTime?.physicalTime ?? '', kg: Math.round(w.weightGrams / 100) / 10 }))
    .sort((a: any, b: any) => String(a.time).localeCompare(String(b.time)));
  const lastW = weights.at(-1);
  const weight = lastW ? { kg: lastW.kg, date: lastW.date } : null;

  const workouts = r.exercise.map((p: any) => p.exercise).filter(Boolean).map((e: any) => ({
    name: e.displayName || e.exerciseType || 'Training',
    start: e.interval?.startTime ?? null,
    minutes: durMin(e.activeDuration) ?? (e.interval?.startTime && e.interval?.endTime
      ? Math.round((Date.parse(e.interval.endTime) - Date.parse(e.interval.startTime)) / 60000) : null),
    kcal: num(e.metricsSummary?.caloriesKcal),
    distance_m: e.metricsSummary?.distanceMillimeters ? Math.round(e.metricsSummary.distanceMillimeters / 1000) : null,
    avg_hr: num(e.metricsSummary?.averageHeartRateBeatsPerMinute),
    steps: num(e.metricsSummary?.steps),
  })).sort((a: any, b: any) => String(b.start).localeCompare(String(a.start)));

  return {
    span, days: [...days.values()], sleep, resting_hr, hrv, spo2, resp,
    weights: weights.map(({ date, kg }: any) => ({ date, kg })), weight, workouts, errors: [...new Set(errors)],
  };
}

// ---------- Google Tasks ----------

const TASKS_API = 'https://tasks.googleapis.com/tasks/v1';
const DONE_DAYS = 30; // erledigte Aufgaben so lange mitschicken

async function tasksAccount(userId: string, email: string) {
  const acc = await accountFor(userId, email);
  if (!hasTasks(acc)) throw new HttpError(403, `Bitte ${acc.email} neu verbinden, damit das Dashboard Google Tasks nutzen darf.`);
  return acc;
}

function mapTask(t: any, account: string, list: string) {
  return {
    id: t.id, account, list, title: t.title ?? '', notes: t.notes ?? '',
    due: t.due ? String(t.due).slice(0, 10) : null,
    done: t.status === 'completed', completed: t.completed ?? null,
    parent: t.parent ?? null, position: t.position ?? '', link: t.webViewLink ?? null,
  };
}

async function tasksFor(acc: Account) {
  const lists = (await gapi(acc, `${TASKS_API}/users/@me/lists?maxResults=100`)).items ?? [];
  const cutoff = new Date(Date.now() - DONE_DAYS * 86400000).toISOString();
  const perList = await Promise.all(lists.map(async (l: any) => {
    const out: any[] = [];
    let page = '';
    for (let i = 0; i < 5; i++) {
      const qs = new URLSearchParams({ maxResults: '100', showCompleted: 'true', showHidden: 'true' });
      if (page) qs.set('pageToken', page);
      const j = await gapi(acc, `${TASKS_API}/lists/${encodeURIComponent(l.id)}/tasks?${qs}`);
      out.push(...(j.items ?? []));
      page = j.nextPageToken ?? '';
      if (!page) break;
    }
    return out.filter((t) => !t.deleted && (t.title ?? '').trim() && (t.status !== 'completed' || (t.completed ?? '') >= cutoff))
      .map((t) => mapTask(t, acc.email, l.id));
  }));
  return {
    lists: lists.map((l: any) => ({ account: acc.email, id: l.id, title: l.title ?? 'Aufgaben' })),
    tasks: perList.flat(),
  };
}

const dueValue = (d: unknown) => (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(d) ? `${d}T00:00:00.000Z` : null);

// Liste per ID nehmen, sonst per Name suchen und bei Bedarf neu anlegen
async function resolveList(acc: Account, id?: string, title?: string) {
  if (id) return id;
  const name = String(title ?? '').trim().slice(0, 100);
  if (!name) return '@default';
  const lists = (await gapi(acc, `${TASKS_API}/users/@me/lists?maxResults=100`)).items ?? [];
  const hit = lists.find((l: any) => (l.title ?? '').toLowerCase() === name.toLowerCase());
  if (hit) return hit.id;
  return (await gapi(acc, `${TASKS_API}/users/@me/lists`, { method: 'POST', body: JSON.stringify({ title: name }) })).id;
}

// ---------- Aktionen ----------

async function handle(userId: string, body: any) {
  switch (body.action) {
    case 'status': {
      if (!configured()) return { configured: false, accounts: [] };
      return { configured: true, accounts: (await accounts(userId)).map((a) => ({ email: a.email, can_modify: canModify(a), health: hasHealth(a), tasks: hasTasks(a) })) };
    }
    case 'auth-url': {
      if (!configured()) throw new HttpError(503, 'Google ist noch nicht eingerichtet.');
      const qs = new URLSearchParams({
        client_id: CLIENT_ID, redirect_uri: REDIRECT_URI, response_type: 'code',
        scope: body.health ? `${SCOPES} ${HEALTH_SCOPES}` : SCOPES,
        access_type: 'offline', prompt: 'consent select_account', include_granted_scopes: 'true',
        state: await makeState(userId),
      });
      if (typeof body.hint === 'string' && body.hint.includes('@')) qs.set('login_hint', body.hint);
      return { url: `https://accounts.google.com/o/oauth2/v2/auth?${qs}` };
    }
    case 'mails': {
      const all = await Promise.allSettled((await accounts(userId)).map(mailsFor));
      const mails = all.flatMap((r) => r.status === 'fulfilled' ? r.value : [])
        .sort((a, b) => b.date.localeCompare(a.date));
      const errors = all.flatMap((r) => r.status === 'rejected' ? [String(r.reason?.message ?? r.reason)] : []);
      return { mails, errors };
    }
    case 'events': {
      const all = await Promise.allSettled((await accounts(userId)).map((a) => eventsFor(a, body.from, body.to)));
      return {
        events: all.flatMap((r) => r.status === 'fulfilled' ? r.value : []),
        errors: all.flatMap((r) => r.status === 'rejected' ? [String(r.reason?.message ?? r.reason)] : []),
      };
    }
    case 'create-event': {
      const acc = (await accounts(userId)).find((a) => a.email === body.account);
      if (!acc) throw new HttpError(400, 'Unbekanntes Google-Konto.');
      const title = String(body.title ?? '').trim().slice(0, 300);
      if (!title) throw new HttpError(400, 'Titel fehlt.');
      let start, end;
      if (body.all_day) {
        const d = new Date(body.date + 'T00:00:00Z');
        const next = new Date(d.getTime() + 86400000).toISOString().slice(0, 10);
        start = { date: body.date };
        end = { date: next };
      } else {
        const s = new Date(body.starts_at);
        const e = body.ends_at ? new Date(body.ends_at) : new Date(s.getTime() + 3600000);
        start = { dateTime: s.toISOString(), timeZone: body.timezone ?? 'Europe/Zurich' };
        end = { dateTime: e.toISOString(), timeZone: body.timezone ?? 'Europe/Zurich' };
      }
      const created = await gapi(acc, 'https://www.googleapis.com/calendar/v3/calendars/primary/events', {
        method: 'POST',
        body: JSON.stringify({ summary: title, location: body.location || undefined, start, end }),
      });
      return { event: mapEvent(created, acc.email, acc.email) };
    }
    case 'mail-get': {
      const acc = await accountFor(userId, body.account);
      const t = await gapi(acc, `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(body.id)}?format=full`);
      const messages = (t.messages ?? []).slice(-10).map((m: any) => ({
        from: headerOf(m, 'From'),
        to: headerOf(m, 'To'),
        date: new Date(Number(m.internalDate)).toISOString(),
        subject: headerOf(m, 'Subject'),
        body: bodyText(m.payload).slice(0, 50_000),
        mine: (m.labelIds ?? []).includes('SENT'),
      }));
      // Wie in Gmail: Öffnen markiert die Unterhaltung als gelesen
      if (canModify(acc) && (t.messages ?? []).some((m: any) => (m.labelIds ?? []).includes('UNREAD'))) {
        await gapi(acc, `https://gmail.googleapis.com/gmail/v1/users/me/threads/${encodeURIComponent(body.id)}/modify`,
          { method: 'POST', body: JSON.stringify({ removeLabelIds: ['UNREAD'] }) }).catch(() => {});
      }
      return { messages, can_modify: canModify(acc) };
    }
    case 'mail-trash':
    case 'mail-archive': {
      const acc = await accountFor(userId, body.account);
      if (!canModify(acc)) throw new HttpError(403, `Bitte ${acc.email} neu verbinden, damit das Dashboard Mails verwalten darf.`);
      const id = encodeURIComponent(body.id);
      if (body.action === 'mail-trash') {
        await gapi(acc, `https://gmail.googleapis.com/gmail/v1/users/me/threads/${id}/trash`, { method: 'POST' });
      } else {
        await gapi(acc, `https://gmail.googleapis.com/gmail/v1/users/me/threads/${id}/modify`,
          { method: 'POST', body: JSON.stringify({ removeLabelIds: ['INBOX'] }) });
      }
      return { ok: true };
    }
    case 'push-key':
      return { key: (await pushConfig()).vapid_public };
    case 'push-test': {
      const sent = await sendPush(userId, { title: 'Benachrichtigungen aktiv ✓', body: 'So sieht es aus, wenn eine neue Mail kommt.', tag: 'test', url: '/dashboard/#mails' });
      return { sent };
    }
    case 'disconnect': {
      const acc = (await accounts(userId)).find((a) => a.email === body.email);
      if (!acc) return { ok: true };
      await fetch(`https://oauth2.googleapis.com/revoke?token=${encodeURIComponent(acc.refresh_token)}`, { method: 'POST' })
        .catch(() => {});
      await db.from('google_accounts').delete().eq('user_id', userId).eq('email', acc.email);
      return { ok: true };
    }
    case 'tasks': {
      const accs = (await accounts(userId)).filter(hasTasks);
      const all = await Promise.allSettled(accs.map(tasksFor));
      return {
        lists: all.flatMap((r) => r.status === 'fulfilled' ? r.value.lists : []),
        tasks: all.flatMap((r) => r.status === 'fulfilled' ? r.value.tasks : []),
        errors: all.flatMap((r) => r.status === 'rejected' ? [String(r.reason?.message ?? r.reason)] : []),
      };
    }
    case 'task-create': {
      const acc = await tasksAccount(userId, body.account);
      const title = String(body.title ?? '').trim().slice(0, 1000);
      if (!title) throw new HttpError(400, 'Titel fehlt.');
      const list = await resolveList(acc, body.list, body.list_title);
      const t = await gapi(acc, `${TASKS_API}/lists/${encodeURIComponent(list)}/tasks`, {
        method: 'POST', body: JSON.stringify({ title, due: dueValue(body.due) ?? undefined, notes: body.notes || undefined }),
      });
      // '@default' durch die echte Listen-ID ersetzen
      const realList = list === '@default'
        ? ((await gapi(acc, `${TASKS_API}/users/@me/lists?maxResults=100`)).items ?? [])[0]?.id ?? list : list;
      return { task: mapTask(t, acc.email, realList) };
    }
    case 'task-update': {
      const acc = await tasksAccount(userId, body.account);
      const patch: Record<string, unknown> = {};
      if (typeof body.done === 'boolean') {
        patch.status = body.done ? 'completed' : 'needsAction';
        if (!body.done) patch.completed = null;
      }
      if (typeof body.title === 'string' && body.title.trim()) patch.title = body.title.trim().slice(0, 1000);
      if ('due' in body) patch.due = dueValue(body.due);
      const t = await gapi(acc, `${TASKS_API}/lists/${encodeURIComponent(body.list)}/tasks/${encodeURIComponent(body.id)}`,
        { method: 'PATCH', body: JSON.stringify(patch) });
      return { task: mapTask(t, acc.email, body.list) };
    }
    case 'task-delete': {
      const acc = await tasksAccount(userId, body.account);
      await gapi(acc, `${TASKS_API}/lists/${encodeURIComponent(body.list)}/tasks/${encodeURIComponent(body.id)}`, { method: 'DELETE' });
      return { ok: true };
    }
    case 'health': {
      const acc = (await accounts(userId)).find(hasHealth);
      if (!acc) return { connected: false };
      return { connected: true, account: acc.email, ...(await healthFor(acc, String(body.today ?? ''), Number(body.days ?? 7))) };
    }
    default:
      throw new HttpError(400, 'Unbekannte Aktion.');
  }
}

async function callback(url: URL) {
  const back = (status: string) => Response.redirect(`${APP_URL}?google=${status}`, 302);
  if (url.searchParams.get('error')) return back('abgebrochen');
  const userId = await readState(url.searchParams.get('state') ?? '');
  const code = url.searchParams.get('code');
  if (!userId || !code) return back('ungueltig');

  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      code, client_id: CLIENT_ID, client_secret: CLIENT_SECRET,
      redirect_uri: REDIRECT_URI, grant_type: 'authorization_code',
    }),
  });
  const tok = await res.json();
  if (!res.ok || !tok.refresh_token || !tok.id_token) return back('fehler');
  // Das ID-Token kommt direkt von Google über HTTPS, deshalb reicht hier das Auslesen.
  const claims = JSON.parse(fromB64url(tok.id_token.split('.')[1]));
  if (!claims.email) return back('fehler');

  const { error } = await db.from('google_accounts').upsert({
    user_id: userId, email: claims.email, refresh_token: tok.refresh_token, scope: tok.scope,
  });
  return back(error ? 'fehler' : 'ok');
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (req.method === 'GET' && url.pathname.endsWith('/callback')) {
    try { return await callback(url); } catch { return Response.redirect(`${APP_URL}?google=fehler`, 302); }
  }
  const headers = { ...cors(req), 'content-type': 'application/json' };
  if (req.method === 'OPTIONS') return new Response('ok', { headers });
  if (req.method !== 'POST') return new Response(JSON.stringify({ error: 'Nicht erlaubt.' }), { status: 405, headers });
  try {
    if (await isCron(req)) return new Response(JSON.stringify(await checkNewMails()), { headers });
    const userId = await currentUser(req);
    const body = await req.json().catch(() => ({}));
    return new Response(JSON.stringify(await handle(userId, body)), { headers });
  } catch (e) {
    const status = e instanceof HttpError ? e.status : 500;
    return new Response(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }), { status, headers });
  }
});
