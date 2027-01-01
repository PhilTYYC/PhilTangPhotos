// The admins' part of the How to page. Only sent to signed-in admins (GET /api/admin/howto), and never part of the page
// they can edit there, so it can't end up in the visitors' words. When an admin feature changes, change it here too.
// Headings that end in "(Admin)" get an Admin badge.
export const ADMIN_HOWTO = `
<h2>Running the site (Admin)</h2>
<p>Only admins see the topics from here down. Visitors and power users don't. <b>Edit</b> at the top changes the visitors' topics only.</p>
<h3>Open the admin page</h3>
<p>Go to <a href="/admin">philtangphotos.ca/admin</a> and sign in with your email and password. From the site, press the gear at the top right, then <b>Open the admin page</b>. The arrow beside a section's title folds it away. <b>Settings</b> at the bottom is always closed when you arrive, so nothing in it changes by accident.</p>
<h3>What admins can do in the gallery</h3>
<ul>
<li>Open every album, locked ones included, and download anything without using downloads.</li>
<li>See photos without the watermark, and use every Premium feature.</li>
<li>Browse without being counted in the visitors' activity.</li>
</ul>

<h3>Use the older site</h3>
<p>The site as it was before the new screens is still at <a href="/classic">philtangphotos.ca/classic</a>, with the same albums and accounts. Nothing on the new site links to it, but anyone with the address can use it.</p>

<h2>Albums (Admin)</h2>
<h3>Add an album</h3>
<ol>
<li>Under <b>Add a Dropbox link</b>, press <b>Browse…</b> and choose the folder. Folders already used by an album are hidden until you tick <b>Show hidden folders</b>.</li>
<li>Fill in the alias (the name visitors see), date, event type, league, location and city. Event category and teams are optional. Each event type is a tile on the main screen, so pick an existing one where you can. An album without one goes under <b>Other</b>.</li>
<li>For teams, type a name and press Enter, or press one of the suggested teams.</li>
<li>Press <b>Add link</b>.</li>
</ol>
<p>Visitors who asked for emails, and whose events the album falls under, are emailed about 10 minutes later. If you add several albums, they go out together. Deleting the album before then stops its email.</p>
<h3>Change, copy or delete an album</h3>
<p>Use the buttons at the end of its row under <b>Links</b>. The eye opens it on the site. The copy button starts a new album with the same details, so you only pick the folder. Deleting removes the album from the site, never from Dropbox. Editing an album doesn't send emails.</p>
<h3>Find an album in the list</h3>
<p>Use the dropdowns above the columns, or press a column title to sort. <b>Columns</b> chooses what the table shows. Your choices are remembered in that browser.</p>
<h3>Lock an album with a password</h3>
<p>Fill in <b>Album password</b>. Visitors type it once per device. Under <b>Organizations that skip the password</b>, add organizations whose people don't need it. You decide who belongs to an organization in the Visitors table.</p>
<h3>Hide a photo or folder</h3>
<p>Open the album on the site and press the crossed-out eye on the photo or folder. Visitors no longer see it. Press it again to show it. This is the quickest way to take a photo down when someone asks. The file stays in Dropbox.</p>
<h3>Make previews</h3>
<p>This saves watermarked copies in your Dropbox, in a <b>preview</b> folder beside the photos, so the site doesn't have to make them and albums open faster.</p>
<ol>
<li>Press <b>Make previews</b> above the Links table.</li>
<li>Tick folders, or press <b>Select all unprocessed</b>.</li>
<li>Choose how many to do <b>At the same time</b>. You can change it while it runs.</li>
<li>Press <b>Start</b> and keep the page visible.</li>
</ol>
<p>Only missing previews are made, so you can stop and carry on later. <b>Incomplete</b> means some are missing, out of date or left over from a photo that is gone. After adding photos to a finished album, press <b>Re-check all albums</b>.</p>
<h3>Prepare photo search</h3>
<p>This finds the faces and uniforms ahead of time, so <b>Find a person or team</b> is quick, on phones above all.</p>
<ol>
<li>On a computer, press <b>Prepare photo search</b> above the Links table.</li>
<li>Tick albums, or press <b>Select all unprepared</b>, then press <b>Start</b>. Keep the page visible.</li>
<li>To go faster, open the page on more computers, give each one a name, tick the same albums and press <b>Start</b>. Each takes an album nobody else is working on.</li>
</ol>
<p>While it runs you see some of the photos, with a box around each face and a blue one around each player, and the latest faces. Untick <b>Show photos and faces</b> to turn that off on this computer.</p>
<p>You can stop at any time. What was found is kept, and the next run does only the rest. After adding photos, press <b>Re-check all albums</b> and run it again. <b>Faces only</b> means the uniforms are still to be found, or were found in an older way: run it again, which only does the uniforms. To do older faces again as well, tick <b>Also redo faces</b>. Searches keep working meanwhile. <b>Remove</b> beside an album deletes the faces and uniforms kept for it.</p>
<h3>When you add photos to an album</h3>
<p>New photos appear on the site by themselves. Run <b>Make previews</b> and <b>Prepare photo search</b> again for that album.</p>

<h2>Team tags (Admin)</h2>
<h3>Tag one photo</h3>
<p>Open a photo and press <b>+ Tag teams</b>, or press a suggested team. Albums with one or two teams don't need this: every photo has those teams already. Only admins can type a new team. Visitors see the tags but can't change them.</p>
<h3>Tag many photos at once</h3>
<ol>
<li>Open the album and press <b>Select</b>, then press the photos. Hold Shift to select everything between two.</li>
<li>Press <b>Teams…</b> and tick the teams. A team that is only on some of the photos shows how many.</li>
</ol>
<p>Tick <b>Hide tagged</b> above the photos to see only what is left to tag.</p>
<h3>Check or remove tags</h3>
<p><b>Team tags</b> on the admin page lists every tag with who added it. Filter by day, team, album, file or person. Admins can remove any tag, power users only their own. You also set <b>Most teams on one photo</b> there.</p>

<h2>Team logos (Admin)</h2>
<h3>Add logos for a team</h3>
<p>Under <b>Team logos</b> on the admin page, pick the team and press <b>Add logos…</b>. You can choose several files at once, and a team can have as many as you like. Visitors can put them on trading cards. PNG files with a see-through background look best. Press × on a logo to delete it. Under the list, choose how many teams to show per page.</p>
<p>The logos are in your Dropbox, in <b>Logos</b>, with a folder for each team. You can also put PNG, JPEG or WebP files of up to 5 MB there yourself. Give the folder the team's name as it is on the site. The first logo by file name is the one a card starts with. Visitors see changes within about 5 minutes.</p>

<h2>Visitors (Admin)</h2>
<h3>Use the Visitors table</h3>
<p>Search by email, filter by organization, or press a column title to sort. <b>Refresh</b> loads the latest numbers. <b>Unique downloads</b> counts each file once, and <b>Total downloads</b> counts every time.</p>
<h3>Give downloads or access</h3>
<ul>
<li><b>Downloads left:</b> type a new number and press Enter.</li>
<li><b>Premium:</b> unlimited downloads and the Premium features. The watermark stays on what they see on the site.</li>
<li><b>Unlimited:</b> the same, and without the watermark.</li>
<li><b>Subscription until:</b> the same as Unlimited, up to and including that day. Clear the date to end it. A subscription paid through Stripe is cancelled in Stripe.</li>
</ul>
<h3>Switch Premium off and on for a test account</h3>
<p>Put your own test address in the <b>Test Account</b> organization, in the <b>Organizations</b> column. Its <b>Premium</b> box then always works: untick it to see the site as someone without Premium or Unlimited, and tick it to get back what the account had. A paid subscription keeps running and renewing in Stripe meanwhile. Reload the site on the test account to see the change.</p>
<h3>Set downloads before someone signs in</h3>
<p>Under <b>Download allowances</b>, add their email with a number of downloads, or tick <b>Unlimited</b>. The number replaces the free downloads new visitors get. If they have already signed in, they get it straight away.</p>
<h3>Put visitors in an organization</h3>
<p>Type the organization's name in the <b>Organizations</b> column and press Enter. They can then open the locked albums that let that organization in.</p>
<h3>Block someone</h3>
<p>Tick <b>Block</b>. They can't use the site and get no album emails until you untick it.</p>
<h3>See what people do</h3>
<p>Press <b>Activity</b> beside a visitor, or open <b>Recent activity</b> for everyone. Filter by date, email, action, album or file type. The eye shows the photo or video. <b>Searched albums</b> and <b>Filtered albums</b> show what someone looked for and how many albums they found. <b>Chose their events</b> shows the events, categories and teams they picked for the main screen, or <b>None</b> if they skipped it. <b>Download all activity (CSV)</b> gives you the whole list for a spreadsheet.</p>
<p><b>Possible screenshot</b> and <b>Tried to save photo</b> are hints, not proof. Most screenshots can't be detected, on phones above all.</p>
<h3>Read the summary</h3>
<p><b>Summary</b> shows visitors, views, downloads and the most popular albums and files for today, this week, this month and all time.</p>

<h2>Power users and admins (Admin)</h2>
<h3>Add someone</h3>
<ol>
<li>Under <b>Power users and admins</b>, type their email, choose <b>Power user</b> or <b>Admin</b>, and press <b>Add</b>.</li>
<li>Tell them to open the site. They confirm their email with a code, then choose a password.</li>
</ol>
<p>Power users tag teams, find people and see the parts of the admin page you allow. Admins can do everything you can, so add only people you trust fully.</p>
<h3>Choose what power users see</h3>
<p>Tick <b>Power users can see this</b> on a section. For the Visitors table, press <b>Power users</b> above it and tick columns. They can change some of the columns you show, such as Block and Premium. With no columns ticked, they don't see the table. Tick <b>Activity button and table</b> there to share the activity.</p>
<h3>Reset a password or remove someone</h3>
<p><b>Reset password</b> makes them confirm their email and choose a new password. <b>Remove</b> makes them an ordinary visitor again. Their tags stay.</p>
<h3>Change your own password</h3>
<p>Open <b>Settings</b> and use <b>Change password</b>. It changes only the account you are signed in with, and signs it out on other devices.</p>

<h2>Payments (Admin)</h2>
<h3>Charge for downloads</h3>
<ol>
<li>In <b>Settings</b>, under <b>Paid downloads</b>, save your Stripe secret key. The page says whether you are in test or live mode.</li>
<li>Set the packs, their prices and the currency, and how many free downloads new visitors get.</li>
<li>Tick <b>Charge for downloads</b> and press <b>Save paid downloads</b>.</li>
</ol>
<p>The Marketplace page shows these prices by itself. A payment that doesn't come through is looked for again every hour, and every two minutes just after someone starts paying.</p>
<h3>Sell Unlimited subscriptions</h3>
<p>Tick <b>Sell monthly</b>, <b>Sell yearly</b> or both, and set the prices. A new price applies to new subscribers only. While a choice is off nobody can buy it, but people who already have it keep renewing.</p>
<h3>Set rules for an email domain</h3>
<p>Under <b>Email domains</b>, give everyone with a school's or organization's address a number of downloads, or tick <b>Unlimited</b>. This covers downloads only, not the Premium features. A download allowance for one person beats the domain's rule.</p>
<h3>Refund someone</h3>
<p>Do this in Stripe. For a subscription, also cancel it there, or it renews. Downloads already given stay, so lower <b>Downloads left</b> yourself if needed.</p>
<h3>Collect money for organizations</h3>
<p>Under <b>Organizations you support</b>, add a name, website, logo and description, and set the amounts to choose from. They appear in the Marketplace with a button to give money.</p>
<p>The money arrives in your own Stripe account. The totals per organization and the latest donations are listed there, before Stripe's fees. Paying each organization its share is up to you.</p>
<h3>List your partners</h3>
<p>Under <b>Partners</b>, add organizations that support you, with a logo and website. The arrows change the order. The Partners page appears in the bar at the bottom of the site once there is at least one.</p>

<h2>Emails and pages (Admin)</h2>
<h3>Send news</h3>
<ol>
<li>Under <b>News</b>, write a subject and message. Web addresses become links.</li>
<li>Press <b>Send me a test</b> and check it in your inbox.</li>
<li>Press <b>Send to subscribers</b>.</li>
</ol>
<p>Emails go out a few at a time, up to a daily limit, so a long list can take a while. <b>Stop</b> cancels those that haven't gone out. Only people who asked for news get it.</p>
<h3>Edit About me, FAQ and How to</h3>
<p>Open the page from the bar at the bottom of the site (FAQ and How to are tabs of <b>Help</b>) and switch from <b>View</b> to <b>Edit</b> at the top. Write, add pictures, then press <b>Save</b>. In How to, end a heading with <b>(Premium)</b> to give it the badge. The list of topics is made from the headings.</p>
<h3>Change the terms of use</h3>
<p>On the site, press the gear, then <b>Read the terms of use</b>, and edit that page the same way. Tick <b>Visitors must agree before downloading</b> to ask everyone once. When you save a change, you choose whether everyone has to agree again.</p>
<h3>Show your social media</h3>
<p>Fill in <b>Social media</b> in Settings. The accounts appear in the bar at the bottom of the site. Leave one blank to hide it.</p>
<h3>Name file types</h3>
<p><b>File types</b> in Settings gives names to file extensions for the File type filter. Give several extensions the same name to group them.</p>

<h2>Connections and backups (Admin)</h2>
<h3>Check the emails the site sends</h3>
<p><b>Email settings</b> decides how sign-in codes, album emails and news are sent. Press <b>Send a test email</b> if visitors say codes don't arrive. <b>Your inbox</b> is where Help messages and backups go.</p>
<h3>Check the Dropbox connection</h3>
<p>If albums stop loading, open <b>Dropbox for the photos</b> in Settings and press <b>Check again</b>. To connect again, press <b>Connect a different app</b> and follow the steps shown.</p>
<h3>Backups</h3>
<p>The site's data is saved to Dropbox every hour once <b>Hourly backup to Dropbox</b> is connected, and emailed to your inbox every night. Press <b>Back up now</b> or <b>Email a backup now</b> before a big change. Backups hold the site's data, not your photos, which stay in Dropbox. They contain visitors' email addresses, so keep them private.</p>
`.trim();
