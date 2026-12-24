# Quarc Music

A self-hosted music player for your local network. Stream your music library, download from YouTube, manage users, and listen offline from any device.

**Features:**
- Personalized Home page with Daily Mixes, recently played songs, and listening stats
- Stream from your local music library or download any song from YouTube
- Smart Shuffle — weighted by play count, artist-interleaved so you never hear the same artist twice in a row
- Admin-curated Collections visible to all users
- Per-user Liked Songs and custom playlists — like or add to playlist directly from the player bar
- Listening stats: play counts, streaks, weekly listening time
- Full offline support — download playlists and collections; newly added songs auto-download
- Expanded player view — tap the player bar for a full-screen now-playing screen with swipe-to-close
- Android APK — native app with background playback, lock screen controls (prev/play/next), and in-app updates — download from [Releases](https://github.com/zekicandemiralay/Quarc_Music/releases/latest)
- Desktop app — native installers for Windows, macOS, and Linux built with Tauri — download from [Releases](https://github.com/zekicandemiralay/Quarc_Music/releases/latest)
- PWA — add to your home screen on iOS/Android for a native-app experience in the browser
- Spotify import — upload an Exportify ZIP/CSV and all your playlists are downloaded automatically
- YouTube Music import — upload a Google Takeout export and playlists are downloaded by exact video ID (no searching, perfect matches)

---

## Part 1 — Server Setup

For the person who owns and runs the server.

### Requirements

- [Docker](https://docs.docker.com/get-docker/) and Docker Compose  
- A machine that stays on, running [Tailscale](https://tailscale.com)
- Tailscale HTTPS Certificates enabled in the admin console
- The shared login service, quarc-auth (see Step 2)

That's it. Node.js, nginx, ffmpeg, yt-dlp — everything else runs inside containers.

---

### Step 1 — Clone the repository

```bash
git clone https://github.com/zekicandemiralay/Quarc_Music.git
cd Quarc_Music
```

---

### Step 2 — Configure your environment

```bash
cp .env.example .env
```

Open `.env` and fill in:

```env
# Where your music files are stored on the host machine
# Windows example: MUSIC_DIR=C:/Users/YourName/Music
# Linux example:   MUSIC_DIR=/home/yourname/music
MUSIC_DIR=/path/to/your/music
```

`JWT_SECRET` is required — the server will not start without it. The rest of the values have working defaults.

#### Shared login (required)

Sign-in is shared between the Quarc apps and handled by a separate service, **quarc-auth** (the `auth/` folder of the [Quarc_Store](https://github.com/zekicandemiralay/Quarc_Store) repository). Quarc Music talks to it over a Docker network that this project does not create, so both have to exist first:

```bash
docker network create quarcnet-shared
```

Then deploy quarc-auth by following its own instructions. Its `.env` and this one must hold the **same** `JWT_SECRET`, and user accounts and passwords live there.

---

### Step 3 — Start the server

```bash
bash deploy.sh
```

nginx serves the Tailscale certificate from `/var/lib/tailscale/certs/`.

Sign in with your quarc-auth admin account. (The backend logs may print an auto-generated admin password on first start; sign-in goes through quarc-auth, so it is not used.)

---

### Step 4 — Access the app

```
https://quarcnet0.tail84500c.ts.net:4000
```

The app uses a trusted Tailscale certificate — no browser warnings, no certificate installation required on any device.

---

### Step 5 — Add your music

1. Log in with your quarc-auth admin account
2. Go to **Library** and click **Scan Library** to index your music folder
3. To add more music later, just drop files into your `MUSIC_DIR` folder and scan again

You can also download individual songs from YouTube: go to **YouTube** in the sidebar, search for a song, and click Download.

---

### Step 6 — Seed default collections (optional)

This downloads 15 curated collections (180+ songs) from YouTube and makes them visible to all users:

> Dinner Jazz · Morning Acoustic · Lo-fi Chill · Classical Focus · Workout Pump · Evening R&B · Blues Classics · Bossa Nova · Soul & Motown · Indie Folk · Electronic & House · 80s Classics · 90s Alternative · Hip Hop Classics · Ambient & Sleep

```bash
docker compose exec backend npm run seed
```

The script is **safe to re-run** — songs and collections that already exist are skipped automatically. It downloads songs one at a time with a short pause between each, so **expect it to take 30–60 minutes** for the full set. Internet access is required during seeding.

After seeding, all users will see the collections in the sidebar and on the Home page. As an admin you can edit, add to, or delete any collection from **Admin → Collections**.

---

### Step 7 — Create user accounts

1. Go to **Admin** in the sidebar
2. Click **New User**, enter a username and password
3. Share `https://quarcnet0.tail84500c.ts.net:4000` and their credentials with them
4. Direct them to **README_Users.md** — they just need Tailscale and a browser (or the Android APK / desktop app)

---

### Managing Collections (admin)

Collections are curated playlists that appear for all users on the Home page and sidebar. You manage them from **Admin → Collections**.

**Create a collection:**
1. Click **New Collection**, enter a name, description, and pick a colour
2. Open the collection and use the **Library** button to add songs from your existing library, or the **YouTube** button to search for and download a new song directly into the collection

**Edit or delete:** Click the collection name to expand it, then use the edit form or the Delete button.

---

### Updating

```bash
git pull
bash deploy.sh
```

The database is stored in a Docker volume and survives rebuilds.

### Upgrading from 1.0.90 or earlier

Before running `deploy.sh`:

- **`JWT_SECRET` must be set in `.env`** (the value quarc-auth uses). There is no default any more: without it every `docker compose` command fails, including the ones `autoheal.sh` runs.
- If other Quarc apps on **another** tailnet host call this server from the browser, set `TAILNET_DOMAIN` (see [Configuration reference](#configuration-reference)).
- Run `git pull` first and `bash deploy.sh` second, so that the new deploy script is the one that runs.

The VPN container moves to its pinned image the next time it is recreated. To do that straight away: `docker compose pull gluetun && docker compose up -d gluetun`.

---

### Backups

```bash
bash backup.sh                              # writes ./backup_<date>/music.db
bash restore.sh ./backup_20240101_120000    # on the new server
```

A backup holds the database only. **`.env` is deliberately left out** — it contains your JWT secret and VPN password — so keep your own copy somewhere safe and put it in the project folder before restoring. Music files aren't included either; copy `MUSIC_DIR` separately.

---

### Configuration reference

| Variable | Default | Description |
|---|---|---|
| `MUSIC_DIR` | `./music` | Path to the music folder on the host |
| `JWT_SECRET` | *(required)* | Secret for signing login tokens — the same value as quarc-auth's. `openssl rand -hex 32` makes one |
| `ADMIN_USERNAME` | `admin` | Admin account username |
| `ADMIN_PASSWORD` | *(empty)* | Your quarc-auth admin password, only needed so `check.sh` and `test.sh` can sign in |
| `TAILNET_DOMAIN` | *(empty)* | Your tailnet's name, e.g. `tail1234.ts.net`. Lets browser apps served from other hosts on it call the API. Other `*.ts.net` sites are always refused |
| `CORS_EXTRA_ORIGINS` | *(empty)* | Further origins to accept, comma-separated. The web, desktop and Android apps need nothing here |
| `CORS_ALLOW_ALL` | `0` | `1` accepts every website — for diagnosing only |
| `SECURE_COOKIE` | `true` | Keep true — required for HTTPS cookie handling |
| `YTDLP_RATE_LIMIT` | `2M` | Max download speed for yt-dlp |
| `LASTFM_API_KEY` | *(empty)* | Last.fm API key for the Radio feature |
| `VPN_USER` | *(empty)* | VPN provider's OpenVPN service credential username (currently ProtonVPN — account.proton.me → VPN → OpenVPN/IKEv2 username, NOT your account login) |
| `VPN_PASSWORD` | *(empty)* | VPN provider's OpenVPN service credential password |
| `VPN_COUNTRY` | `Switzerland` | VPN server country for downloads — must be one the provider/plan has. Paid Proton: any country; free tier is limited to Canada, Japan, Mexico, Netherlands, Norway, Poland, Romania, Singapore, Switzerland, US. Prefer one near the server, since every download crosses this tunnel |
| `VPN_FREE_ONLY` | `off` | `on` restricts gluetun to ProtonVPN free-tier servers — required on a free account, must be off on a paid plan |
| `VPN_PROTOCOL` | `tcp` | OpenVPN transport. `udp` is faster for downloads and works on paid Proton servers; `tcp` survives networks that block UDP |

---

## Part 2 — User Setup

See **[README_Users.md](README_Users.md)** for the full user guide.

**Short version:** Users need Tailscale installed and connected. Android users can install the native APK from [Releases](https://github.com/zekicandemiralay/Quarc_Music/releases/latest) for the best experience. Everyone else can open `https://quarcnet0.tail84500c.ts.net:4000` in any browser.

### Garmin watch remote

The Quarc Remote watch app (kept in the GarminNet folder) shows the current song and can play, pause, skip, like and shuffle a list.

1. Open Quarc Remote on the watch. It shows a 6-digit code.
2. In Quarc Music, open the menu, tap the watch icon next to your name and type the code.

The phone needs Tailscale on, and Quarc Music open on the phone or computer you want to control. Remove a watch in the same dialog.

### Music stored on the watch

The Quarc Music watch app (also in the GarminNet folder) keeps Liked Songs, playlists and mixes on the watch, to play over Bluetooth headphones without the phone. It pairs the same way.

The watch downloads over its own Wi-Fi, which is not on your tailnet, so the server has to offer those routes publicly with [Tailscale Funnel](https://tailscale.com/kb/1223/funnel). Run once on the server, after deploying:

```bash
sudo tailscale funnel --bg --https=8443 http://127.0.0.1:4080
```

This makes `https://<server>.<tailnet>.ts.net:8443/api/watch/` reachable from the internet: the lists and songs of the account that paired the watch, and only with that watch's key. Nothing else is served on that port (see `frontend/nginx.conf`). Turn it off with `sudo tailscale funnel --https=8443 off`; removing the watch in the app revokes its key.
