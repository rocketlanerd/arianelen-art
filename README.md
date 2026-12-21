# arianelen.art

Statische Website, gehostet mit GitHub Pages unter https://arianelen.art.

- `index.html`: öffentliche Startseite (bewusst ohne persönliche Angaben)
- `dashboard/`: privater Bereich mit Login (Supabase Auth). Reiter „Übersicht“ mit Mails zu beantworten, Terminen und Todos; Reiter „Instagram“ mit den automatischen Posts.
- `assets/planner.js`: Übersicht (Todos und eigene Termine in Supabase, Gmail und Google Kalender über die Edge Function).
- `supabase/functions/google/`: Edge Function, die Gmail und Google Kalender abfragt. Die Google-Tokens bleiben in Supabase (Tabelle `google_accounts`, nur service_role).
- `assets/config.js`: Supabase-Adresse und öffentlicher Schlüssel. Hier gehört niemals ein geheimer Schlüssel hinein.

Wer was sehen darf, regelt die Datenbank (Row Level Security). Nur Konten, die in `private.dashboard_users` eingetragen sind, können die Tabelle `posts` lesen. Die Tabellen `todos` und `events` sieht jede Person nur mit den eigenen Zeilen, ebenfalls nur mit Freischaltung. Die Tabellen `settings` und `google_accounts` sind für Browser gar nicht erreichbar.

Kein Build-Schritt: Änderungen an den Dateien sind nach dem Push auf `main` nach ca. 1 Minute online.

**Nach Änderungen an CSS/JS** die Versionsnummer `?v=…` in den HTML-Dateien und in den `import`-Zeilen von `assets/dashboard.js` und `assets/planner.js` erhöhen. Sonst zeigen Browser noch die alten Dateien aus dem Zwischenspeicher.

**Push-Benachrichtigungen:** `dashboard/sw.js` (Service Worker) und `dashboard/manifest.webmanifest` machen das Dashboard installierbar. Ein Cron-Job in Supabase (`mail-push-check`, alle 2 Minuten) ruft die Edge Function `google` auf, die neue Mails sucht und per Web-Push meldet. Abos liegen in `push_subscriptions`, die Schlüssel in `push_config` (nur service_role).

## Outlook.com

Die Edge Function `outlook` (Microsoft Graph) spiegelt `google`: Mails, Kalender, Lesen/Löschen/Archivieren und Push.
Secrets: `MS_CLIENT_ID`, `MS_CLIENT_SECRET` (App-Registrierung in Azure, „Persönliche Microsoft-Konten“,
Weiterleitungs-URI `https://oudnmnuxlxjotzyrbwmi.supabase.co/functions/v1/outlook/callback`).
Refresh-Tokens liegen in `public.microsoft_accounts` (nur service_role). Cron-Job `mail-push-check-outlook` alle 2 Minuten.
Das Client-Secret läuft nach spätestens 24 Monaten ab und muss dann in Azure erneuert werden.

## Google Tasks

Die Funktion `google` liest und ändert Google Tasks (Aktionen `tasks`, `task-create`, `task-update`, `task-delete`).
Voraussetzungen: In der Google Cloud Console die **Google Tasks API** aktivieren. Jedes Google-Konto muss einmal
neu verbunden werden, damit es die Berechtigung `auth/tasks` bekommt (Hinweis im Reiter Todos).
