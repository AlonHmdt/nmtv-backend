# Local Party Mode

Use matching `feature/party-mode` worktrees for the backend and frontend. When the regular NMTV catalogue is running on port 3001, the party process reads its programming blocks. If it is unavailable, the preview uses the included snapshot of two public blocks per music channel. Other ordinary TV channels require the regular catalogue. It uses five music channels and their bumpers. Room state and ballots stay in memory.

1. In the frontend, run `npm ci` and `npm run build:party`.
2. In the backend, run `npm ci` and `npm run party:local`.
3. Open `http://localhost:4210/party/host`, select **Start party**, and scan the invitation on another device on the same Wi-Fi. You can also enter from the TV channel menu. Allow playback in the host browser when prompted.
4. During a song, **Menu → Shuffle options** replaces the upcoming mix once. The original pair is excluded and its votes are cleared. A station break stays scheduled at the same song count. The host can skip from the menu to try several rounds quickly.

Use `PARTY_DIST` if the built frontend is outside the sibling worktree, `CATALOG_URL` for a different catalogue API, and `PARTY_PORT` or `PARTY_HOST` to change the local listener. The preview listens on the local network by default. Start via the host computer’s Wi-Fi address if it has several network interfaces. YouTube playback requires internet access.

Run `node --test party/rooms.test.js` for the room lifecycle and voting regression test. The ordinary frontend production configuration keeps the experiment disabled.
