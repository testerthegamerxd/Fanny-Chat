# Fanny Chat

Fanny Chat is a self-hosted, multi-user chat application with server-backed accounts, shared text channels, direct messages, online presence, voice calls, and administrator moderation.

## Run the server

Requires Node.js 20 or newer. No third-party packages are needed.

```sh
ADMIN_PASSWORD='use-a-unique-password-with-at-least-12-characters' npm start
```

Open `http://localhost:4173`. The server listens on `0.0.0.0`, so other devices can connect to the host's network address when its firewall allows it. Configure `PORT` to change the listening port.

The `data/` directory is created automatically and stores accounts, channels, messages, and direct conversations in `data/fanny-chat.json`. Keep this directory on persistent storage, back it up, and do not expose it through a web server or commit it to source control.

## Container deployment

The included [Dockerfile](./Dockerfile) builds a production Node image. For example, on a host with HTTPS termination configured:

```sh
docker build -t fanny-chat .
docker volume create fanny-chat-data
docker run -d --name fanny-chat -p 4173:4173 \
  -e ADMIN_PASSWORD='set-this-using-your-host-secret-manager' \
  -v fanny-chat-data:/data fanny-chat
```

Configure the reverse proxy/hosting platform to forward HTTPS traffic to port `4173`, and set the admin password through the platform's secret manager instead of saving it in shell history. The image defaults to production mode, which requires HTTPS for sign-in cookies. If your trusted proxy overwrites `X-Forwarded-For` with the connecting client's address, set `TRUST_PROXY=1` so sign-in rate limits use client addresses. `/api/health` is available for health checks.

## Admin account

Set `ADMIN_PASSWORD` to a private password of at least 12 characters. On startup, the server provisions the administrator account `garikthegamerxd` with user ID `120781`. Log in with that username, ID, and the configured password. The admin panel can ban, kick, restore, and voice-mute accounts.

The server—not the browser—checks admin permissions. Passwords are stored as salted scrypt hashes. The admin password is never included in the repository; set it in your hosting provider's secret/environment settings.

## Voice and deployment

Voice calls use browser WebRTC with server-assisted signaling and the public Google STUN server by default. Calls require microphone permission and HTTPS outside localhost. Some networks also require a TURN relay. Configure your TURN service using the `ICE_SERVERS_JSON` environment variable, for example:

```sh
ICE_SERVERS_JSON='[{"urls":"turn:turn.example.com:3478","username":"TURN_USER","credential":"TURN_CREDENTIAL"}]'
```

For an internet-facing deployment, run behind an HTTPS reverse proxy or hosting platform, set `NODE_ENV=production` so session cookies are marked `Secure`, configure a strong `ADMIN_PASSWORD`, and attach persistent storage for `data/`. If configuring TURN, use short-lived credentials: ICE configuration is sent to authenticated browsers so WebRTC can use it. The JSON store and in-memory live sessions/signaling are intended for one server instance; running multiple instances requires shared database and event infrastructure.

## Tests

```sh
npm test
```

The integration tests cover sign-up/login, shared channels and messages, private DM access, admin permissions/moderation, and persistence across server restarts.
