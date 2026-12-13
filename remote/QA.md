# Phone remote smoke test

From the backend directory with dependencies installed, run `node remote/smoke.js`.
The script starts an isolated relay on a temporary port on 127.0.0.1. It needs
no environment file, database, browser or external services.

Ten pairs connect and compare approval codes. Each round sends a different
channel to each TV and checks the state returned to each phone. After ten
rounds every TV disconnects. Both sockets must close cleanly and all twenty
old credentials must fail to resume. A failed check exits nonzero.

The traffic report counts JSON messages and UTF-8 bytes on both sides of
the relay. Each tune and state exchange accounts for four messages. Counts
exclude WebSocket framing, handshakes, heartbeats and transport overhead.
`commandMs` measures phone send to TV receipt. `roundTripMs` ends when the
phone receives the synthetic TV patch. Both measurements use the same Node
process and exclude playback, rendering and real network delays.

## Browser checks on the local network

1. Build the frontend with `npm run build:party`. In the backend, use the LAN address in `REMOTE_ORIGINS` as shown in the [setup guide](../README.md#phone-remote) and run `npm run party:local`. Use a trusted Wi-Fi network for this HTTP preview.
2. Open the same LAN origin on a desktop, starting at `/rock`. A QR created on localhost would point a separate phone at itself. Check that the page opens no remote socket until pairing is requested.
3. Use the phone button on Power, scan with a phone, compare the four digits and choose Allow on the desktop. A normal phone refresh should restore control. Rotate to landscape and return to portrait.
4. Change volume and channel, then use Party Mode. Cancel once, reopen it and continue to the lobby. The guest QR should join a separate voting client. Start music, shuffle once, then end the party and verify the original channel returns.
5. From the TV menu, decline a replacement phone and verify the first one still works. Repeat and approve to revoke the previous controller.
6. Power off while keeping the remote, wake it up and then switch playback to the phone. Check that the old TV controller cannot be resumed. To check expiry, repeat pairing and leave the app in standby for ten minutes.
7. Check audio and fullscreen on real target hardware. Local YouTube playback requires internet access. The sample catalogue covers Rock, Base and the three decades. Validating new Mix Master playlists and other channels requires a running catalogue API.
