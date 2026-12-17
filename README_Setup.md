# Quarc Music — Setup

The app runs over Tailscale. Users access it at:

**`https://quarcnet0.tail84500c.ts.net:4000`**

No certificate installation required — Tailscale provides a trusted HTTPS certificate automatically.

---

## Requirements

- [Docker](https://docs.docker.com/get-docker/) and Docker Compose
- [Tailscale](https://tailscale.com) installed and running on the server machine
- Tailscale HTTPS Certificates enabled in the [admin console](https://login.tailscale.com/admin/dns) (DNS → HTTPS Certificates → Enable)
- The shared login service, quarc-auth (see Step 3)

---

## Step 1 — Get the Tailscale certificate

Run this once on the server:

```bash
sudo tailscale cert quarcnet0.tail84500c.ts.net
```

This creates the cert files at `/var/lib/tailscale/certs/`, which nginx reads.

**These do not renew themselves.** A file written by `tailscale cert` is a static copy — Tailscale only auto-renews certificates it serves itself. When it lapses, every client fails with a TLS error that looks like the server being down. Schedule `renew-cert.sh` (see [Scheduled maintenance](#scheduled-maintenance)) and it's handled.

---

## Step 2 — Clone the repository

```bash
git clone https://github.com/zekicandemiralay/Quarc_Music.git
cd Quarc_Music
```

---

## Step 3 — Configure your environment

```bash
cp .env.example .env
```

Open `.env` and set at minimum:

```env
# Where your music files are stored on the host machine
MUSIC_DIR=/path/to/your/music

# Required: long random string used to sign login tokens — never share this.
# Generate with: openssl rand -hex 32
JWT_SECRET=
```

### Shared login (required)

Sign-in is shared between the Quarc apps and handled by a separate service, **quarc-auth** (the `auth/` folder of the [Quarc_Store](https://github.com/zekicandemiralay/Quarc_Store) repository). Quarc Music talks to it over a Docker network that this project does not create, so both have to exist first:

```bash
docker network create quarcnet-shared
```

Then deploy quarc-auth by following its own instructions. Its `.env` and this one must hold the **same** `JWT_SECRET`, and user accounts and passwords live there.

### Which websites may call the server

The web app, the desktop app and the Android app work without any setting. Browser apps served from **another** host on your tailnet (a sibling Quarc app, say) are refused until you name the tailnet:

```env
TAILNET_DOMAIN=tail1234.ts.net
```

Other people's `*.ts.net` sites are always refused. The backend log names every origin it turns away.

---

## Step 4 — Start the server

```bash
bash deploy.sh
```

Sign-in goes through quarc-auth, so use an account from there. (The backend logs may print an auto-generated admin password on first start; it is not used.)

---

## Step 5 — Access the app

```
https://quarcnet0.tail84500c.ts.net:4000
```

---

## Step 6 — Add your music

1. Log in with your quarc-auth admin account
2. Go to **Library** and click **Scan Library** to index your music folder
3. To add more music later, drop files into your `MUSIC_DIR` and scan again

---

## Step 7 — Seed default collections (optional)

Downloads 15 curated collections (180+ songs) from YouTube, visible to all users:

```bash
docker compose exec backend npm run seed
```

Safe to re-run — existing songs are skipped. Expect 30–60 minutes for the full set.

---

## Step 8 — Create user accounts

1. Go to **Admin** in the sidebar
2. Click **New User**, enter a username and password
3. Share `https://quarcnet0.tail84500c.ts.net:4000` and their credentials
4. They need Tailscale installed and connected — direct them to **README_Users.md**
5. Android users can also install the native APK from the [latest release](https://github.com/zekicandemiralay/Quarc_Music/releases/latest)

---

## Updating

```bash
git pull
bash deploy.sh
```

Always use `bash deploy.sh` rather than `docker compose up` directly — it avoids restarting the VPN container unnecessarily.

Note that `deploy.sh` starts the VPN container if it is missing or stopped but never recreates it, so changes to any `VPN_*` value in `.env` need `docker compose up -d gluetun` as well.

### Upgrading from 1.0.90 or earlier

Before running `deploy.sh`:

- **`JWT_SECRET` must be set in `.env`** (the value quarc-auth uses). There is no default any more: without it every `docker compose` command fails, including the ones `autoheal.sh` runs.
- If other Quarc apps on **another** tailnet host call this server from the browser, set `TAILNET_DOMAIN` (see [Configuration reference](#configuration-reference)).
- Run `git pull` first and `bash deploy.sh` second, so that the new deploy script is the one that runs.

The VPN container moves to its pinned image the next time it is recreated. To do that straight away: `docker compose pull gluetun && docker compose up -d gluetun`.

---

## Backups

```bash
bash backup.sh                              # writes ./backup_<date>/music.db
bash restore.sh ./backup_20240101_120000    # on the new server
```

A backup holds the database only. **`.env` is deliberately left out** — it contains your JWT secret and VPN password — so keep your own copy somewhere safe and put it in the project folder before restoring. Music files aren't included either; copy `MUSIC_DIR` separately.

---

## Scheduled maintenance

Two things need to run on a schedule. Without them the app works right up until it suddenly doesn't, so `check.sh` verifies both are actually in crontab rather than assuming.

```bash
crontab -e
```

```
*/5 * * * * cd /path/to/Quarc_Music && bash autoheal.sh >> autoheal.log 2>&1
17 4 * * *  cd /path/to/Quarc_Music && bash renew-cert.sh >> renew-cert.log 2>&1
```

| Script | Cadence | What it prevents |
|---|---|---|
| `autoheal.sh` | every 5 min | A failed VPN or YouTube bot-check leaving downloads broken — it restarts gluetun and rotates `VPN_COUNTRY` |
| `renew-cert.sh` | daily | The HTTPS certificate expiring, which locks out every client at once |

`renew-cert.sh` needs root for `tailscale cert`. Put its line in root's crontab (`sudo crontab -e`), or allow the user passwordless sudo for `tailscale` — the script reports which is missing rather than failing silently. Check it without changing anything:

```bash
bash renew-cert.sh --dry-run
```

---

## Configuration reference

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
| `YTDLP_RATE_LIMIT` | `2M` | Max download speed for yt-dlp (e.g. `2M`, `500K`) |
| `LASTFM_API_KEY` | *(empty)* | Last.fm API key for the Radio feature |
| `VPN_USER` | *(empty)* | VPN provider's OpenVPN service credential username (currently ProtonVPN — account.proton.me → VPN → OpenVPN/IKEv2 username, NOT your account login) |
| `VPN_PASSWORD` | *(empty)* | VPN provider's OpenVPN service credential password |
| `VPN_COUNTRY` | `Switzerland` | VPN server country for downloads — must be one the provider/plan has. Paid Proton: any country; free tier is limited to Canada, Japan, Mexico, Netherlands, Norway, Poland, Romania, Singapore, Switzerland, US. Prefer one near the server, since every download crosses this tunnel |
| `VPN_FREE_ONLY` | `off` | `on` restricts gluetun to ProtonVPN free-tier servers — required on a free account, must be off on a paid plan |
| `VPN_PROTOCOL` | `tcp` | OpenVPN transport. `udp` is faster for downloads and works on paid Proton servers; `tcp` survives networks that block UDP |
