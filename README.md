> **Firebase API deployment preparation:** see [API-only setup](docs/firebase-api-setup.md)
> and [authorization review](docs/firebase-api-security-review.md). The staged
> [full release](docs/firebase-api-full-release.md) includes a scheduled midnight IST
> notice rollover. Deployment is required for these changes to take effect.

# Owl Watcher

## Backend: Firebase or your MacBook

- **Local test (no Firebase required):** `npm ci && npm run start:local`, then open
  <http://localhost:3000/local-test.html>. Credentials are generated in `.env.local`.
- [MacBook setup and testing guide](docs/macbook-testing.md)
- [GitHub Pages → MacBook HTTPS preview and security checklist](docs/github-pages-macbook.md)
- [Firebase deployment, stopping and starting the API, optional 80% quota guard and failover, and migration guide](docs/deployment.md)
- [Reducing Firebase cost: audit and action plan](docs/firebase-cost-reduction.md) —
  where the free allowance actually goes, and the cheapest fixes first

The 80% quota guard is **off** in production (`QUOTA_ACTION=off`): usage is
watched in the Firebase console instead, and nothing in the app pauses the API.
To take the API offline, stop it in the Google Cloud console (Cloud Run → `api`
→ Scaling) and start it again there; see the deployment guide. Firebase Cloud
Functions requires Blaze, so set a billing budget alert; the optional guard is
not a billing cap. Local JSON test data is independent of Firestore, not an
automatically synchronized replica.

## Optional mobile update popup

Android/iOS builds show a dismissible Firestore-controlled update popup when the
installed version is lower than the configured version. See
[the setup and release checklist](docs/update-popup.md). Users can choose Later and
keep using the app; the ordinary browser website is unaffected.

Native debug/release App Check setup: [docs/app-check.md](docs/app-check.md).

Backend API (version endpoint, auth, App Check enforcement): [docs/backend-api.md](docs/backend-api.md).
The server lives in `server/` and is deployed separately from the static frontend.

Run `npm ci`, `npm test`, and `npm run check` to validate the shared web app.

## Contact link

**Contact** in the menu (home, admin, guard, notice board and GIF studio pages)
opens a WhatsApp chat with the number in Firestore `configs/owlwatcher.teamPhone`,
which the API serves publicly at `GET /api/config`. To change it, edit that field
in the Firebase console, or use the master login's *Team WhatsApp phone* box. Store
the full international number (`917567184961`, or `+91 75671 84961`); a 10-digit
number is taken as Indian and gets `91`.

`team-contact.js` sets the link. Each device keeps the last number it got and
uses it straight away; it asks the API at most once every ten minutes, and the
home and admin pages reuse that same answer. A tap before a device has ever had
an answer waits for it (up to four seconds). The built-in `919033406816` is used
only when the API has never answered on that device and does not answer now.

A change made in the Firebase console can take up to about 20 minutes to reach
every visitor (the API keeps the document for 10 minutes, each device for 10).
A change saved from the master login shows at once on that device. The Android
app carries its own copy of these pages, so it needs a rebuild to pick up this
code (not to pick up a new number).

## E-Bouquet

`bouquet.html` — reachable from the button under Owl Jump on the home page — lets a
visitor pick 6–10 blooms from a set of ten watercolour flowers (up to 10 of any single
variety), nudge the arrangement,
switch the greenery, write a short note and take away or pass on the result as an
animated GIF (*E-Bouquet by Owl Watcher*).

Everything runs in the browser:

| File | Purpose |
| --- | --- |
| `bouquet.html` | page markup + page-specific styles |
| `bouquet-app.js` | picker, arrangement state, GIF export, sharing |
| `bouquet-engine.js` | seeded bouquet/card renderer (canvas 2D) |
| `gif-encoder.js` | dependency-free GIF89a writer (median-cut palette, LZW, delta frames) |
| `assets/flowers/*.png` | sixteen bloom cut-outs (320 px, transparent): ten free, six premium |

### Premium themes and flowers

Midnight Sky and the ten original blooms are free for everyone. Eleven occasion
themes (birthday, anniversary, champion, promotion, wedding, romance, new baby,
farewell, festival vibe, sorry, happy new year) and six premium blooms (dahlia, hydrangea, magnolia, protea,
hellebore, sweet pea) are premium.

A premium selection is **previewable but not shareable**: the rendered card
carries a `PREVIEW` watermark until a code is accepted.

A **9 digit code costs ₹30 and works once** for one bouquet. Owl Watcher staff
create codes to `giftCodes/{code}` in Firestore. Unlocking validates availability
without writing anything. Only pressing **Share GIF** calls redemption: a single
transaction re-reads the code and flips `used` to true, so two simultaneous
share attempts cannot both win, even if both pages previously unlocked.

Every premium theme has its **own backdrop** rather than a recoloured night sky —
confetti and balloons, drifting hearts, a rotating gold sunburst, falling petals,
floating bokeh, concentric ripples, a festival light garland or fireworks. The **moon and the
stars belong to Midnight Sky alone**; premium themes carry neither. Light themes
(Wedding, New Baby, Sorry) switch to dark ink so their titles stay readable.

Premium blooms stay in **full colour** in the picker while locked — the `PREMIUM`
badge is the only lock signal, so people can see exactly what they would buy. Once
a premium bloom is in the bouquet (or a premium theme is chosen), the rendered card
carries a **PREVIEW ribbon across the bloom cluster** as well as the page watermark,
so a crop of the bouquet cannot pass as an unlocked card.

**Unlocking does not spend the code.** Premium opens for the current page only;
nothing is stored in `localStorage` or `sessionStorage`, and no account is required.
After a refresh or reopening, enter the same unused code to unlock again. Keep the
code safe. No existing spent codes are reset by this change.

**Share GIF spends the code before any transfer.** Premium relocks immediately,
and the GIF is shared (or saved by the fallback) only after the server confirms
atomic consumption. A code used elsewhere or disabled since validation cannot
share. Cancellation or a transfer failure after confirmation still spends the
code. Another premium share needs a new unused code and a newly created GIF.
An unavailable server or ambiguous/lost response blocks the transfer; enter the
code again to check whether it is still unused. Ordinary free sharing needs no
server code request and remains reusable. Browsers that lose share-sheet user
activation during server confirmation use the existing download fallback.

Deploy the updated backend **before** publishing the updated page: it requires
`/validate` and the explicit `consumed: true` response from `/redeem`. Reload old
open pages to get the new flow; older cached clients still redeem at unlock.
Merging the code does not deploy the Firebase backend.

| Route | Who | Purpose |
| --- | --- | --- |
| `POST /api/gift-codes/validate` | anyone | read-only check for unlocking; never sets `used` |
| `POST /api/gift-codes/redeem` | anyone | atomically spends the code on Share GIF; returns `consumed: true` |
| `POST /api/gift-codes` | admin | mints a batch of codes |

Buying a code is a WhatsApp chat with the team. The page reads the number from
Firestore (`configs/owlwatcher.teamPhone`, served publicly by `GET /api/config`)
so the team can change it without a redeploy; until that answer arrives, or if
the request fails, the link falls back to the built-in
`wa.me/919033406816`. The menu's Contact links use the same Firestore number
(see [Contact link](#contact-link)). The bouquet itself is never routed through
WhatsApp.

The page offers two plain actions once the GIF is ready — **Download GIF** saves the file
to the device, and **Share GIF** hands it to the OS share sheet (`navigator.share` with
files) so it can go to any app as a real animation. Nothing is uploaded: the GIF is
encoded locally and no third-party service is opened. Where a share sheet is
unavailable, *Share GIF* falls back to a download. A compact
`bouquet.html?b=rose,lily&m=…&f=…` link is still available for anyone who prefers it.


### Public MacBook connection (restricted preview)

`ENV_FILE=.env.macbook npm run start:tunnel-preview` exposes **only health,
public ads and version-policy reads**. It blocks login, private records, searches
and all writes, and does not serve repository files. Do not tunnel the unrestricted
`start:firebase` or development login server as a substitute. Full public
admin/resident/guard use still needs society-level authorization work; see the
[connection guide](docs/github-pages-macbook.md).

**Security compatibility change:** Firebase sign-in alone no longer grants admin.
Use trusted custom admin claims or explicit global staff `ADMIN_UIDS`. Old backend
JWTs without the new authorization-version marker lose admin privileges; authorized
staff must obtain a new session. No production users or claims are changed automatically.

## Bulk vehicle import (admin portal)

Admin → *Bulk vehicle management* accepts a CSV with the columns
`VehicleNumber, FlatNumber/Name, ResidentType, MobileNumber, VehicleType`
(the downloaded template uses this order; a header row in any order also works,
as do quoted fields and CRLF line endings).

Uploads go to `POST /api/vehicles/import` **for the signed-in admin's society**
and are validated before anything is written:

| Outcome | Meaning |
| --- | --- |
| Added | plate was not in this society |
| Updated | plate existed and the row changes one of its details |
| Duplicates skipped | identical to what is stored, or the same plate twice in the file |
| Rejected | missing plate/flat, unknown flat, bad resident type, bad mobile, or a device-linked vehicle asked to move flat |

The page lists every row with its outcome, so the admin sees exactly what
changed and what was ignored. Re-uploading the same file changes nothing.

*Bulk delete from CSV* and *Export all data* are master-login only; the import
and template buttons stay available to every society admin. The delete flow
reads the first column of the same file format, asks for confirmation, and
posts the plates to `POST /api/vehicles/bulk-delete`. It then reports each plate
as deleted, not found, or skipped, so a typo in the file is visible instead of
silently ignored.



## Master login controls

The master account additionally sees *Bulk delete*, *Export all data*, the
vehicle allowance limits (`max2Wheeler` / `max4Wheeler` per flat), the flat
number list, and the per-society spin counts.

* **Allowances** apply to every vehicle write, admin edits included. A flat at
  its limit is refused with a message naming the allowance; raise the limit to
  admit more. Societies that never set a limit keep 1 car / 2 bikes.
* **Flat numbers** assigned under *🏠 Flat numbers* feed the add/edit vehicle
  dropdown, so a vehicle can only be attached to a registered flat.
* **Spin counts** sum the per-day `spinStats` documents: lifetime, today and
  this month, plus the latest winner flat.
* **Maintenance jobs** — master-only on-demand buttons (*🔧 Scheduled jobs*)
  run the 12am IST notice rollover and the 7-day expired-booking cleanup
  (`POST /api/maintenance/notices`, `POST /api/maintenance/bookings`) across all
  societies. There is **no scheduled Cloud Run job**: nothing runs on a timer,
  and both jobs are safe to repeat. Firebase Hosting is not deployed either —
  the site stays on GitHub Pages / the Android app, and the API is reachable
  only at the Cloud Function URL.
