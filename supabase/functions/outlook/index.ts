// Supabase Edge Function "outlook": verbindet das Dashboard mit Outlook.com (Microsoft Graph).
// Gegenstück zur Funktion "google", gleiche Antwortformate, damit das Dashboard beide gleich behandeln kann.
//
// Refresh-Tokens liegen nur in public.microsoft_accounts (nur service_role). Microsoft gibt bei jeder
// Erneuerung ein neues Refresh-Token aus, das sofort gespeichert wird.
//
// Benötigte Secrets: MS_CLIENT_ID, MS_CLIENT_SECRET (App-Registrierung im Azure-Portal,
// Kontotyp "persönliche Microsoft-Konten", Plattform "Web").
// Weiterleitungs-URI: https://<projekt>.supabase.co/functions/v1/outlook/callback
//
// Push: Ein Cron-Job ruft die Funktion mit x-cron-secret (aus public.push_config) auf.
// verify_jwt = false, weil der Callback von Microsoft ohne Supabase-Login kommt.

import { createClient } from 'npm:@supabase/supabase-js@2';
import webpush from 'npm:web-push@3.6.7';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL')!;
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!;
const CLIENT_ID = Deno.env.get('MS_CLIENT_ID') ?? '';
const CLIENT_SECRET = Deno.env.get('MS_CLIENT_SECRET') ?? '';
const STATE_SECRET = Deno.env.get('OAUTH_STATE_SECRET') || SERVICE_KEY;
const APP_URL = Deno.env.get('APP_URL') ?? 'https://arianelen.art/dashboard/';
const REDIRECT_URI = `${SUPABASE_URL}/functions/v1/outlook/callback`;
const ALLOWED_ORIGINS = ['https://arianelen.art', 'https://www.arianelen.art'];
const AUTHORITY = 'https://login.microsoftonline.com/consumers/oauth2/v2.0';
const GRAPH = 'https://graph.microsoft.com/v1.0';
const SCOPES = 'openid email offline_access User.Read Mail.ReadWrite Calendars.ReadWrite';

const db = createClient(SUPABASE_URL, SERVICE_KEY, { auth: { persistSession: false } });
const configured = () => Boolean(CLIENT_ID && CLIENT_SECRET);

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
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode('outlook:' + STATE_SECRET),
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

type Account = { user_id: string; email: string; refresh_token: string; notified_until?: string | null };

async function accounts(userId: string): Promise<Account[]> {
  const { data, error } = await db.from('microsoft_accounts')
    .select('user_id, email, refresh_token, notified_until').eq('user_id', userId).order('created_at');
  if (error) throw new Error(error.message);
  return data ?? [];
}

async function accountFor(userId: string, email: string) {
  const acc = (await accounts(userId)).find((a) => a.email === email);
  if (!acc) throw new HttpError(400, 'Unbekanntes Outlook-Konto.');
  return acc;
}

const tokenCache = new Map<string, { token: string; exp: number }>();

async function accessToken(acc: Account): Promise<string> {
  const key = acc.user_id + acc.email;
  const hit = tokenCache.get(key);
  if (hit && hit.exp > Date.now() + 60_000) return hit.token;
  const res = await fetch(`${AUTHORITY}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: 'refresh_token',
      refresh_token: acc.refresh_token, scope: SCOPES, redirect_uri: REDIRECT_URI,
    }),
  });
  const j = await res.json();
  if (!res.ok) throw new Error(`Outlook-Konto ${acc.email} muss neu verbunden werden (${j.error ?? res.status}).`);
  tokenCache.set(key, { token: j.access_token, exp: Date.now() + j.expires_in * 1000 });
  if (j.refresh_token && j.refresh_token !== acc.refresh_token) {
    acc.refresh_token = j.refresh_token;
    await db.from('microsoft_accounts').update({ refresh_token: j.refresh_token })
      .eq('user_id', acc.user_id).eq('email', acc.email);
  }
  return j.access_token;
}

async function graph(acc: Account, path: string, init: RequestInit = {}, extraHeaders: Record<string, string> = {}) {
  const res = await fetch(path.startsWith('http') ? path : GRAPH + path, {
    ...init,
    headers: { authorization: `Bearer ${await accessToken(acc)}`, 'content-type': 'application/json', ...extraHeaders },
  });
  if (res.status === 204) return null;
  const j = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(`Outlook (${acc.email}): ${j.error?.message ?? res.status}`);
  return j;
}

const AUTOMATED = /(no-?reply|do-?not-?reply|mailer-daemon|notifications?@|newsletter)/i;
const fromName = (m: any) => m.from?.emailAddress?.name || m.from?.emailAddress?.address || '';
const fromAddr = (m: any) => (m.from?.emailAddress?.address ?? '').toLowerCase();

// ---------- Mails ----------

async function mailsFor(acc: Account) {
  const since = new Date(Date.now() - 30 * 86400_000).toISOString();
  const sel = 'id,conversationId,subject,from,receivedDateTime,isRead,bodyPreview,inferenceClassification,webLink';
  const [inbox, sent] = await Promise.all([
    graph(acc, `/me/mailFolders/inbox/messages?$top=50&$select=${sel}&$filter=receivedDateTime ge ${since}&$orderby=receivedDateTime desc`),
    graph(acc, `/me/mailFolders/sentitems/messages?$top=50&$select=conversationId,sentDateTime&$filter=sentDateTime ge ${since}&$orderby=sentDateTime desc`),
  ]);
  const lastSent = new Map<string, string>();
  for (const s of sent.value ?? []) if (!lastSent.has(s.conversationId)) lastSent.set(s.conversationId, s.sentDateTime);
  const byConv = new Map<string, any[]>();
  for (const m of inbox.value ?? []) {
    if (!byConv.has(m.conversationId)) byConv.set(m.conversationId, []);
    byConv.get(m.conversationId)!.push(m);
  }
  const out = [];
  for (const [conv, msgs] of byConv) {
    const latest = msgs[0]; // neueste zuerst
    const other = latest.inferenceClassification === 'other'; // "Weitere" statt "Relevant"
    const sentAt = lastSent.get(conv);
    const answered = fromAddr(latest) === acc.email.toLowerCase() || Boolean(sentAt && sentAt > latest.receivedDateTime);
    out.push({
      id: latest.id,
      account: acc.email,
      provider: 'outlook',
      from: fromName(latest),
      subject: latest.subject ?? '',
      snippet: (latest.bodyPreview ?? '').replace(/\s+/g, ' ').slice(0, 200),
      date: latest.receivedDateTime,
      unread: msgs.some((m) => !m.isRead),
      answered,
      category: other ? 'Weitere' : null,
      reply: !answered && !other && !AUTOMATED.test(fromAddr(latest)),
      link: latest.webLink,
    });
  }
  return out;
}

async function conversationOf(acc: Account, messageId: string) {
  const m = await graph(acc, `/me/messages/${encodeURIComponent(messageId)}?$select=conversationId`);
  const sel = 'id,subject,from,receivedDateTime,isRead,body,parentFolderId,sentDateTime';
  const r = await graph(acc, `/me/messages?$top=25&$select=${sel}&$filter=conversationId eq '${m.conversationId.replace(/'/g, "''")}'`,
    {}, { Prefer: 'outlook.body-content-type="text"' });
  return (r.value ?? []).sort((a: any, b: any) => (a.receivedDateTime ?? a.sentDateTime).localeCompare(b.receivedDateTime ?? b.sentDateTime));
}

// ---------- Kalender ----------

const utc = (s?: string) => (s ? (s.endsWith('Z') ? s : s + 'Z') : null);

function mapEvent(e: any, account: string) {
  const allDay = Boolean(e.isAllDay);
  return {
    id: e.id,
    account,
    provider: 'outlook',
    calendar: account,
    title: e.subject || '(ohne Titel)',
    all_day: allDay,
    starts_at: allDay ? e.start.dateTime.slice(0, 10) : utc(e.start?.dateTime),
    ends_at: allDay ? null : utc(e.end?.dateTime),
    location: e.location?.displayName || null,
    link: e.webLink ?? null,
  };
}

async function eventsFor(acc: Account, from: string, to: string) {
  const qs = new URLSearchParams({
    startDateTime: from, endDateTime: to, $top: '200', $orderby: 'start/dateTime',
    $select: 'id,subject,start,end,isAllDay,location,webLink,isCancelled,responseStatus',
  });
  const r = await graph(acc, `/me/calendarView?${qs}`, {}, { Prefer: 'outlook.timezone="UTC"' });
  return (r.value ?? [])
    .filter((e: any) => !e.isCancelled && e.responseStatus?.response !== 'declined')
    .map((e: any) => mapEvent(e, acc.email));
}

// ---------- Push ----------

async function pushConfig() {
  const { data, error } = await db.from('push_config').select('*').eq('id', 1).single();
  if (error) throw new Error(error.message);
  return data;
}

async function sendPush(userId: string, payload: Record<string, unknown>) {
  const cfg = await pushConfig();
  if (!cfg.vapid_public || !cfg.vapid_private) return 0; // Schlüssel erzeugt die Funktion "google"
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
      if (e?.statusCode === 404 || e?.statusCode === 410) await db.from('push_subscriptions').delete().eq('id', s.id);
      else console.error('push failed', e?.statusCode, e?.body ?? e?.message);
    }
  }
  return sent;
}

async function checkNewMails() {
  const runStart = Date.now();
  const { data: subs } = await db.from('push_subscriptions').select('user_id');
  const usersWithPush = new Set((subs ?? []).map((s) => s.user_id));
  const { data: accs } = await db.from('microsoft_accounts').select('user_id, email, refresh_token, notified_until');
  let notified = 0;
  for (const acc of accs ?? []) {
    const since = acc.notified_until ? new Date(acc.notified_until).getTime() : null;
    const setUntil = (t: number) => db.from('microsoft_accounts').update({ notified_until: new Date(t).toISOString() })
      .eq('user_id', acc.user_id).eq('email', acc.email);
    if (!usersWithPush.has(acc.user_id) || since === null) { await setUntil(runStart); continue; }
    try {
      const r = await graph(acc, `/me/mailFolders/inbox/messages?$top=10&$select=id,subject,from,receivedDateTime,isRead,bodyPreview,inferenceClassification&$filter=receivedDateTime gt ${new Date(since).toISOString()}&$orderby=receivedDateTime desc`);
      const msgs = r.value ?? [];
      const fresh = msgs.filter((m: any) => !m.isRead && m.inferenceClassification !== 'other' && !AUTOMATED.test(fromAddr(m)));
      let until = since;
      for (const m of msgs) until = Math.max(until, new Date(m.receivedDateTime).getTime());
      if (fresh.length) {
        const first = fresh[0];
        const payload = fresh.length === 1
          ? { title: fromName(first), body: `${first.subject || '(ohne Betreff)'}\n${(first.bodyPreview ?? '').slice(0, 140)}`,
              tag: 'mail-' + first.id.slice(-20), url: '/dashboard/#mails', account: acc.email }
          : { title: `${fresh.length} neue Mails`, body: `${acc.email}: ${fresh.map(fromName).join(', ')}`,
              tag: 'mails-' + acc.email, url: '/dashboard/#mails', account: acc.email };
        notified += await sendPush(acc.user_id, payload);
      }
      await setUntil(until);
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

// ---------- Aktionen ----------

async function handle(userId: string, body: any) {
  switch (body.action) {
    case 'status': {
      if (!configured()) return { configured: false, accounts: [] };
      return { configured: true, accounts: (await accounts(userId)).map((a) => ({ email: a.email, can_modify: true })) };
    }
    case 'auth-url': {
      if (!configured()) throw new HttpError(503, 'Outlook ist noch nicht eingerichtet.');
      const qs = new URLSearchParams({
        client_id: CLIENT_ID, response_type: 'code', redirect_uri: REDIRECT_URI, response_mode: 'query',
        scope: SCOPES, prompt: 'select_account', state: await makeState(userId),
      });
      return { url: `${AUTHORITY}/authorize?${qs}` };
    }
    case 'mails': {
      const all = await Promise.allSettled((await accounts(userId)).map(mailsFor));
      return {
        mails: all.flatMap((r) => r.status === 'fulfilled' ? r.value : []),
        errors: all.flatMap((r) => r.status === 'rejected' ? [String(r.reason?.message ?? r.reason)] : []),
      };
    }
    case 'events': {
      const all = await Promise.allSettled((await accounts(userId)).map((a) => eventsFor(a, body.from, body.to)));
      return {
        events: all.flatMap((r) => r.status === 'fulfilled' ? r.value : []),
        errors: all.flatMap((r) => r.status === 'rejected' ? [String(r.reason?.message ?? r.reason)] : []),
      };
    }
    case 'create-event': {
      const acc = await accountFor(userId, body.account);
      const title = String(body.title ?? '').trim().slice(0, 300);
      if (!title) throw new HttpError(400, 'Titel fehlt.');
      const tz = body.timezone ?? 'Europe/Zurich';
      let start, end;
      if (body.all_day) {
        const next = new Date(new Date(body.date + 'T00:00:00Z').getTime() + 86400000).toISOString().slice(0, 10);
        start = { dateTime: `${body.date}T00:00:00`, timeZone: tz };
        end = { dateTime: `${next}T00:00:00`, timeZone: tz };
      } else {
        const s = new Date(body.starts_at);
        const e = body.ends_at ? new Date(body.ends_at) : new Date(s.getTime() + 3600000);
        start = { dateTime: s.toISOString().slice(0, 19), timeZone: 'UTC' };
        end = { dateTime: e.toISOString().slice(0, 19), timeZone: 'UTC' };
      }
      const created = await graph(acc, '/me/events', {
        method: 'POST',
        body: JSON.stringify({ subject: title, isAllDay: Boolean(body.all_day), start, end,
          location: body.location ? { displayName: String(body.location).slice(0, 300) } : undefined }),
      }, { Prefer: 'outlook.timezone="UTC"' });
      return { event: mapEvent(created, acc.email) };
    }
    case 'mail-get': {
      const acc = await accountFor(userId, body.account);
      const msgs = await conversationOf(acc, body.id);
      const me = acc.email.toLowerCase();
      const messages = msgs.slice(-10).map((m: any) => ({
        from: fromName(m),
        date: m.receivedDateTime ?? m.sentDateTime,
        subject: m.subject ?? '',
        body: (m.body?.content ?? '').replace(/\r\n/g, '\n').trim().slice(0, 50_000),
        mine: fromAddr(m) === me,
      }));
      // Wie in Outlook: Öffnen markiert als gelesen
      await Promise.all(msgs.filter((m: any) => m.isRead === false).map((m: any) =>
        graph(acc, `/me/messages/${encodeURIComponent(m.id)}`, { method: 'PATCH', body: JSON.stringify({ isRead: true }) })
          .catch((e) => console.error('mark read failed', e instanceof Error ? e.message : e))));
      return { messages, can_modify: true };
    }
    case 'mail-trash':
    case 'mail-archive': {
      const acc = await accountFor(userId, body.account);
      const inbox = await graph(acc, '/me/mailFolders/inbox?$select=id');
      const msgs = (await conversationOf(acc, body.id)).filter((m: any) => m.parentFolderId === inbox.id);
      const destinationId = body.action === 'mail-trash' ? 'deleteditems' : 'archive';
      for (const m of msgs) {
        await graph(acc, `/me/messages/${encodeURIComponent(m.id)}/move`, { method: 'POST', body: JSON.stringify({ destinationId }) });
      }
      return { ok: true };
    }
    case 'disconnect': {
      await db.from('microsoft_accounts').delete().eq('user_id', userId).eq('email', body.email);
      return { ok: true };
    }
    default:
      throw new HttpError(400, 'Unbekannte Aktion.');
  }
}

async function callback(url: URL) {
  const back = (status: string) => Response.redirect(`${APP_URL}?outlook=${status}`, 302);
  if (url.searchParams.get('error')) return back('abgebrochen');
  const userId = await readState(url.searchParams.get('state') ?? '');
  const code = url.searchParams.get('code');
  if (!userId || !code) return back('ungueltig');

  const res = await fetch(`${AUTHORITY}/token`, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: CLIENT_ID, client_secret: CLIENT_SECRET, grant_type: 'authorization_code',
      code, redirect_uri: REDIRECT_URI, scope: SCOPES,
    }),
  });
  const tok = await res.json();
  if (!res.ok || !tok.refresh_token) { console.error('token exchange failed', tok.error, tok.error_description); return back('fehler'); }
  const me = await fetch(`${GRAPH}/me?$select=mail,userPrincipalName`, { headers: { authorization: `Bearer ${tok.access_token}` } }).then((r) => r.json());
  const email = (me.mail || me.userPrincipalName || '').toLowerCase();
  if (!email) return back('fehler');
  const { error } = await db.from('microsoft_accounts').upsert({
    user_id: userId, email, refresh_token: tok.refresh_token, scope: tok.scope,
  });
  return back(error ? 'fehler' : 'ok');
}

Deno.serve(async (req) => {
  const url = new URL(req.url);
  if (req.method === 'GET' && url.pathname.endsWith('/callback')) {
    try { return await callback(url); } catch { return Response.redirect(`${APP_URL}?outlook=fehler`, 302); }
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
