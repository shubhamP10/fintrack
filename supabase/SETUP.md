# Supabase setup for FinTrack (user ID + PIN, email recovery)

Project: `zfxplidkybwflsfdkmsg`. Do these once, in order.

## 1. Database: run the SQL
Dashboard → **SQL Editor** → **New query** → paste the whole of [`schema.sql`](schema.sql) → **Run**.
It is safe to re-run. It adds the `profiles` table and the PIN and recovery functions.

## 2. Create the secret key for the account function
This key protects every user's sign-in secret and recovery key. **If it is lost or changed, nobody can sign in any more.** Save it in your password manager.

Run this in PowerShell. It puts a new random key on your clipboard without showing it:
```powershell
$b = New-Object byte[] 32; [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($b); [Convert]::ToBase64String($b) | Set-Clipboard
```
1. Paste it into your password manager.
2. Dashboard → **Edge Functions** → **Secrets** (or **Manage secrets**) → add:
   - Name `ESCROW_KEY`, Value: paste.

## 3. Deploy the account function
1. Dashboard → **Edge Functions** → **Deploy a new function** → **Via Editor**.
2. Name it exactly: `account`
3. Replace the sample code with the whole of [`functions/account/index.ts`](functions/account/index.ts) → **Deploy**.
4. Open the function's **Details / Settings** and turn **Verify JWT** (or "Enforce JWT verification") **OFF** → Save.
   Login and sign-up happen before the user has a session; the function checks sessions itself where needed.

## 4. Recovery emails
### 4a. The code in the email
Dashboard → **Authentication** → **Emails** (or **Email Templates**) → **Reset Password**. Replace the body with:
```html
<h2>FinTrack PIN reset</h2>
<p>Your code is: <strong style="font-size:22px;letter-spacing:4px">{{ .Token }}</strong></p>
<p>Enter it in FinTrack to set a new PIN. If you did not ask for this, ignore this email.</p>
```
Subject: `Your FinTrack code` → **Save**.

### 4b. Sending to your friends (Gmail)
Supabase's built-in mailer only delivers to members of your Supabase team, and only a couple of emails per hour. Use your Gmail instead:
1. Your Google account must have **2-Step Verification** on. Then open https://myaccount.google.com/apppasswords, create an app password named "FinTrack", and copy the 16 characters.
2. Supabase → **Authentication** → **Emails** → **SMTP Settings** → **Enable custom SMTP**:
   - Sender email: your Gmail address · Sender name: `FinTrack`
   - Host `smtp.gmail.com` · Port `465` · Username: your Gmail address · Password: the app password
   - **Save**.
3. Optional: **Authentication** → **Rate Limits** → raise "emails per hour" (for example to 30).

## Optional later
- **Stop new sign-ups:** Edge Functions → Secrets → add `REGISTRATION_OPEN` = `false`. Delete the secret to reopen sign-ups.
- **Free tier pauses** after about 7 days with no activity. The app keeps working offline; click **Restore** in the dashboard to resume syncing.

## What is stored where
| Where | What | Who can read it |
|---|---|---|
| `vaults` | Finance data, AES-256-GCM encrypted on the phone with the user's data key | Owner's device only (server sees ciphertext) |
| `profiles` | User ID, bcrypt hash of the PIN, wrong-PIN counters, sign-in secret and data key **encrypted with `ESCROW_KEY`** | Only the account function; no client can query this table |
| `auth.users` | Recovery email | Supabase / you |
| Phone | Data and data key; the key is wrapped with the PIN for offline unlock | The phone's user |

Because the server keeps an encrypted recovery copy of each data key, **someone with both the database and `ESCROW_KEY` (that is, you as the project owner) could decrypt users' data.** That is the price of email recovery; tell your friends.
