# arianelen.art

Statische Website, gehostet mit GitHub Pages unter https://arianelen.art.

- `index.html`: öffentliche Startseite (bewusst ohne persönliche Angaben)
- `dashboard/`: privater Bereich mit Login (Supabase Auth). Zeigt die automatischen Instagram-Posts.
- `assets/config.js`: Supabase-Adresse und öffentlicher Schlüssel. Hier gehört niemals ein geheimer Schlüssel hinein.

Wer was sehen darf, regelt die Datenbank (Row Level Security). Nur Konten, die in `private.dashboard_users` eingetragen sind, können die Tabelle `posts` lesen. Die Tabelle `settings` ist für Browser gar nicht erreichbar.

Kein Build-Schritt: Änderungen an den Dateien sind nach dem Push auf `main` nach ca. 1 Minute online.
