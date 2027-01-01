# Phil Tang Photos

A small site that lists friendly aliases for Dropbox shared links, with filters, and shows the
selected album on the right.

- **Viewer** – `http://localhost:3000/`
  Left pane: search, date range (from month to month), and Event type / Event category / League / Team / Location / City dropdowns
  (each dropdown only offers values that still match the other filters, with counts).
  Right pane: the selected Dropbox folder rendered by the site itself — subfolders, thumbnails,
  a full‑screen lightbox (← / → / Esc), video playback and downloads.
- **Admin** – `http://localhost:3000/admin` (email + password from `.env`)
  Add / edit / delete links with alias, date, location, event type and event name.

## Visitor email verification & tracking

Visitors must verify an email before they can see any albums. On first visit a dialog asks for
their email, a 6-digit code is emailed to them (valid 10 minutes, 5 tries), and once verified a
signed cookie keeps them signed in on that device for 180 days. Codes are rate-limited
(one per 45 s per email, 10 per hour per IP).

The server records what each visitor does — opening an album or folder, viewing a photo full-screen,
playing a video, opening or downloading a file — in `data/activity.jsonl`, with a per-visitor
summary in `data/visitors.json`. See it on the admin page under **Visitors** / **Recent activity**,
or export everything as CSV. Browsing while signed in as admin is not tracked.

Email goes out through Gmail SMTP, the same account as the Photo Booth app. Set `SMTP_PASS` in `.env`
to a Gmail **App Password** (Google Account → Security → 2-Step Verification → App passwords).
While `SMTP_PASS` is empty, codes are printed to the server console instead.

## Run it on your PC

```powershell
npm install
npm run dev
```

This runs the Cloudflare Worker locally at http://localhost:8787 with its own test copy of the database
(in `.wrangler/`). Settings come from `.dev.vars` if it exists, otherwise `.env`. First time only, set up the
local database: `npm run db:migrate:local`, then `npx wrangler d1 execute phil-tang-photos --local --file d1-import.sql`
(after `npm run export-data`). The watermark isn't drawn locally; Cloudflare's image service only does that once deployed.

The old Node server (`server.js`, data in `data/`) still runs with `npm run start:node`, but the site now lives on Cloudflare.

## Cloudflare (philtangphotos.ca)

The site is a Cloudflare Worker (`wrangler.jsonc`, code in `src/`):

- **Pages and files** in `public/` are served as static assets. `/admin` serves `admin.html`.
- **`/api/*`** runs `src/index.js`.
- **Data** is in the D1 database `phil-tang-photos`: albums, settings, visitors, activity, download credits, pending codes. The tables are in `migrations/`.
- **Email** (`src/mail.js`) goes out through Cloudflare Email Sending (the `EMAIL` binding; turned on for the domain in the Cloudflare dashboard), with a mail server over TCP sockets (`src/smtp.js`) as the backup when Cloudflare refuses an email. Port 25 is blocked on Cloudflare; use 465. Album alerts and news wait at Cloudflare's daily limit instead of using the backup, which is kept for sign-in codes. `mail_stats` counts how emails went out.
- **Watermark** previews are drawn with the Cloudflare Images binding, using the MV Boli PNGs in `public/wm/`. The free plan includes 5,000 new previews a month; each is cached at the edge. If drawing fails, small grid thumbnails go out plain, but the large viewer image is refused rather than shown without the mark. To change the text, run `npm run watermarks` on Windows and bump `WM_VERSION` in `src/watermark.js`.
- **Secrets** (`ADMIN_EMAIL`, `ADMIN_PASSWORD`, `SESSION_SECRET`, `DROPBOX_*`, `SMTP_*`, `MAIL_FROM*`) are Worker secrets: `npx wrangler secret put NAME`. `SESSION_SECRET` must stay the same as before, or saved passwords can't be decrypted and everyone is signed out.

Deploy a change: `npm run deploy`. Watch logs: `npx wrangler tail`.

## Connecting Dropbox (so the site can render folders itself)

Dropbox's API *can* list a shared link's contents (`files/list_folder` with `shared_link`),
make thumbnails, and download files, but it needs an app token. Plain iframes of dropbox.com
don't work — Dropbox blocks being framed.

1. Go to https://www.dropbox.com/developers/apps → **Create app** → *Scoped access* → *Full Dropbox*.
2. On **Permissions**, tick `files.metadata.read`, `files.content.read`, `sharing.read` → Submit.
3. On **Settings**, copy the **App key** and **App secret** into `.env`.
4. Get a long‑lived refresh token (one time). In a browser, open
   `https://www.dropbox.com/oauth2/authorize?client_id=APP_KEY&response_type=code&token_access_type=offline`,
   approve, copy the code, then run:

   ```powershell
   curl.exe -X POST https://api.dropboxapi.com/oauth2/token -d code=THE_CODE -d grant_type=authorization_code -u APP_KEY:APP_SECRET
   ```

   Put the `refresh_token` from the reply in `DROPBOX_REFRESH_TOKEN`, then restart the server.

The token stays on the server; the browser only ever talks to `/api/dropbox/*`, which only serves
links that are in your list.

**Without API credentials** the viewer falls back to the
[Dropbox Embedder](https://www.dropbox.com/developers/embedder) if only `DROPBOX_APP_KEY` is set
(add your site's domain under the app's *Chooser / Saver / Embedder domains*), or otherwise to an
"Open in Dropbox" button.

## Hosting notes

- Put it behind HTTPS in production; the admin cookie is marked `Secure` when served over HTTPS.
- Keep `SESSION_SECRET` the same everywhere: it signs cookies and encrypts saved passwords.
- Change the default admin password.

## Changing the admin password and email settings

Sign in to `/admin` and open **Settings** at the bottom. It is closed every time the page is opened, so nothing in it is changed by accident.

- **Change admin password**: needs the current password. The new one is stored only as a salted hash in `data/settings.json` and replaces `ADMIN_PASSWORD` from `.env`. Changing it signs the admin page out everywhere else.
- **Email settings**: how to send (Cloudflare with a mail server as backup, or the mail server only), the SMTP server, port, username, App Password and "send from" details used for visitor codes. Saving checks the sign-in right away; **Send a test email** sends one to your inbox, without using the backup, and checks the mail server's sign-in. The password is stored encrypted (with a key derived from `SESSION_SECRET`) and is never shown in the page. Leave the password box blank to keep the current one.

Saved settings override `.env`. To go back to the `.env` values, stop the server, delete `data/settings.json` and start it again. If you change `SESSION_SECRET`, re-enter the email password on the Settings page.

## Email subscriptions: new albums and news

Visitors turn these on with two checkboxes under **Settings** on the start page (`public/new.js`, `src/alerts.js`); admins and power users don't see them. New album emails go by the visitor's events, the same albums as **My picks**. The events are kept on the device, so while the emails are on the server has a copy (one `album_alerts` row per person), which is replaced when they choose other events. With events chosen on two devices, the last change counts, and Settings on the other device says so. An album for "All teams" only reaches people who didn't narrow that event to teams.

- When an album is added, the admin page says how many people will be told. Emails go out about 10 minutes after the last album added (an hour at most), from the two-minute cron, using the album as it is then. Deleting it before that stops the email. Several albums go in one email. Editing an older album sends nothing.
- At most 10 emails per run and 300 a day, to leave room for sign-in codes in the mail account's daily limit; the rest go out later. A failed email is tried three times.
- Every email has a link that turns them all off without signing in. Blocked visitors get none. Turning them on and off shows in Activity.
- **News**: visitors tick *Email me news and announcements*. Admins write and send it under **News** on the admin page (**Send me a test** goes only to their own inbox). It uses the same sending limits; **Stop** cancels what hasn't gone out.

## The start page, /view and /classic
The main page goes through the Worker (`run_worker_first` in `wrangler.jsonc`, `mainPage` in `src/index.js`). Signed-in visitors get the start page (`public/index.html`, `new.js`, `new.css`). Everyone else, search engines too, gets `classic.html`, which introduces the site and confirms the email. `/classic` is the older site, all in one page (`classic.html`, `app.js`), and isn't linked from the new one. `/new` leads to `/`. Older links such as `/#a=…`, and the way back from Stripe, are passed on to `/view` or `/classic` (`ptpForward` in `index.html`).

The start page asks visitors which events they like, and shows those first as large tiles; a tile opens its albums, newest first, and an album opens at `/view#a=…`: the usual album screen without the left pane, with the button bar and breadcrumbs back to the start page pinned at the top (`newUi` in `app.js`, `html.from-new` in `styles.css`). Both screens have a pinned search bar (every word has to match somewhere in the album; "or" gives a choice, commas separate longer terms: `parse` in `new.js`) with a filter panel; what is searched and ticked is kept in the address, so Back finds it again. The picks are kept in the browser (`ptp_new_picks`). The settings icon opens `/#settings` (My events, and links to email subscriptions or the admin page, and the terms of use); Favorites, first in the bar at the bottom, opens `/#saved` (favorites and collections). The bar at the bottom with the pages and social media icons is `new-bar.js`, on the start page and `/view`.

The main screen also has the four latest albums of the visitor's events (of all events when none are chosen), and for Premium visitors **Custom slide show** and **Season recap** (`/view#slideshow`, `/view#recap`: the page `/view#premium` with that window open; others see there what Premium is). The screen of an event has **Find person** and **Slide show** for Premium visitors, (`#eventfind`, `#eventshow`; the album ids go along in sessionStorage): the slide show offers the albums listed there, the search the teams and albums of the visitor's picks or of all of the event. That search uses only photos prepared ahead of time. Searching for a team, or ticking it, offers its tagged photos (`/view#team=…`). Shared collections are asked about once per visit, on whichever page opens first.

## Puzzle

The puzzle button in the photo viewer (every visitor, photos only) turns the preview that is already on screen into a jigsaw puzzle, `public/puzzle.js`: up to 20 pieces on phones and 100 on larger screens, the picture at 75% in the middle and the pieces around it. It runs in the browser only, uses no extra image requests, and keeps the watermark where the preview has it. **Challenge a friend** makes a photo link with `pz` (pieces) and `t` (seconds to beat), which opens the puzzle and waits for Start; the numbers come from the sender's browser, so they can be made up. Opening, finishing and sharing are in the activity log (`/api/puzzle`).

## Trading cards

The card button in the photo viewer (every visitor, photos only) opens `public/card.js`: five styles, upright or sideways, 1500 × 2100 pixels (2.5 × 3.5 inches at 600 per inch). It is designed on the preview and made in the browser from the original, fetched from `/api/dropbox/file` with `edited=card`, so the download rules, the terms of use and the charge are the same as for a download. The words on a card are never sent to the server; they are kept in the tab (sessionStorage) so that buying downloads doesn't lose them. Saved profiles (a player's words and card style) are in the browser too, per visitor, like saved faces (`ptp_card_profiles` in localStorage); iPhones may clear them when the site isn't opened for a week. Opening, saving and sharing are in the activity log (`/api/signal`), without the words.

## Team logos

Admins add logos per team under **Team logos** (`src/logos.js`). The Dropbox folder `/Logos/<team>/` is the only record: each PNG, JPEG or WebP file in it (5 MB at most) is a logo, whoever put it there. Characters a folder can't have become `-`. The admin page shrinks a logo to 1000 pixels and saves it as PNG, which needs `files.content.write`. Visitors get the list from `/api/team-logos` (kept 5 minutes per Worker instance) and the pictures from `/api/team-logos/file`, for the trading cards. The server can so see which team's logo a card loads, but not the other words.

## Prepare photo search

`/prepare` (admins only; the button is next to **Make previews**) finds the faces and uniforms in the albums' photos ahead of time, so a search is quick, on phones above all. The page is `public/prepare.js`, the server part `src/faceprep.js`.

- The admin's browser does the looking, in the same way and with the same workers as a search with **Look closer**, in 2048-pixel copies or, when ticked, the originals. It saves a JPEG of each clear face, up to 150 pixels, in R2 under `faces/`, in packs of up to 40 photos of one folder. `face_packs` and `face_photos` in D1 say which photos they cover.
- Uniforms are kept apart (`uniform_packs`, `uniform_photos`, `uniforms/` in R2), as the colours of what each person wears (`squeeze` in `public/uniforms.js`, undone by `expand` in `public/faces.js`), found as in a search without **Look closer**. A photo that has faces but no uniforms, or the other way round, only gets what is missing. If `describe` in `uniforms.js` changes, raise `UNIFORM_RULE` in `prepare.js`: photos done before that count as not done and are done again. Until then, `uniformDistance` must still be able to compare them, as it must what visitors saved.
- A search downloads the packs and works out what the faces are compared by on the visitor's own device. No such numbers about a face are ever sent or stored. Photos that aren't prepared are searched the old way.
- Packs go only to visitors who may search, with the album's password, and without the faces of hidden photos.
- Several computers can run it at once, with the same albums ticked. Each claims an album first (`face_claims`), and only the one with the claim may save faces there. Stop, finishing the album or closing the page gives it back; a claim also runs out 3 minutes after its computer goes quiet. What is left to do is worked out from the photos saved, not from the claims, so the next computer does only the rest.
- A photo that changes has to be prepared again. **Re-check all albums**, or Start, notices new, changed and deleted photos, and takes out the faces of the last two. Removing an album takes out its faces, unless another album has the folder; so does **Remove** in the list.
- `face_packs.rule` says which version of `isClear` (`public/face-core.js`) chose the faces; raise `FACE_RULE` in `prepare.js` when it changes. **Also redo faces** does the ones with an older rule again; their old faces are used until then.
- A folder inside two albums is only done once. It needs the graphics chip, so an up-to-date Chrome or Edge on a computer.
- Comparing works best in a worker that hasn't looked for faces (less graphics memory), so phones start a new one for it (`fresh` in `faces.js`).

## Make previews

`/previews` (admins only; the button is above the Links table) saves watermarked copies of the photos, 2000 pixels on the longest side, in a folder named `preview` inside each Dropbox folder that has photos. The page is `public/previews.js`, the server part `src/maker.js`. The browser draws the pictures, from a 2048-pixel copy Dropbox makes, so no image transformations are used.

- It uses the app connected under **Dropbox for the photos**, which needs the `files.content.write` permission as well (tick it, then connect again with a new code). The backup app can only see its own folder.
- The list has every album with its subfolders, each with its own checkbox and its own `preview` folder (`Game 1/IMG_1.JPG` → `Game 1/preview/IMG_1.JPG`). A folder inside two albums, such as a game in a club folder that is also an album, is made once and serves both. Pictures that aren't JPEG get `.jpg` added to their name.
- A folder is **Processed** when every photo has a preview, and **Incomplete** when some are missing, older than the photo, or belong to no photo (extra). Start makes only what is missing, and asks before deleting extras. Nothing outside `preview` is ever written or deleted. **Select all unprocessed** ticks every folder with photos still to do, incomplete ones included, but not folders that only have extras.
- Finished albums are remembered (`preview_done` in D1) and not looked at again when the page opens. **Re-check all albums** looks at every one, which is how photos added later to a finished album are noticed; ticking the album and pressing Start checks it too.
- The totals at the top count each folder once: original photos (not videos) and files in the `preview` folders, with the storage they use.
- **At the same time** sets how many photos are worked on together (3 to 50, remembered in the browser, can be changed during a run). When Dropbox asks to slow down, everything waits for as long as it says.
- The page keeps the computer awake while it is visible. After stopping or closing it, Start carries on with what is missing.
- Folders named `preview` or `thumbnails` never show on the site, at any depth, and can't be opened by address.
- Every watermarked size except the smallest grid thumbnail comes from these previews when there is one; otherwise it is made as before. Copies already in R2 are used first. Unlimited visitors get unmarked pictures from the originals as before.

## Premium visitors

Visitors with **Premium** or **Unlimited** ticked in the Visitors table, and admins, get unlimited downloads (`access` in `src/credits.js`), slide shows (any album, Favorites, or a custom mix) and **Edit and download** in the photo viewer. The page part is `public/premium.js`; the server decides who qualifies (`isPremium` in `src/credits.js`).

Only **Unlimited** visitors and admins see previews without the watermark (`isUnmarked`); Premium alone keeps it, in slide shows and the editor too. A domain set to Unlimited covers downloads only: no premium features and no unmarked previews. Unmarked previews are stored separately from the marked ones and don't use an image transformation.

`public/studio.js` adds season recaps, one look on many photos, video clips and frames, phone wallpapers and printable calendars; the editor also straightens, blurs backgrounds and keeps saved looks. Looks and collections (named lists next to Favorites, which every visitor has) are in D1 (`collections`, `collection_items`, `looks`) and in the nightly backup. Favorites is the built-in collection: first in every list of collections, never renamed, deleted or shared, and its files are in `favorites`; no other top-level collection can have its name. A collection can hold sub collections, two levels deep (`parent`). A collection can be shared by email address (`public/share.js`, `/api/shares`, table `collection_shares`): the receiver is asked the next time they open the site and gets a copy if they accept (if they already have a collection with that name, they choose: add what is missing to it, replace what is in it, or keep both), and the sender is told the answer the next time they open it. Anything saved from an original counts as a download of that file, once.

Slide shows have a **Quality** setting (`QUALITY` in `public/premium.js`), kept in the browser: 240p to 4K are Dropbox thumbnail sizes (`asThumb` in `src/index.js`), and Auto starts high and steps down when photos load too slowly. For visitors who get the watermark, a size without a ready-made preview takes one image transformation per photo the first time.

`public/signature.js` keeps the "Phil Tang Photos" text in the bottom right corner on photos edited on the site (the editor and Apply a look): it looks for the text in the browser, and adds it where it is missing or cropped off, painting over what a crop left of it. The text is `public/wm/corner.png`, drawn by `scripts/make-signature.js`. Originals, wallpapers, calendars and video frames are left as they are.

## Subscription Unlimited

While it is valid, a visitor has the same as **Unlimited**: unlimited downloads, premium features and no watermarks. It ends by itself. The code is in `src/subscriptions.js`, the data in the D1 table `subscriptions`.

- **By hand:** set an end date under **Subscription until** in the Visitors table (that day included, Alberta time). Clear it to end it.
- **On the site:** Settings › Paid downloads › **Subscription Unlimited**, monthly and yearly, each with its own checkbox and price, and both off until ticked. Stripe charges it every month or year until the visitor cancels on Stripe's customer page (opened from their "Unlimited downloads" button). After a failed renewal they keep access for 7 days while Stripe retries. To refund someone, also cancel the subscription in Stripe.
- Subscriptions are kept right by the return from paying, the webhook (also add the events `customer.subscription.created`, `.updated` and `.deleted`) and the hourly check. A restricted Stripe key also needs access to Subscriptions and the Customer portal.

## Find a person or team

Admins, power users and visitors with **Premium** or **Unlimited** have a **Find a person or team** button on an open photo (`public/faces.js`), by face or by uniform. By uniform (`public/uniforms.js`) finds the people in each photo and compares the colours of their tops, and of only their clothes, cut out from the mat or grass around them and without skin (`clothes`), with small areas such as trim weighing more than their size (`uniformDistance` in `faces.js`; the slider starts looser with one example than with three); it doesn't read names or numbers. (Weighing a part marked by hand, such as the lettering, was measured and did not help.) Faces are compared in the browser with the libraries in `public/vendor/`; no face data is sent to the server. A search covers the folder that is open, and the folders inside it when that box is ticked; what it found in each photo is remembered until the page is closed, so another search there is quick. A face can be saved to a person (up to 30 people, 8 faces each): those stay in that browser's `localStorage`, per visitor, and **Find person** in an album's toolbar searches with them. Uniforms are saved the same way, per team and event type (up to 50 of those, 12 uniforms each); the teams offered are the album's own, or every team when the album has all of them or none listed. Faces that are blurry, turned far away or not really faces are skipped (`isClear`), and picking or saving one gives a warning. Results can be starred one by one, or ticked and added to Favorites or a collection together. Each search and each saved face is one Activity entry (the photo or album it started from). Only staff can tag the results. Visitors must confirm before searching by a face in a photo, or saving it, that they are that person, or their parent or guardian; the server refuses the search's log entry without it and records it in Activity.

The pictures it compares have no watermark, for everyone who can search: they come straight from Dropbox (`scan` in `/api/dropbox/thumb`), are not shown, stored or counted as views, and use no image transformations. `scan=1` is a copy of about 2,000 pixels that Dropbox makes from the original. With **Look closer** ticked on a computer, `scan=full` sends the original files to staff and Unlimited visitors; Premium alone always gets the copy. They are not charged as downloads; the server only answers the page's own requests for them, not a tab or an image, but someone who knows a browser's developer tools could still keep one.

Up to 25 photos are searched at the same time on a computer, 6 on a phone or tablet. The looking is done by background workers (`public/find-worker.js`, with `face-core.js` and `uniforms.js`): two for faces, as they share the graphics chip, and up to six for uniforms. Browsers that can't do this in a worker look at one photo after the other in the page. `npm run deploy` stamps the workers' address in `faces.js`.

**Per row** above the results sets how large the found photos are: 1–5 across (1–3 on a phone), remembered in the browser. At 1 or 2 across they use the larger preview, with the watermark in it for everyone who gets watermarks.

## How to page

**Marketplace**, above the terms of use in the list, shows what is for sale now: it is drawn from the packs and subscriptions in Settings › Paid downloads (`paintMarket` in `public/app.js`), so there is nothing to write by hand.
Organizations added under Settings › Organizations you support appear there as well, each with a button to give money (`src/support.js`; tables `support_orgs` and `donations`). It is collected in the site's own Stripe account; the totals per organization are on the admin page.
Settings › Partners keeps the list for the **Partners** page (logo, name and website), which is in the album list, below Marketplace, once it has a partner. (The code and database say `sponsor`.)

The **Help** page (`#faq`, or `#help`) has three tabs: FAQ (the questions and answers an admin writes), How to (`#howto`) and Send a message (`#contact`, the form that emails the site owner).

**How to**, the second tab of the Help page, explains every visitor feature; headings that end in `(Premium)` get a Premium badge, and the list of topics is made from the headings. The words come from `src/howto-text.js` until an admin saves the page on the site, and after that from the saved page. Keep it up to date when a visitor feature changes. Admins also see topics about running the site below it, from `src/howto-admin.js`: the server sends those only to signed-in admins (`/api/admin/howto`), and they aren't in what **Edit** opens, so they can't be saved into the visitors' page. Update that file when an admin feature changes.

## Terms of use

**Terms of use** in the site's list (admins see it before visitors do) is a page like About me: edit it there, then tick **Visitors must agree before downloading**. From then on the page is public, and each visitor is asked once, before their next download, purchase or saved edit; the server refuses the original file until they agree (`src/terms.js`). Agreements are kept by email in D1 (`terms_agreed`), so they count on every device; `terms_versions` keeps the exact words of every version. Both are in the backups, and each agreement is in Activity. When saving a change you choose whether everyone is asked again. The first draft is in `src/terms-text.js`; it can't be switched on while it still has an `[ADD …]` part. Admins are never asked.

## Paid downloads

Admin › Settings › **Paid downloads**. It's off until you tick **Charge for downloads**.

- Downloading an original photo or file uses 1 credit. Downloading the same file again is free. Browsing and playing videos stay free.
- **Never pay:** visitors with **Unlimited** ticked in the Visitors list, and anyone whose email ends in a domain on the **Free email domains** list (e.g. `cbe.ab.ca`, subdomains included).
- **Add credits by hand** (e-Transfer, comps, fixes): the **+** beside a visitor's credits. A negative number takes credits away.
- The ledger is the `credits` table in D1, one row per purchase, download or grant.

**Stripe setup**
1. Create a Stripe account. In Developers › API keys, copy the **secret key** (`sk_test_…` while testing) into Settings.
2. Test with card `4242 4242 4242 4242`, any future date and any CVC.
3. Once the site is public, go to Developers › Webhooks and add the address shown in Settings, with event `checkout.session.completed`. Copy its signing secret (`whsec_…`) into Settings. Without the webhook, purchases are still added when the visitor comes back to the site after paying. The webhook covers people who close the tab.
4. To take real money, swap in the `sk_live_…` key and a live webhook secret.
5. The site also asks Stripe for paid orders and adds any it missed (`src/stripe.js`): every 2 minutes while someone who started paying in the last hour has no purchase yet, and every hour for the last 14 days. It skips refunded ones, and doesn't add downloads again if an admin already gave them by hand after the order was started. Settings shows the last webhook and the last check. A restricted key (`rk_…`) needs read access to Checkout Sessions, PaymentIntents and Charges.
6. Optional: a `PUBLIC_URL` Worker variable (e.g. `https://philtangphotos.ca`), if Stripe should send people back to a different address than the one they used.
