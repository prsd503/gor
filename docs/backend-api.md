> **Security update:** Sign-in is not app authorization. The staged API resolves
> current staff memberships from Firestore `admins`/`guards`, binds them to a
> verified Firebase email (and a stored UID when present), and scopes regular
> administrators/guards to one canonical society. Only `admins.isMaster === true`
> is global. Token role claims and `ADMIN_UIDS` do not grant access. This code is
> not deployed; the live Firebase pilot remains read-only.

> **Deployment update:** Hostinger is no longer the default API target. See
> [Firebase deployment and quota cutoff](deployment.md) and
> [MacBook testing](macbook-testing.md). `/api/health` and `/api/quota` expose
> diagnostics. A drained API returns 503 with `X-Owl-Drain: 1` and
> `code: "quota-threshold-reached"` (or `quota-monitoring-unavailable`).
> The normal API/Auth/App Check contracts below remain in place.

# Owl Watcher backend API

Backend code lives in `server/`. It is deployed as the `api` Cloud Function and is publicly reachable at the **permanent custom domain `https://api.owlwatcher.tech/api`** (Functions console → `api` → Custom domains). The Function's own URL `https://us-central1-finder-owl.cloudfunctions.net/api` remains a valid direct endpoint (CLI/verification); no automatic failover is configured in `api-env.js`. The frontend is fixed to the domain in `api-env.js`, so a future backend move only requires remapping the domain — never a frontend update. The static frontend stays on GitHub Pages / the Android app. There is no Firebase Hosting deployment.

```
server/index.js               Express app and all routes
server/lib/version-policy.js  App-version validation/comparison
server/lib/auth.js            Firebase ID token + backend JWT verification
server/lib/security.js        CORS allow-list and App Check enforcement
```

## Setup

```sh
npm ci
cp .env.example .env      # then fill in JWT_SECRET and credentials
node server/index.js
```

`JWT_SECRET` is now **required** and must be at least 32 characters. Generate one:

```sh
node -e "console.log(require('crypto').randomBytes(48).toString('hex'))"
```

The server refuses to start without it. The old `'your-super-secure-secret-key'` fallback is gone.

## Bugs fixed relative to the previous server

### 1. Admin writes always returned 403

`app.js` `authenticatedFetch()` sends a **Firebase ID token**:

```js
headers['Authorization'] = `Bearer ${idToken}`;
```

The old `verifyAuthToken` verified it with `jwt.verify(token, JWT_SECRET)`. Google signs ID tokens, so this always threw and every admin write (guards, vehicles, notices, facilities, bookings, ads, limits) failed with `403`.

`server/lib/auth.js` now inspects the token issuer and routes it correctly:

- Firebase ID token → `getAuth().verifyIdToken(token, true)` (also checks revocation)
- Backend JWT from `/api/auth/token` → `jwt.verify(token, JWT_SECRET)`

### 2. Any short string authenticated as a user

```js
// REMOVED
if (token === "owl-watcher-session-token" || token.length < 50) { ... next(); }
```

`Authorization: Bearer x` used to grant write access to guards, notices, and config. Removed entirely; no frontend code used that path.

### 3. Origin was treated as authentication

The old middleware called `next()` whenever `Origin` matched, so App Check was never verified. `Origin` is a client-controlled header — any script can send `Origin: https://localhost`.

Origin is now used **only for CORS**. App Check is verified cryptographically. Matching also became exact instead of `startsWith`/`includes`, which previously allowed `https://localhost.evil.com` and `https://ngrok-free.dev.attacker.com`.

### 4. Missing routes

Added handlers the frontend already calls: `GET /api/societies/:id`, `PATCH /api/societies/:id/limits`, `PATCH /api/societies/:id/flats`, `PATCH /api/ads/:adKey`, and `GET /api/admins/verify-society`.

### 5. Other hardening

- Society-scoped writes require an active Firestore `admins` membership; guards are limited to their society and cannot use admin mutations; global settings/code issuance require `admins.isMaster === true`.
- Vehicle enrollment remains guest/resident-facing, but server transactions enforce canonical society, flat membership, device/flat locks, duplicate plates and configured limits. Public vehicle/contest lookups query by plate, flat, or device rather than bulk-reading a society collection. Public plate searches return only plate/flat; resident details require an exact device-to-flat match, while unbound legacy records return slot counts only. Device IDs are spoofable and are not strong residency proof.
- Contest spin eligibility, single-use attempts and winner claims are checked server-side in transactions against the registered device/flat; the client sends the existing device ID and contest identifier.
- Sensitive API responses use explicit projections; Firestore Rules deny direct client reads/writes except narrow compatibility gets.
- Body size limits, stricter auth-endpoint rate limits, and a JSON error handler.

## App Check rollout

`APP_CHECK_MODE` controls enforcement:

| Mode | Behaviour |
| --- | --- |
| `off` | Ignore App Check tokens (local development) |
| `monitor` | Verify when present, log failures, allow the request (**default**) |
| `enforce` | Require a valid token; return `401` when missing or invalid |

Deploy with `monitor` first, confirm `[app-check] Verification failed` stops appearing in logs, then switch to `enforce`. This avoids locking out users while native attestation is still being fixed.

## App version endpoint

```
GET /api/app-version
GET /api/app-version?platform=android&version=2.7.0
```

Reads `app_config/appVersion` using the **Admin SDK**, which bypasses Firestore rules *and* App Check enforcement. The update popup therefore works even while native attestation is broken.

Response for the query form:

```json
{
  "platform": "android",
  "installedVersion": "2.7.0",
  "configured": true,
  "minimumVersion": "2.8.0",
  "storeUrl": "https://play.google.com/store/apps/details?id=io.github.prsd503.owl",
  "updateAvailable": true,
  "message": "A newer version is available."
}
```

Without query parameters it returns the full normalized policy. Invalid platform blocks are dropped individually, so the current `ios.storeUrl: "www"` reports `configured: false` for iOS without hiding Android.

`update-popup.js` now calls this endpoint first and falls back to the direct Firestore read if the API is unreachable, so the popup keeps working during an API outage.

## Bulk vehicle import (admin portal)

```
POST /api/vehicles/import      (admin token, society-scoped)
{ "society": "Aangan", "rows": [{ "vehicleNumber", "flatNumber", "residentType", "mobileNumber", "vehicleType" }] }
```

Validates the whole file first, then writes in batches of 400. Existing plates
are updated only when a field actually changes; identical rows and repeated
plates in the same file are counted as `repeat`; rows with an unknown flat, a
missing plate, a bad resident type/mobile, or a device-linked vehicle asked to
change flat are counted as `rejected` with a reason. The response is the report
the admin portal renders: `{ total, added, updated, repeat, rejected, changes[], errors[] }`.
Up to 2000 rows per request.

Added and updated vehicles store `flatLower` (the flat name, trimmed and in
lower case), the key the flat lookups query by. Imports did not write it
before, so a society whose vehicles were imported after its last
`migrate-society` run needs one more run (see "Resident vehicle entry" below).

## Sign-in eligibility (public)

```
POST /api/auth/staff-role   { "email": "name@example.com" }
→ { "success": true, "role": "admin" | "master" | "guard" | null }
```

Answers which staff role an address holds, so the admin and guard sign-in pages
can refuse a stranger **before** Firebase creates a session. Rules:

- Reads Firestore `admins` then `guards`; disabled / inactive records never count,
  and an address with ambiguous legacy admin records returns `null`.
- An email is never both an admin and a guard (`POST /api/guards` refuses an
  admin's email), so the first record found decides. Each lookup reads
  `admins/{email}`, then `guards/{email}` (the lowercase email as the document
  ID): one read for an admin, two for a guard. Only when neither exists does it
  look for older records saved under another key (the email as first typed, in
  mixed case), through an index of such records. The index is built from one
  read of each collection and reused until the API writes to that collection
  or 10 minutes pass. So only an email that is neither (a stranger, a typo)
  can cause a collection read. The same lookup backs the membership check on
  every staff request (see "Guard portal" below for what that costs).
- `null` is also the answer for an unknown address and for an internal failure,
  so the response cannot be used to tell "no account" from "lookup broke".
- Rate-limited by the sign-in limiter (30 per 15 min per IP), `Cache-Control:
  no-store`, and it grants nothing: `GET /api/admins` and `GET /api/guards` still
  require a token, and the ID-token membership check after sign-in remains the
  real gate.

The pages use it as a pre-check only. Admin: `null` → *"This email is not
registered as a society admin…"*, `guard` → *"This email is registered as a
guard, not a society admin…"*. Guard: `null` → *"This email is not registered as
a security guard…"*, `admin`/`master` → *"This email is registered as a society
admin, not a guard…"*. A failed lookup says so instead of claiming the email is
invalid, and a post-sign-in membership failure still signs the user out with the
same message.

## Forgot password (public)

*Forgot password?* on the admin and guard sign-in pages emails a 6-digit code
(it replaced Firebase's reset link; the old `POST /api/auth/forgot-password`
route is gone). Setup, storage and deletion are described in
[the password reset guide](password-reset.md).

```
POST /api/auth/password-reset/request   { "email": "...", "portal": "admin" | "guard" }
→ 200 { "success": true, "challenge": "<signed>", "expiresInSeconds": 120, "resendInSeconds": 30 }
POST /api/auth/password-reset/verify    { "challenge": "...", "otp": "123456" }
→ 200 { "success": true, "resetToken": "<signed>", "expiresInSeconds": 600 }
POST /api/auth/password-reset/complete  { "resetToken": "...", "password": "8 to 128 characters" }
→ 200 { "success": true }
POST /api/auth/password-reset/cancel    { "challenge": "..." }
→ 200 { "success": true, "deleted": true | false }
```

- **request** looks the address up exactly as the sign-in check does. With no
  active staff record it answers `404 email-not-registered` "No such email id
  exists.", and creates and sends nothing. Other answers: `409 wrong-portal`
  (an admin on the guard page or the reverse, with `role`), `404
  no-sign-in-account` (no Firebase user), `403 account-disabled`, `429
  otp-recently-sent` (within 30 s, with `retryAfterSeconds`), `503
  reset-email-not-configured` (no SMTP mailbox) and `503 otp-email-failed` (the
  code is removed again). The code is saved on the staff record as
  `passwordResetOtp { codeHash, challengeId, sentAt, expiresAt, attempts }`; only
  an HMAC of the code is stored. A new code replaces the previous one.
- **verify**: a matching, unexpired code is deleted at once and exchanged for a
  `resetToken`. Otherwise: `400 otp-invalid` with `attemptsLeft`, `429
  otp-too-many-attempts` (the 5th wrong code deletes it), `410 otp-expired`
  (deleted), `410 otp-replaced` (used, cancelled or superseded), or `400
  reset-session-invalid`.
- **complete** sets the password with the Admin SDK, marks the email verified
  and revokes the account's refresh tokens, which also makes the token single-use
  (`410 reset-session-used`). Short passwords get `400 weak-password`. It needs
  the runtime account to hold **Firebase Authentication Admin**; without it the
  answer is `503 reset-unavailable` and the log names the role.
- **cancel** deletes the code that this challenge created, never a newer one.
  The dialog calls it when its countdown ends and when it is closed.
- Every request first deletes expired codes in `admins` and `guards` (one read
  per collection when there are none). The membership check deletes an expired
  code on the record of whoever signs in.
- The signed `challenge` and `resetToken` use their own key and audience, so
  they are never accepted as API session tokens. All four routes share the
  sign-in rate limiter (30 per 15 min per IP) and send `Cache-Control: no-store`.
- `/api/health` reports `passwordResetEmail: true | false` (whether a mailbox
  is configured).

## Guard portal (guard.html)

```
GET /api/guards?email=<own email>     (guard token)  → [{ id, email, name, name_lower, phone, society, societyId }]
GET /api/guards?societyId=<id>        (staff token)  → the society's guards, same shape
PATCH /api/societies/:societyId/active-guard  { activeGuardName, activeGuardPhone }
GET /api/vehicles?societyId=<id>&vehicleNumber=<plate>
POST /api/guards  { society, email, name, phone }   (admin token, admin portal)
  → 409 { code: "email-is-admin" } when an admin record uses that email
```

`POST /api/guards` refuses an email that any admin record uses (active or not,
including older mixed-case records), because the membership check stops at the
first record it finds. The admin portal shows the server's message instead of
"Guard saved successfully!".

- After signing in, the page asks only for the guard's own record. The server
  answers it from the record its membership check has just read, so it costs
  no extra reads. Before, it read the society by name (every society) and the
  society's whole guard list.
- Every entry carries `societyId`, and the page names the society by id in
  later requests: an id is one document read, a display name means searching
  every society. Older servers without `societyId` still work; the page then
  falls back to the name.
- The guard list behind **Start your shift** is fetched when that card is first
  opened (once per sign-in), not at every sign-in.
- Membership checks reuse the answer "this email has no admin record" for up to
  a minute and the older-keyed record index for up to 10 minutes (see "Sign-in
  eligibility"). A found record is still re-read every 5 seconds, so disabling
  or deleting a staff record takes effect as quickly as before.
- A staff record added through the portals counts at once. Records added by
  hand in the Firebase console can take a little longer, when the lowercase
  email is the document ID: a guard up to 5 seconds, an admin up to a minute.
  Under any other document ID, either can take up to 10 minutes.

## Home page and society screen (index.html)

```
GET /api/config                                    team phone
GET /api/ads/global                                ads on the search screen
GET /api/societies/verify?name=<typed name>        → { id, name, flatList, ... } or 404
GET /api/societies/<id>/active-guard               guard on duty
GET /api/ads/local/<id>                            the society's ads
GET /api/notices/<id>                              today's notice, or 404 when there is none
GET /api/vehicles?societyId=<id>&vehicleNumber=<plate>
```

- Opening the page asks only for `/config` and `/ads/global` (the screen for a
  saved session skips `/ads/global`). `/config` is asked by `team-contact.js`,
  and not at all within ten minutes of this device's last answer (see
  [Team WhatsApp number](#team-whatsapp-number-contact-link)).
- The page keeps the `id` that `/societies/verify` returns (`savedSocietyId`;
  the name stays in `savedSocietyName`) and names the society by it in every
  later request, so each one reads that one document. `facility.html` reads the
  same key, and the notice link carries the id. `entry.html` shows its
  `societyId` parameter as the society's name, so that link still gets the name;
  the page then finds the id in the saved session (see below).
- Every route still accepts a display name or alias: older copies of the page
  (the Android app until it is rebuilt, a session saved by the old page) and
  `entry.html` send names. A name no longer costs a read of every society on
  each request: the server keeps an index of names to ids, built from one read
  of `societies` and reused for an hour, and then reads the society by id. A
  name it does not know (a society added or renamed by hand in the Firebase
  console) rebuilds the index at most once a minute, so such a society can be
  searched for within a minute, as before.
- A failed guard request is not sent again by name.
- `/ads/local/<id>` looks for the society's ads document in the order it always
  did: the lower-case identifier as a document id, then a document whose id
  matches it ignoring case (documents written by `greet.html` keep the display
  casing, such as `ads/Aangan`), then the society's other names, so a document
  keyed by its name is found from its id as well.

How fresh each answer is (all on top of the browser's own cache, where set):

| Answer | Server keeps it | Browser keeps it |
| --- | --- | --- |
| Team phone (`/config`) | 10 min; the master portal's change shows at once on the server that saved it | 60 s; `team-contact.js` also reuses the device's last answer for 10 min (the device that saved a change switches at once) |
| Search-screen ads (`/ads/global`, edited only in the console) | 5 min | 5 min |
| App version policy (`/app-version`) | 10 min | 10 min |
| Society, guard on duty, a society's notice and ads document | 1 min; the API's own writes show at once | not cached (ads: 5 min) |
| "This society has no ads document", the index of ad document ids for an id it does not know | 10 min (a new ads document can take that long to appear) | |
| "No notice under an older name or field" (only made by hand in the console) | 1 hour, or until the API writes a notice | |

"The API's own writes show at once" holds on the server that made the write;
with a second server running, that one catches up within the times above.

## Team WhatsApp number (Contact link)

```
GET  /api/config     anyone        → { teamPhone }   (Firestore configs/owlwatcher.teamPhone)
POST /api/config     master only   { teamPhone } → { success: true }
```

The menu's **Contact** link on `index.html`, `admin.html`, `guard.html`,
`notice.html` and `studio.html` carries `data-team-contact`, and each of those
pages loads `team-contact.js` after `api-config.js`. That script:

- points the link at `https://wa.me/<teamPhone>` as digits with the country code
  (`+91 75671 84961` → `917567184961`; a 10-digit number gets `91`, a leading
  `0` or `00` is dropped). A value WhatsApp cannot use (under 10 or over 15
  digits) is ignored, and any `?text=` on the link is kept;
- saves the last answer in `localStorage` (`owl:teamPhone`, with its time) and
  shows it as soon as a page opens. Within ten minutes of that answer it does
  not ask at all; otherwise it asks `/config` once;
- shares that answer through `window.OwTeamContact`. `index.html` (the ad links)
  and `admin-logic.js` (the master's *Team WhatsApp phone* box, the ad-approval
  message) use it rather than asking again, so a page makes at most one
  `/config` request;
- makes a tap that comes before the device's very first answer wait for it (up
  to four seconds, `aria-busy` on the link meanwhile), then follows the link.
  Opening it in a new tab (Ctrl/⌘-click) is left to the browser;
- keeps the built-in `919033406816` in the markup, used only when the API has
  never answered on that device and does not answer now (offline or stopped).

Saving in the master's box first checks that the number is usable on WhatsApp,
reports a refused save with the server's reason, and on success switches the
Contact link and the device's saved copy to the new number at once. Other
devices follow within the times in the table above.

`studio.html` used to read a Firestore document `settings/contact` itself with a
placeholder Firebase configuration, which never worked; that code and the two
Firebase SDK scripts it loaded are gone. The `settings/contact` rule in
`firestore.rules` is unchanged. The bouquet, contest and deletion pages already
read `/config` themselves and are unchanged.

## Resident vehicle entry (entry.html)

```
GET  /api/societies/verify?name=<id or name>       the society's flats and vehicle limits
GET  /api/societies/<id or name>/admin-contact     the admin's WhatsApp number
GET  /api/vehicles?society=<id>&flatNumber=…&deviceId=…   the society's vehicles of that flat
GET  /api/vehicles?society=<id>&vehicleNumber=…    duplicate check, one per plate
POST /api/vehicles        { societyId, societyName, flatNumber, residentType, mobileNumber, deviceId, vehicles }
```

The page needs one society: its flat list and its vehicle limits. It used to
ask for `GET /api/societies`, the list of every society (a read of each one),
and pick its own out of it. It now asks `/societies/verify` for that one
society: by the id the society screen saved (`savedSocietyId`, used only when
`savedSocietyName` is the society the page shows), else by the name in its
`?societyId=` link. By id that is one document read; the answer is public, so
no sign-in token is fetched for it, and the browser may reuse it for a minute
(the page reloads after a successful entry). Every later request names the
society by the id in that answer. The page still shows the name, and the
WhatsApp messages still say it. The vehicle record stores the society's own id
and name whichever one the request used.

`GET /api/societies` is no longer used by the website. It stays for older
copies of the page, such as one inside the Android app until it is rebuilt.

Choosing a flat asks for that society's vehicles of the flat only
(`societyId == id` and `flatLower == flat`), plus this device's link. It used
to ask every society for the flat number and drop the others' vehicles
afterwards. The registration's own check and the admin portal's flat search
are narrowed the same way. A society not yet migrated still runs its
older-record query as well, since records without `societyId` cannot be found
any other way. Vehicles have carried `flatLower` since it was introduced,
except bulk-imported ones: an import now writes it, and `migrate-society`
fills in a missing value and corrects an out-of-date one. Run it once more for
a society whose vehicles were imported after its last run, or the page cannot
count them against the flat's allowance.

This is a public write: the resident page does not require a bearer token. When
the host page does have a Firebase session it installs `window.OWL_GET_ID_TOKEN`
and the page exchanges that ID token at `POST /api/auth/token` for the API JWT.
Without such a provider the page skips the exchange entirely instead of
requesting a token that can only answer `400 Firebase ID token is required`.

`vehicles` accepts every shape a client may send. The parser used to read only
`vehicle.vehicleNumber`, so bare strings and `plate` / `vehicle_no` keys were
silently discarded and the caller got `400 At least one vehicle number is
required` while the resident had typed one:

| Payload | Meaning |
| --- | --- |
| `[{ vehicleNumber, vehicleType }]` | canonical |
| `["GJ01AB1234", …]` | array of plates |
| `[{ plate \| vehicle_no \| number \| regNumber, type }]` | aliased keys |
| `{ vehicleNumber, vehicleType }` | single object instead of an array |
| `'["GJ01AB1234"]'` or `"GJ01AB1234,GJ01CD5678"` | JSON / comma-separated string |
| `vehicleNumber` on the body | no `vehicles` field at all |

Duplicates inside one request collapse to one entry; a plate that is not exactly
10 letters/digits is rejected naming the rule. A JSON body labelled
`text/plain` is accepted, because that is what a browser sends once a page loses
its `Content-Type` header — the plate must not be lost over a header.

Two failure codes keep "you forgot the plate" separate from "the plate was never
readable":

| Response | When |
| --- | --- |
| `400 { code: "vehicle-number-required", field: "vehicles" }` | body parsed, no plate in it |
| `400 { code: "unreadable-body" }` | body type is not parsed at all (e.g. `multipart/form-data`), so a typed plate would silently disappear |

The page turns `vehicle-number-required` into a message naming the plate it
actually sent, rather than asking the resident to type a number that is already
on screen.

The page also mirrors the server's allowance defaults (2 two-wheelers, 1
four-wheeler) when a society has never configured limits, so the resident is not
shown a form with no fields; the submit button appears only once a plate is
typed, and a flat with no allowance left says so.

## Flat numbers for the vehicle form (admin portal)

```
GET /api/societies/:societyIdentifier/flats   (admin token, that society or master)
→ { societyId, society, flats[], max2Wheeler, max4Wheeler }
```

`societies/:id/flatList`, de-duplicated and in natural order. The admin add/edit
form uses `flats` as its dropdown; `POST /api/vehicles` still re-validates and
answers `400 Flat is not registered in this society.` for anything else. The
response no longer carries per-flat vehicle counts: they cost three count
queries per flat on every call and no page used them.

**Per-flat allowances.** `PATCH /api/societies/:id/limits` sets
`max2Wheeler` / `max4Wheeler` (0-100). Every vehicle write - admin edits
included - refuses to take a flat past its allowance with
`409 { code: "vehicle-limit-reached", error: "This flat already has N 4-Wheeler(s),
the allowance in <society>. Increase the limit under vehicle allowance limits
first." }`. A society that has never set limits keeps the defaults 1 / 2. An
edit that keeps the same plate on the same flat and type is never blocked by an
already-full flat.

## Notice board (admin login)

```
GET    /api/notices/<id>   → { societyName, date, todayMessage, tomorrowMessage }, or 404 { error, date }
POST   /api/notices/<id>   { todayMessage, tomorrowMessage, forDate }  → { success: true, date }
DELETE /api/notices/<id>   → { success: true, date }
```

- **Nothing runs at midnight.** A society's notice is stored with the day (IST)
  it was saved. Every `GET` compares that day with today in India
  (`effectiveNotice` in `server/lib/notices.js`): one day later, tomorrow's
  notice is answered as today's and tomorrow is empty; two or more days later
  both are empty. `date` in every reply is the server's current day in India.
  The stored document changes only when an admin saves or clears, or the master
  presses *Shift daily notices* (which only makes the stored copies match).
- `POST` and `DELETE` need an admin of that society (or the master). Refusals
  carry `{ error }`, and some a `code`: `400 notice-too-long` (more than 5,000
  characters in either box), `400` "Invalid notice fields.", `401` without a
  valid sign-in, `403` for staff not assigned to the society, `429` from the
  rate limit.
- `forDate` is the day the admin page's boxes hold. If midnight (IST) has
  passed since, the server stores nothing and answers
  `409 { code: 'notice-day-changed', date }`: saving yesterday's boxes as they
  are would show yesterday's "today" notice for another day. Requests without
  `forDate` (older pages) are saved as before; a `date` field, which older pages
  filled with the phone's own date, is accepted and ignored.
- The admin page (`admin-logic.js`) shows the server's reason whenever a save or
  clear is refused, and says when the server could not be reached (a request
  that timed out may still have been saved). The boxes stop at 5,000
  characters. At 12:00 am IST, and when a phone that slept wakes up, untouched
  boxes move on exactly as the notice board does, without a request. Boxes with
  unsaved typing are left alone; saving them after midnight gets the `409`, and
  the page moves the typed notices on a day (tomorrow's into today's) and asks
  the admin to check them and press **Update notices** again.

## Maintenance jobs (master login)

The old scheduled Cloud Run job is gone; the master portal triggers each job on
demand (buttons under *🔧 Scheduled jobs (run on demand)*, visible only to the
master login). Both run across **all societies**, check the quota guard between
chunks, and are idempotent — a timed-out run can be triggered again to continue.

| Route | Who | Purpose |
| --- | --- | --- |
| `POST /api/maintenance/notices` | master | Rewrite each society's stored notice to match the 12am IST rollover. Optional: `GET /api/notices` already answers the moved-on notice |
| `POST /api/maintenance/bookings` | master | Delete facility bookings older than 7 days |

Responses: `{ "success": true, "shifted": N }` and
`{ "success": true, "deleted": N }` respectively. Without a verified identity the
routes answer `401`; verified non-master staff get `403`; a draining quota guard
answers `503`.

## Society spin counts (master login)

```
GET  /api/contest/spinstats?societyName=Aangan      (master token)
POST /api/contest/spinstats/backfill                (master token) { societyName }
```

`POST /api/contest/spin` writes one document per society per **IST** day
(Asia/Kolkata, midnight-to-midnight):

```
spinStats/aangan_ist_2026-11-04 = { date: "2026-11-04", timeZone: "Asia/Kolkata", societyName: "Aangan", spinCount: 1 }
```

The master page's today and month totals count these IST buckets. Contest-day
repeat checks and the daily winning-spin ordinal also reset at midnight IST.
UTC-keyed attempts created by an older deployment remain eligible for winner
claims, and a timestamped legacy attempt in the same IST day blocks a repeat.
When switching an already-running deployment, the new IST ordinal starts at one:
legacy UTC daily aggregates cannot reliably establish how many spins happened
in the current IST day. Plan the cutover at IST midnight to avoid affecting the
winning-spin threshold during a partially completed day.

Documents created before `societyId` was stamped carry only `date`,
`societyName` and the `<societyLowercased>_<date>` document id. Because
`GET …/spinstats` used `where('societyId', '==', id)`, those documents were never
returned and the master page showed *"Society data not found or invalid
response."* The read now tries the indexed query and then scans the collection,
matching on `societyId`, **or** `societyName`, **or** the document id prefix, and
takes the date from the `date` field or the id suffix. For duplicate documents
in the same timezone bucket and date, the largest `spinCount` wins.

Legacy UTC or unmarked daily aggregates are preserved in lifetime totals and
historical date reporting, but **excluded from the IST today, month, and days-recorded totals**:
their individual spin times are not available, so they cannot be split at IST
midnight reliably. The page labels this limitation. Legacy and IST buckets on
the same date are kept separate so the new spins are not lost. All active spin
writers must be updated to use the IST bucket and timezone marker; old writers
will continue to produce legacy aggregates.

```
→ { societyName, totalSpins, totalLifetimeSpins, totalDaySpins,
    totalMonthSpins, daysRecorded, legacyDaysRecorded, documentsMatched, lastSpinDate,
    lastIstSpinDate, lastLegacySpinDate, legacySpins, timeZone, winnerFlat }
```

`backfill` stamps the missing `societyId` onto every matching document (batches
of 400, `merge: true`, safe to repeat) and returns `{ success, society, updated }`.
The master page exposes it as **Repair spin data** next to **Check spins**.

## Bulk delete vehicles (admin portal)

```
POST /api/vehicles/bulk-delete      (admin token, society-scoped)
{ "society": "Aangan", "plates": ["GJ01AB1234", "GJ01CD5678"] }
```

Deletes every listed plate that belongs to the caller's society, in batches of
400 (with per-document fallback), and returns
`{ total… requested, deleted, notFound, skipped, failed, plates[], missing[], errors[] }`.
Plates in another society are never matched. The admin portal reads the first
column of the uploaded CSV (its own template and export format), asks for
confirmation, and lists each plate as deleted / not found / skipped.

## Facility bookings (admin portal)

- `GET /api/bookings?society=<society>` returns `{ id, facilityId, start, end }`
  for the society; the admin portal joins `facilityId` with
  `GET /api/facilities/:society` to show the facility name, date and start/end
  times, sorted soonest first, each with a delete action.
- `POST /api/bookings` rejects a range where the end is not after the start
  (`400 Invalid booking date range`), and bookings may only be made from today
  up to 6 months ahead.
- `DELETE /api/bookings/:id` is limited to admins of that booking's society.
- Bookings older than **7 days** are deleted automatically by the scheduled
  maintenance job; the admin list hides them in the same window so an expired
  booking never appears as active before the clean-up runs.

## Vehicle registry (admin portal)

`GET /api/vehicles?societyName=<society>&vehicleNumber=<plate>` with a staff token
returns the society's matching records (`id`, `vehicleNumber`, `flatNumber`,
`vehicleType`, `residentType`, `mobileNumber`, `deviceId`), which is what the
admin portal renders with its edit/delete actions.

`POST /api/vehicles` with a staff token is the add-or-edit write:

- no `id` → a new document is created;
- `id` → that document is updated, but only if it belongs to the caller's
  society (guards are refused entirely).
- Admin writes accept `2-Wheeler`, `3-Wheeler` and `4-Wheeler` (the resident
  entry flow stays limited to 2/4-wheelers).
- The flat must exist in the society's `flatList`, and a plate that already
  exists in the society is rejected when creating a duplicate.

## Signed-in administrator profile

```
GET /api/admins/me        (staff token required)
```

Returns the caller's own membership resolved from the Firestore `admins` /
`guards` records: `{ email, society, societyId, isMaster }`. Pages that need the
administrator's society (for example the data deletion request, which names it
in the WhatsApp message) or the full-account deletion request use this instead
of trusting a URL parameter. The existing `GET /api/admins/:email` stays
master-or-self only. Both deletion pages also read the Owl Watcher team number
from `GET /api/config` (`configs/owlwatcher.teamPhone`) and keep a built-in
number only as an offline fallback.

The admin portal's **Danger zone** buttons open those pages in a new tab and
store the society it just resolved (origin, society id, email) through
`request-context.js` (localStorage key `owl:requestContext`, cleared on logout).
A newly opened tab does not always have the Firebase session restored when the
page runs, so the page seeds its label and request text from that hand-off and
lets a live `/api/admins/me` answer replace it. A visitor with neither a session
nor a hand-off sees a disabled button, and the society is never taken from a URL.

## Facility calendar admin contact

```
GET /api/societies/:societyIdentifier/admin-contact
```

Public read (the facility calendar and the vehicle-entry page are
guest-facing). It resolves the
society the same way every other route does, then looks in the Firestore
`admins` collection for a record whose `societyId`, `society` or `societyName`
matches that society, and returns only the WhatsApp number:

```json
{ "societyId": "aangan", "society": "Aangan", "phone": "919033406816" }
```

- `phone` is normalised to digits (10–15, using `phone`, `whatsapp`,
  `whatsappNumber` or `mobile`) and is `null` when no active admin stored one;
  the page then shows "Admin contact not available."
- Used by `facility.html` ("Contact Admin via WhatsApp") and `entry.html`
  ("Contact admin on WhatsApp", whose chat text names the chosen flat).
- Records with `disabled: true` / `active: false` are ignored, and a
  society-scoped admin is preferred over a master admin's number.
- Nothing else from `admins` (email, uid, …) leaves the server, so Firestore
  rules can keep denying direct client reads of the collection.

## Login failures in the guard and admin portals

**This is not caused by the backend.** Both portals sign in directly against Firebase:

```js
await signInWithEmailAndPassword(auth, email, pass);
```

That request goes to `identitytoolkit.googleapis.com` and never reaches this server. If **App Check enforcement is enabled for Firebase Authentication**, sign-in requires a valid App Check token — which the device currently cannot produce (`403 App attestation failed`, then DNS failures).

Fix in Firebase Console → **App Check → APIs → Firebase Authentication** → set enforcement to **Unenforced/Monitor**. Keep Firestore enforced if desired. Re-enable Auth enforcement only after attestation works; see [the App Check guide](app-check.md).

For the web portals, also confirm `prsd503.github.io` and `app.owlwatcher.tech` are registered domains for the reCAPTCHA v3 key used in `app.js`.

*Forgot password?* does go through this server (see "Forgot password" above),
so its errors come from the API: for example "No such email id exists." or
"Password reset codes cannot be emailed yet".

## Validation

```sh
npm ci
npm test        # 67 tests
npm run check
```


## Flat numbers and names

When a society has a non-empty flat list, resident and admin vehicle entries must match that list. If the list is empty, residents and admins can type a flat number or name; it is stored on the vehicle record, not added automatically to the society list. Existing device locks, duplicate checks and per-flat allowances still apply. In this mode the API reads the society's vehicle records to compare legacy free-text names case-insensitively; large societies can incur additional Firestore reads. Free-text mode does not independently verify that a resident owns a flat.

In the master admin panel, download the flat CSV template, replace the examples, and upload a single `FlatNumber/Name` column. Quote values containing commas. Uploading replaces only the editor content; select **Save flat numbers** to persist the reviewed list. An empty saved list enables free-text mode. The server accepts at most 1,000 names, each up to 80 characters.


## Society-wide vehicle cap

Master admins can set a society-wide maximum in the admin panel. A blank value removes the cap; zero prevents new registrations. Existing records are not deleted when the cap is lowered, and edits that do not add records remain available. The cap counts all vehicle types and legacy records belonging to the society. Residents, admin entries, and bulk CSV imports share the cap; an import reports rows rejected after the remaining slots are filled. Multi-vehicle resident submissions are all-or-nothing.

`PATCH /api/societies/:societyId/vehicle-cap` requires a master token and accepts `{ "maxTotalVehicles": 100 }`, or `null` for unlimited (integer range 0–1,000,000). The limit is enforced transactionally against the society registry, including concurrent imports and registrations. Because an exact count includes older society-name-only documents, capped registrations and bulk import chunks read society vehicle records, which increases Firestore reads for large societies. Direct Firestore writers outside this API must enforce the same cap or they can bypass it.

## Contest participation and guest winners

The contest page supports registered devices and guests. Configure the exact
`societies/Guest` document with a positive `spintodayNumber` to select that
IST day's winning guest spin ordinal. If the document is missing, guest spins
fail without being counted. Registered spins continue to use their own
society's threshold. Both use the same IST-day statistics described above.

The two answer attempts and successful-answer state are stored only in the
browser/device's localStorage per advertisement. No quiz-answer state is saved
on the server. Clearing storage resets those attempts, and another device or
browser has its own attempt counter. Spin records still exist server-side to
maintain daily counts and prevent duplicate spins.

`POST /api/contest/guest/spin` takes `{deviceId, contestId}`. A transaction
rejects registered devices, increments the guest count only once per device,
contest and IST day, and, for a win, stores a random 9-digit code in
`societies/Guest.uniqueCode`. No separate guest-winner or per-spin code record
is created. A retry can recover that code while it is the latest code; the
page also caches a received code locally. **A newer guest win overwrites the
previous code:** the team can only verify the latest code from Firestore, and
a prior code cannot be recovered from the server. Random codes are checked
against the current code, but historical uniqueness cannot be guaranteed
without retaining a history.

Registered winners use `/api/contest/winner`; a verified claim returns the
Firestore-linked society and flat/name. An optional `recover: true` allows a
repeat request to recover the same verified details after a lost response.
Winners can open WhatsApp using `configs/owlwatcher.teamPhone`, with either
the registered details or guest winning code in the message.

**Security limitations:** client-stored quiz attempts and answers are not
secure against modification, and the device identifier is client-supplied and
spoofable. A winning code is not proof of a person's identity; the team must
apply its own prize-redemption checks.
