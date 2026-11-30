# FinTrack — private money tracker (PWA)

Track income, expenses, loan EMIs, SIPs, FDs/RDs, savings goals (trip fund, emergency fund…), monthly budgets and a monthly savings target. Installs on your phone or desktop and works offline.

## Privacy & security
- **Local-only.** No server, no account, no analytics, no third-party code. All data stays in your browser's IndexedDB.
- **Encrypted at rest.** Data is encrypted with AES-256-GCM. The key comes from your passcode via PBKDF2-SHA256 (600,000 iterations) and is held in memory only while unlocked.
- **Auto-lock** after inactivity (1–30 min), plus an escalating delay after 5 wrong passcodes.
- **No passcode recovery.** If you forget it, the data cannot be decrypted. Export encrypted backups regularly (Settings → Backup).
- Strict Content-Security-Policy, no `innerHTML`, CSV export guarded against formula injection.

## Run locally
```powershell
python finance-tracker/tools/serve.py 8765
```
Open http://localhost:8765. (Python's default server serves `.js` as `text/plain` on Windows, so use `serve.py`.)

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
js/crypto.js    AES-GCM vault
js/store.js     IndexedDB
js/ui.js        DOM helpers, form builder
js/charts.js    SVG charts
tools/          dev server, icon generator
```
