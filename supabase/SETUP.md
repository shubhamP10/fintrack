# Setting up cloud sync (Supabase)

About 5 minutes, free tier. You only do this once; friends just create accounts in the app.

## 1. Create the project
1. Go to https://supabase.com → sign in → **New project**.
2. Name: `fintrack`. Region: **South Asia (Mumbai)**. Set a strong database password and save it in your password manager (the app never uses it).
3. Wait until the project finishes setting up.

## 2. Create the table and security rules
1. Left menu → **SQL Editor** → **New query**.
2. Paste the whole of [`schema.sql`](schema.sql) → **Run**. It should say "Success. No rows returned".

## 3. Auth settings
1. Left menu → **Authentication** → **Sign In / Providers** (or **Providers**) → **Email**.
2. Keep **Enable Email provider** on.
3. Turn **Confirm email** **off**, then **Save**.
   FinTrack never sends emails: there is nothing to reset, because a forgotten password can't unlock the encrypted data anyway.

## 4. Copy the two public values
**Project Settings** → **API Keys** (or **Data API**):
- **Project URL**, e.g. `https://abcdefghijklmnop.supabase.co`
- **Publishable key** (`sb_publishable_…`), or the legacy **anon public** key

Both are public by design. They go into `js/config.js`.
**Never use the `service_role` / secret key** in the app.

## 5. Put them in the app
Edit `js/config.js`:
```js
export const SUPABASE_URL = 'https://abcdefghijklmnop.supabase.co';
export const SUPABASE_KEY = 'sb_publishable_...';
```
In `index.html`, narrow `connect-src` from `https://*.supabase.co` to your exact project URL. Then bump `CACHE` in `sw.js`, commit and push.

## After your friends have joined (recommended)
- **Authentication → Settings**: turn off **Allow new users to sign up**. Otherwise anyone who finds the link can create accounts and use your free storage. Turn it back on when you invite someone new.
- **Free-tier note:** Supabase pauses free projects after about 7 days without any activity. If that happens, the app keeps working offline, and syncing resumes after you click **Restore** in the Supabase dashboard.

## What the server can and can't see
| Stored on Supabase | Readable by the server? |
|---|---|
| Email address | Yes (needed to sign in) |
| Login secret | No: a bcrypt hash of a value derived from the password, never the password itself |
| Financial data | No: AES-256-GCM ciphertext encrypted on the device with a key derived from the password |
| Last-changed time and size of the vault | Yes |
