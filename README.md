# PeerPrep API

Express and TypeScript REST API for [PeerPrep](https://peer-prep-five.vercel.app), a study partner matching platform. It handles partner discovery, connection requests, matches and chat messages. Sign up, login and profile writes go directly from the [frontend](https://github.com/ansh-i7/PeerPrep) to Supabase.

> This runs on a free Render instance, so the first request after a quiet period can take 20-30 seconds.

> **Security note:** the API does not yet verify who is calling. It trusts the user and match ids it receives. Supabase JWT verification is the next planned fix.

## API reference

Base URL: https://peerprep-api-kpe9.onrender.com

| Method | Route | Description |
|---|---|---|
| GET | / | Friendly root message |
| GET | /health | Health check |
| GET | /candidates/:userId | Compatible available people, existing matches and the count of pending requests. Each person includes your request state with them. |
| POST | /requests | Send a request. Body: { from_user, to_user } |
| GET | /requests/:userId | Incoming and outgoing requests with the other person's profile |
| PATCH | /requests/:id | Respond to a request. Body: { user_id, action } where action is accept or decline |
| GET | /dashboard/:userId | Everything the dashboard needs in one response |
| GET | /conversations/:userId | Chat sidebar data: one conversation per partner with the last message |
| GET | /availability-count | Count of people free for a subject, date and time window. Query: user_id, subject, date, from, to |
| POST | /messages | Send a message. Body: { match_id, sender_id, content } |
| GET | /messages/:matchId?since= | Messages for a match, optionally only those after a timestamp |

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
```

```bash
npm run dev
```

The secret key bypasses Row-Level Security. Never commit it or use it in frontend code.

For production: `npm run build && npm start`.