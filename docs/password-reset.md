# Forgot password: 6-digit email code

On the **Admin login** and **Guard login** pages, *Forgot password?* emails a
6-digit code instead of Firebase's reset link. The code works for 2 minutes;
a matching code lets the person choose a new password on the same page.

## What staff see

1. They type their login email and tap **Forgot password?**
2. If no active staff record has that email, the page says **"No such email id
   exists."** and nothing is created or sent. An admin's email on the guard page
   (or a guard's on the admin page) is told to use the other portal, as the
   sign-in check already does.
3. Otherwise a code goes to that email, and a dialog shows:
   *"The code is valid for 2 minutes only. After that it stops working and is
   deleted, and you will need to ask for a new code."* A countdown shows the
   time left. **Send a new code** unlocks after 30 seconds, and only the newest
   code works.
4. When the code matches, the dialog asks for a new password (at least 8
   characters, typed twice). After saving: *"Your password has been changed.
   Sign in with your new password."*

Five wrong codes cancel the code. The new password must be saved within 10
minutes of the code matching. Saving it signs that account out everywhere else
and marks its email as verified (the code proved the person reads that inbox).

## What is saved in Firestore

The code is saved on the person's own staff record: `admins/{email}` for
admins and master admins, and `guards/{id}` for guards. It goes in one field,
and the rest of the record is never changed:

| `passwordResetOtp.` | Meaning |
| --- | --- |
| `codeHash` | A keyed hash (HMAC-SHA256) of the code. The six digits themselves are never stored. |
| `challengeId` | A random id that ties the code to the dialog that asked for it |
| `sentAt`, `expiresAt` | When it was sent, and 2 minutes later |
| `attempts` | Wrong codes so far (the 5th cancels the code) |

The hash key is derived from `JWT_SECRET`, so a copy of the database alone
cannot be used to check guesses offline.

### When the code is deleted

Cloud Run runs nothing on a timer, so the field is removed at these moments:

- **The code is used.** It is deleted the moment it matches, so it works once.
- **The 2 minutes end with the page open.** The dialog's countdown deletes it at 0:00.
- **The dialog closes**, or the tab is closed (*Cancel*, Escape, leaving the page).
- **Too many wrong codes**, or a **newer code** is requested (it replaces the old one).
- **Anyone asks for a code.** Every request first deletes expired codes in both collections.
- **That person signs in.** The membership check deletes an expired code left on their record.

An expired code is refused in every case, even if it is still on file. A code
can outlive its 2 minutes on the record only when the phone loses its connection
or the browser is killed while the dialog is open. It is then deleted at the
next of the moments above. Removing it even then, exactly on time, would need
Cloud Tasks, which was left out to keep the setup simple. Firestore TTL policies
cannot do it either: they delete whole documents (here the staff record itself),
and only within about a day.

## Set it up (once)

### 1. A mailbox to send from

Any mailbox that offers SMTP works. The example uses Gmail, e.g. a team
address like `owlwatcherteam@gmail.com`:

1. Sign in to that Google account and turn on **2-Step Verification**
   (Google Account → Security).
2. Open **App passwords** (Google Account → Security → 2-Step Verification →
   App passwords, or <https://myaccount.google.com/apppasswords>), create one
   named "Owl Watcher", and copy the 16 letters. Spaces don't matter.

Add these lines to `server/.env` on the Mac you deploy from. They are listed,
commented out, in `server/.env.firebase.example`:

```sh
SMTP_HOST=smtp.gmail.com
SMTP_PORT=465
SMTP_USER=owlwatcherteam@gmail.com
SMTP_PASS=abcdefghijklmnop          # the app password, never the account password
MAIL_FROM="Owl Watcher <owlwatcherteam@gmail.com>"
```

`SMTP_PORT=587` (STARTTLS) also works, but port 25 is blocked on Google Cloud.
Mail always goes over TLS. With Gmail, `MAIL_FROM` must be the account itself or
one of its verified "Send mail as" addresses.

### 2. Let the API set passwords

The API changes the password with the Firebase Admin SDK, so its runtime
account needs **Firebase Authentication Admin** (`roles/firebaseauth.admin`):

Google Cloud console → IAM & Admin → IAM → `owl-api-runtime@finder-owl.iam.gserviceaccount.com`
→ ✏️ Edit principal → Add another role → **Firebase Authentication Admin** → Save.

or, from a terminal signed in as a project owner:

```sh
gcloud projects add-iam-policy-binding finder-owl \
  --member=serviceAccount:owl-api-runtime@finder-owl.iam.gserviceaccount.com \
  --role=roles/firebaseauth.admin
```

### 3. Deploy and try it

```sh
npm run deploy:full
```

The preflight stops the deploy if the mail settings are half filled in. If they
are missing, it deploys with a warning, and Forgot password then answers
*"Password reset codes cannot be emailed yet"*. After deploying,
`/api/health` shows `"passwordResetEmail": true` when a mailbox is configured.

Then try it: on the Admin login page, type your email → **Forgot password?** →
find the email (check spam the first time) → enter the code → choose a new
password → sign in with it.

## When something goes wrong

| The page says | Cause and fix |
| --- | --- |
| *Password reset codes cannot be emailed yet* | The deployed `server/.env` has no `SMTP_HOST`/`SMTP_USER`/`SMTP_PASS`. Add them and deploy. |
| *The code could not be emailed* | The mailbox refused to send. Cloud Run logs show `[password-reset] Emailing the code … failed: 535` for a wrong app password, or 2-Step Verification turned off. No code is left behind. |
| *Password reset is not available right now* | The logs name the missing **Firebase Authentication Admin** role (step 2). |
| *This email is registered, but its sign-in account has not been created yet* | The staff record exists in Firestore, but Firebase Authentication has no user with that email. Create the user in Firebase console → Authentication. |
| *Password reset by email code is not available on the server yet* | The page is newer than the deployed API. Deploy the API. |
| No email arrives | Check spam, and the sending account's **Sent** folder. |

## Limits and privacy

- **Which emails are registered.** "No such email id exists." tells anyone
  which addresses are staff. That was chosen on purpose, and the sign-in check
  already reveals each address's role. Both share the sign-in rate limit of 30
  requests per 15 minutes per IP address (per server instance).
- **Guessing.** A code allows 5 tries out of a million combinations, lives 2
  minutes, and a new one can be sent only every 30 seconds.
- **One email, one role.** An email that is in both `admins` and `guards` counts
  as an admin, because admins are checked first. Its guard record cannot use
  Forgot password on the guard page.
- **Old links.** Reset links Firebase sent before this change keep working until
  they expire. New ones are no longer sent. The Firebase console's own "Reset
  password" action still sends Firebase's link.
- **Firestore cost** (measured on the API's counters). A code request costs 4
  reads and 1 write for an admin, and 5 reads and 1 write for a guard whose record
  is saved under their email. Checking a code, or closing the dialog, costs 1
  read and 1 write; saving the new password costs 1 read. A guard record saved
  under an automatic id (older records) is found through the same index of such
  records as its sign-in. Saving a code changes the guards collection, so that
  index is rebuilt with one read of the collection.

## API

See [the backend API reference](backend-api.md#forgot-password-public) for the
four routes (`/api/auth/password-reset/request`, `verify`, `complete`, `cancel`).
The code is in `server/lib/password-reset.js`, `server/lib/mailer.js` and
`password-reset.js` (the dialog).
