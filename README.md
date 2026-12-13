# NMTV Music Channel - Backend

Node.js/Express backend API for the NMTV Music Channel application.

## Features

- YouTube Data API v3 integration
- IMVDb API for music video metadata
- Playlist caching system (24-hour cache)
- Bumper/ident video system
- Rate limiting and security middleware
- CORS configuration for frontend communication

## Prerequisites

- Node.js (v18 or higher)
- npm or yarn
- YouTube Data API v3 key
- IMVDb API key

## Environment Variables

Create a `.env` file in the root directory:

```env
YOUTUBE_API_KEY=your_youtube_api_key_here
IMVDB_API_KEY=your_imvdb_api_key_here
FRONTEND_URL=http://localhost:4200
PORT=3001
```

## Installation

```bash
npm install
```

## Running Locally

```bash
npm start
```

The server will start on `http://localhost:3001`

## Phone remote

The regular backend and the [local Party preview](party/README.md) accept WebSocket upgrades on `/ws/remote` on their existing HTTP port. Run `npm run remote:test` to exercise pairing and reconnects on loopback without the catalogue or database.

For a phone on the same trusted Wi-Fi, build the Party frontend, then substitute the computer's LAN address in this command and open that same address on the TV.

```bash
REMOTE_ORIGINS=http://192.168.1.10:4210 npm run party:local
```

Use an exact origin including scheme and port. Separate multiple origins with commas. Development accepts localhost and 127.0.0.1 on ports 4200, 4201, 4210, 4246 and 61403. Render enables the remote by default. Other production environments require opt-in. `REMOTE_ENABLED=true` enables the endpoint and `REMOTE_ENABLED=false` disables it in any environment. In production, use WSS with a proxy that passes WebSocket upgrades. Only `https://nmtv.online`, `https://nmtv.vercel.app` and explicitly configured HTTPS origins are accepted there.

Run one backend instance. Restarting clears all invitations and sessions. Each QR is single-use and TV approval must complete within two minutes of issue. The TV can replace the current controller by approving a new phone. Disconnecting explicitly revokes both credentials. A lost TV connection has two minutes to return, and a paired TV in standby expires after ten minutes.

## API Endpoints

### Get Channel Videos
```
GET /api/channel/:id?custom=playlistId1,playlistId2&skipCustom=false
```

### Get Next Batch
```
POST /api/channel/:id/next
Body: { excludeIds: [], customPlaylistIds: [] }
```

### Validate Playlist
```
GET /api/validate-playlist/:playlistId
```

### Get Video Year
```
GET /api/video/year?title=Artist - Song
```

### Health Check
```
GET /health
```

## Deployment (Render)

1. Push this repo to GitHub
2. Create a new Web Service in Render
3. Connect your GitHub repository
4. Render will auto-detect the Node.js environment
5. Set environment variables in the Render dashboard:
   - `YOUTUBE_API_KEY`
   - `IMVDB_API_KEY`
   - `FRONTEND_URL` (your Vercel frontend URL)
6. Deploy!

Render will use the configuration in `render.yaml`

## Project Structure

```
backend/
├── index.js           # Main server file
├── package.json       # Dependencies
├── .env              # Environment variables (local)
├── .env.example      # Example environment file
├── render.yaml       # Render deployment config
└── README.md         # This file
```

## Tech Stack

- **Express.js** - Web framework
- **Axios** - HTTP client for API requests
- **CORS** - Cross-origin resource sharing
- **Helmet** - Security headers
- **express-rate-limit** - Rate limiting middleware
- **dotenv** - Environment variable management

## License

MIT
