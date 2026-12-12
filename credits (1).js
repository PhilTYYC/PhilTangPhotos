PORT=3000

# Admin sign-in
ADMIN_EMAIL=you@example.com
ADMIN_PASSWORD=change-me
# Optional: fixed secret so admin sessions survive restarts (any long random string)
SESSION_SECRET=

# Dropbox API (lets the site render folders/thumbnails itself). See README.md.
DROPBOX_APP_KEY=
DROPBOX_APP_SECRET=
DROPBOX_REFRESH_TOKEN=

# Visitor verification email (same Gmail account as the Photo Booth app).
# SMTP_PASS must be a Gmail App Password (Google Account > Security > App passwords), not your normal password.
# If SMTP_PASS is empty, codes are printed to the server console instead (for testing).
SMTP_HOST=smtp.gmail.com
SMTP_PORT=465
SMTP_SECURE=true
SMTP_USER=you@gmail.com
SMTP_PASS=
MAIL_FROM=you@gmail.com
MAIL_FROM_NAME=Phil Tang Photos
