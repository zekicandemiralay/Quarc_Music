# YouTube account cookies (optional)

When YouTube answers "Sign in to confirm you're not a bot", the backend tries,
in order: its normal way, then YouTube's mobile-web client with an anti-bot
(PO) token, and — only if a file is here — a logged-in account. An account also
gets a much higher hourly limit (~2000 videos/hour instead of ~300).

**Use a throwaway Google account, never your own.** yt-dlp's wiki: "By using
your account with yt-dlp, you run the risk of it being banned (temporarily or
permanently)."

## Exporting the cookies (yt-dlp's recommended way)

YouTube "rotates account cookies frequently on open YouTube browser tabs", so
the session must never be opened in a browser again after exporting:

1. Open a new **private / incognito** window and log into YouTube with the
   throwaway account.
2. In the same window and tab, go to `https://www.youtube.com/robots.txt`
   (this must be the only private tab open).
3. Export the `youtube.com` cookies with a cookies.txt extension — yt-dlp's
   FAQ names **"Get cookies.txt LOCALLY"** (Chrome) or **"cookies.txt"**
   (Firefox). Do *not* use the plain "Get cookies.txt" extension: it was
   reported as malware.
4. **Close the private window.**

Save the file as `youtube-cookies.txt` in this folder on the server
(`Quarc_Music/youtube-cookies/youtube-cookies.txt`). Its first line must be
`# Netscape HTTP Cookie File`. Nothing to restart: it's picked up on the next
download. `bash check.sh` shows whether it's found and used.

When it stops working (check.sh shows "account" refusals), export again.

## How much it's used

`YTDLP_COOKIES_MODE` in `.env`:

- `fallback` (default) — only after the normal ways were refused.
- `always` — first, for every download (higher hourly limit for big imports,
  more exposure for the account).
- `off` — never, even if the file is here.

Everything in this folder except this README is git-ignored.
