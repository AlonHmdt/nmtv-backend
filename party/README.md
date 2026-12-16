# Local Party Mode

Use matching `feature/party-mode` worktrees for the backend and frontend. When the regular NMTV catalogue is running on port 3001, the party process reads its programming blocks. If it is unavailable, the preview uses the included snapshot of two public blocks per music channel. Other ordinary TV channels require the regular catalogue. It uses five music channels and their bumpers. Room state and ballots stay in memory.

1. In the frontend, run `npm ci` and `npm run build:party`.
2. In the backend, run `npm ci` and `npm run party:local`.
3. Open `http://localhost:4210/party/host`, select **Start party**, and scan the invitation on another device on the same Wi-Fi. You can also enter from the TV remote. Allow playback in the host browser when prompted.
4. During a song, **Menu → Shuffle options** replaces the upcoming mix once. The original pair is excluded and its votes are cleared. A station break stays scheduled at the same song count. The host can skip from the menu to try several rounds quickly.

Use `PARTY_DIST` if the built frontend is outside the sibling worktree, `CATALOG_URL` for a different catalogue API, and `PARTY_PORT` or `PARTY_HOST` to change the local listener. The preview listens on the local network by default. Start via the host computer’s Wi-Fi address if it has several network interfaces. YouTube playback requires internet access.

Run `node --test party/rooms.test.js` for the room lifecycle and voting regression test. The ordinary frontend production configuration keeps the experiment disabled.

## Hosted beta

Use one Render instance and the matching frontend and backend revisions. Production enables the room API on the existing backend and the Party frontend build on Vercel. Set `PARTY_BETA=false` on the backend and restart to turn off the room API, or on Vercel and rebuild to turn off the entry. Set it to `true` to opt in on a preview. Each open room client polls every two seconds, in addition to immediate votes, host events and the scheduled ballot-close refresh. The standard production build leaves the entry hidden. Vercel forwards `/api/party/*` to the existing NMTV Render service. The hosted server generates guest links on https://nmtv.online. Verify host and guest on the deployed HTTPS origin before inviting testers. A restart ends all rooms.

Once per active minute the backend logs a JSON record named `party_metrics`. Sum its counts for rooms created, guests joined, party starts, vote submissions/changes/removals, shuffles, songs started, playback errors and explicit closures. These are windowed counts, not unique people. They exclude room codes, clip titles and tokens. Rolling back the frontend entry prevents new discovery; disabling the backend flag and restarting ends active rooms. Confirm Render usage limits and log retention in the actual account.

On Render, closed and expired rooms generate one `Party Room Summary` in Umami. `uniqueGuests` counts distinct guest memberships over the room's lifetime and `peakGuests` counts the most simultaneously connected guest memberships. Both exclude the host and the paired main remote. The existing sweep sends queued summaries once their closing timestamps are outside Umami's active-visitor window. Pending summaries are held in memory with the room process.

### Guest lyrics and credits

Set `GENIUS_ACCESS_TOKEN` on the backend to enable catalog-wide song search.
Obtain a client access token at https://genius.com/api-clients. Guests load the official embed only when opening Lyrics.
The verified Money embed also works without the token. MusicBrainz lookups need no key.
Apply the idempotent `CREATE TABLE IF NOT EXISTS party_song_info` statement at the end of `schema.sql` to an existing hosted database.
The hosted backend caches each provider separately by YouTube ID (no expiry for matches, one day for misses).
Local Party uses memory. The cache contains match IDs, source links and factual credits, never lyric text.
