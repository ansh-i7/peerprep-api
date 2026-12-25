# PeerPrep API

Express, TypeScript and Socket.IO API for [PeerPrep](https://peer-prep-five.vercel.app), a study partner matching platform. It handles partner discovery, connection requests, matches and chat messages. Sign up, login and profile writes go directly from the [frontend](https://github.com/ansh-i7/PeerPrep) to Supabase.

> This runs on a free Render instance, so the first request after a quiet period can take 20-30 seconds.

All REST routes except `/` and `/health` require a Supabase access token in the `Authorization: Bearer <token>` header. Socket.IO connections provide the same token in the handshake `auth.token` field. The API verifies the user and permits a socket to join a match room only when that user belongs to the match.

## API reference

Base URL: https://peerprep-api-kpe9.onrender.com

| Method | Route | Description |
|---|---|---|
| GET | / | Friendly root message |
| GET | /health | Health check |
| GET | /candidates | Compatible available people, existing matches and the count of pending requests |
| POST | /requests | Send a request. Body: `{ to_user }` |
| GET | /requests | Incoming and outgoing requests with the other person's profile |
| PATCH | /requests/:id | Respond to a request. Body: `{ action }`, either `accept` or `decline` |
| GET | /dashboard | Everything the dashboard needs in one response |
| GET | /conversations | Chat sidebar data: one conversation per partner with the last message |
| GET | /availability-count | Count of people free for a subject, date and time window. Query: `subject`, `date`, `from`, `to` |
| POST | /messages | Send a message. Body: `{ match_id, content }`. The saved message is broadcast to its Socket.IO room. |
| GET | /messages/:matchId?since= | Messages for a match, optionally only those after a timestamp |
| POST | /messages/:matchId/read | Move your read pointer to the latest message and broadcast the update |

## Socket.IO events

Connect to the API base URL with `{ auth: { token: <Supabase access token> } }`.

| Direction | Event | Payload / behavior |
|---|---|---|
| Client to server | `conversation:join` | `{ matchId }`; joins only after the API confirms the user is a member. Acknowledges `{ ok, error? }`. |
| Client to server | `conversation:leave` | `{ matchId }`; leaves that conversation room. |
| Server to room | `message:created` | `{ message }`; emitted only after the API stores the message. |
| Server to room | `conversation:read` | `{ matchId, userId, readAt }`; emitted after the read pointer update. |

Messages remain in PostgreSQL. The frontend reloads conversation history after connecting or reconnecting, so it can recover events missed while disconnected. Socket.IO room broadcasts are local to one API instance; use a shared adapter before running multiple instances.

### Status codes

| Code | Used for |
|---|---|
| 200 | Success, including a sent message and a request that completes a match. Also returned for an empty result, since "no one found" is a normal outcome. |
| 201 | A new request was created |
| 400 | Missing or invalid input, or acting while marked Busy |
| 403 | Responding to a request that was not sent to you |
| 404 | Profile or request not found |
| 409 | State changed underneath you, for example the other person is now busy or the schedules no longer overlap, or the request was already answered |
| 500 | Database error |

## Running locally

You need Node.js 20.9 or newer and a Supabase project set up with the [database schema](https://github.com/ansh-i7/PeerPrep#database-schema).

```bash
git clone https://github.com/ansh-i7/peerprep-api.git
cd peerprep-api
npm install
```

Create `.env`:

```
PORT=4000
SUPABASE_URL=your_supabase_project_url
SUPABASE_SECRET_KEY=your_supabase_secret_key
ALLOWED_ORIGINS=http://localhost:3000
```

```bash
npm run dev
```

The secret key bypasses Row-Level Security. Never commit it or use it in frontend code.

For production: `npm run build && npm start`.
