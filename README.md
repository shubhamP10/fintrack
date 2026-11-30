# FinTrack — private money tracker (PWA)

Track income, expenses, loan EMIs, SIPs, FDs/RDs, savings goals (trip fund, emergency fund…), monthly budgets and a monthly savings target. Installs on your phone or desktop and works offline.

## Two ways to use it
- **Account with sync** (once the owner has set up Supabase, see [supabase/SETUP.md](supabase/SETUP.md)): each person creates an account with an email and password, and their data syncs across their devices. Several people can use one phone or laptop, each with their own account.
- **Device only:** no account; data never leaves the device.

## Privacy & security
- **End-to-end encrypted sync.** Data is encrypted on the device before upload. One password gives two separately derived secrets: a login secret for Supabase and the encryption key. The server never sees the password, the key or any readable data. Row Level Security limits each account to its own row.
- **No third-party code.** No SDKs, analytics or trackers; Supabase is called with plain `fetch`.
- **Encrypted at rest.** Data is encrypted with AES-256-GCM. The key comes from your passcode via PBKDF2-SHA256 (600,000 iterations) and is held in memory only while unlocked.
- **Auto-lock** after inactivity (1–30 min), plus an escalating delay after 5 wrong passcodes.
- **No password recovery.** The password is the encryption key, so if it's forgotten the data can't be decrypted. Export encrypted backups regularly (Settings → Backup).
- **Offline first.** Changes are saved on the device right away and sync when online. Edits on two devices are merged record by record.
- Strict Content-Security-Policy, no `innerHTML`, CSV export guarded against formula injection.

## Run locally
```powershell
python finance-tracker/tools/serve.py 8765
```
Open http://localhost:8765. (Python's default server serves `.js` as `text/plain` on Windows, so use `serve.py`.)

To test accounts and sync without a Supabase project, run `python finance-tracker/tools/serve.py 8766 --mock`. This fakes the Supabase API in memory and is for testing only.

## Put it on your phone
A PWA needs HTTPS to install. Any static host works, because the app is plain files:
1. Push this folder to a GitHub repository and turn on **GitHub Pages** (or use Netlify / Cloudflare Pages / Azure Static Web Apps).
2. Open the HTTPS URL on your phone → browser menu → **Add to Home screen / Install app**.
3. Each device keeps its own encrypted data. To move data, export a backup on one device and restore it on the other.

If the host lets you set headers, add `frame-ancestors 'none'`, `X-Content-Type-Options: nosniff` and `X-Frame-Options: DENY` (see `tools/serve.py`).

## How things are calculated
| Item | Method |
|---|---|
| EMI | Standard reducing-balance formula; EMIs paid are counted from the first EMI date |
| Loan balance | Outstanding principal after the EMIs paid so far |
| FD | Compound interest (quarterly by default) up to today, capped at maturity |
| SIP / RD | Monthly contributions × expected rate (estimate) until you enter the actual current value |
| Goal progress | "Already saved" + every saving entry linked to the goal |
| Savings this month | Money in − spending (SIPs, FDs and goal savings count as saved) |

Recurring entries (salary, rent, EMIs, SIPs, goal auto-saves) are added automatically when due, the next time you open the app.

## Updating the app
When you change files, bump `CACHE` in `sw.js` so installed copies refresh their offline cache.

## Files
```
index.html, styles.css, manifest.webmanifest, sw.js
js/app.js       views, forms, recurring engine
js/finance.js   EMI / FD / SIP maths, date helpers
js/crypto.js    AES-GCM vault, login-secret derivation
js/cloud.js     Supabase Auth + REST client (fetch only)
js/merge.js     change tracking and record-level merge
js/config.js    Supabase project URL + publishable key
js/store.js     IndexedDB
js/ui.js        DOM helpers, form builder
js/charts.js    SVG charts
supabase/       schema.sql (table + RLS) and SETUP.md
tools/          dev server (+ --mock Supabase), icon generator
```
