import express, { Request, Response, NextFunction } from 'express'
import { createServer } from 'node:http'
import cors from 'cors'
import dotenv from 'dotenv'
import { Server } from 'socket.io'
import { supabase } from './supabase'

dotenv.config()

const app = express()
const httpServer = createServer(app)

// Comma-separated list of allowed frontend origins.
const allowedOrigins = (process.env.ALLOWED_ORIGINS ?? '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean)

app.use(cors(allowedOrigins.length > 0 ? { origin: allowedOrigins } : undefined))
app.use(express.json())
const io = new Server(httpServer, {
  cors: allowedOrigins.length > 0 ? { origin: allowedOrigins } : undefined,
})

type Profile = {
  id: string
  display_name: string
  subject: string
  subject_key: string
  status: string
  available_date: string
  available_from: string
  available_to: string
}

// Two people are compatible if subject and date match and their time windows overlap
const isCompatible = (a: Profile, b: Profile) =>
  a.subject_key === b.subject_key &&
  a.available_date === b.available_date &&
  a.available_from <= b.available_to &&
  a.available_to >= b.available_from

// UTC
const withZone = (t: string) => (/(Z|[+-]\d\d:?\d\d)$/.test(t) ? t : `${t}Z`)

const str = (v: unknown) => (typeof v === 'string' ? v : '')

// Find an existing match between two users, in either direction
const findMatch = async (a: string, b: string) => {
  const { data } = await supabase
    .from('matches')
    .select('*')
    .or(`and(user_a.eq.${a},user_b.eq.${b}),and(user_a.eq.${b},user_b.eq.${a})`)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()
  return data
}

// Return the match only if this user is one of its two people
const getMatchIfMember = async (matchId: string, userId: string) => {
  const { data } = await supabase
    .from('matches')
    .select('*')
    .eq('id', matchId)
    .or(`user_a.eq.${userId},user_b.eq.${userId}`)
    .maybeSingle()
  return data
}

const requireAuth = async (req: Request, res: Response, next: NextFunction) => {
  const header = req.headers.authorization ?? ''
  const token = header.startsWith('Bearer ') ? header.slice(7) : ''

  if (!token) {
    return res.status(401).json({ error: 'Missing access token' })
  }

  const { data, error } = await supabase.auth.getUser(token)
  if (error || !data.user) {
    return res.status(401).json({ error: 'Invalid or expired token' })
  }

  // Only verified Gmail accounts may use the API
  const email = (data.user.email ?? '').toLowerCase()
  if (!data.user.email_confirmed_at || !email.endsWith('@gmail.com')) {
    return res.status(403).json({ error: 'A verified Gmail account is required' })
  }

    // Only accounts created through Google are allowed
    const providers: string[] = data.user.app_metadata?.providers ?? []
    if (!providers.includes('google')) {
      return res.status(403).json({ error: 'Sign up with Google first' })
    }

  res.locals.userId = data.user.id
  next()
}

const verifySocketToken = async (token: string) => {
  if (!token) throw new Error('Missing access token')
  const { data, error } = await supabase.auth.getUser(token)
  if (error || !data.user) throw new Error('Invalid or expired token')

  const email = (data.user.email ?? '').toLowerCase()
  if (!data.user.email_confirmed_at || !email.endsWith('@gmail.com')) {
    throw new Error('A verified Gmail account is required')
  }

  const providers: string[] = data.user.app_metadata?.providers ?? []
  if (!providers.includes('google')) throw new Error('Sign up with Google first')
  return data.user.id
}

io.use(async (socket, next) => {
  try {
    const token = typeof socket.handshake.auth?.token === 'string' ? socket.handshake.auth.token : ''
    socket.data.userId = await verifySocketToken(token)
    next()
  } catch (error) {
    next(new Error(error instanceof Error ? error.message : 'Invalid access token'))
  }
})

io.on('connection', (socket) => {
  socket.on('conversation:join', async (payload: { matchId?: unknown }, acknowledge?: (result: { ok: boolean; error?: string }) => void) => {
    const matchId = str(payload?.matchId)
    if (!matchId) return acknowledge?.({ ok: false, error: 'matchId is required' })

    try {
      const match = await getMatchIfMember(matchId, socket.data.userId as string)
      if (!match) return acknowledge?.({ ok: false, error: 'Conversation not found' })
      await socket.join(`match:${matchId}`)
      acknowledge?.({ ok: true })
    } catch {
      acknowledge?.({ ok: false, error: 'Could not join conversation' })
    }
  })

  socket.on('conversation:leave', (payload: { matchId?: unknown }) => {
    const matchId = str(payload?.matchId)
    if (matchId) void socket.leave(`match:${matchId}`)
  })
})

app.get('/health', (req, res) => {
  res.json({ status: 'ok', message: 'PeerPrep API is running' })
})

app.get('/', (req, res) => {
  res.json({ message: 'PeerPrep API — see /health for status' })
})

app.use(requireAuth)

// People the user can connect with, plus existing matches
app.get('/candidates', async (req, res) => {
  const userId = res.locals.userId as string

  const { data: myProfile, error: myError } = await supabase
    .from('profiles')
    .select('*')
    .eq('id', userId)
    .single()

  if (myError || !myProfile) {
    return res.status(404).json({ error: 'Profile not found' })
  }

  const { data: pastMatches } = await supabase
    .from('matches')
    .select('*')
    .or(`user_a.eq.${userId},user_b.eq.${userId}`)
    .order('created_at', { ascending: false })
    .limit(20)

  const partnerIds = (pastMatches ?? []).map((m) =>
    m.user_a === userId ? m.user_b : m.user_a
  )

  let partnerProfiles: Profile[] = []
  if (partnerIds.length > 0) {
    const { data } = await supabase.from('profiles').select('*').in('id', partnerIds)
    partnerProfiles = data ?? []
  }

  // Keep only matches that are still compatible one per partner
  const seen = new Set<string>()
  const matches: { match: any; partner: Profile }[] = []
  for (const m of pastMatches ?? []) {
    const partnerId = m.user_a === userId ? m.user_b : m.user_a
    const partner = partnerProfiles.find((p) => p.id === partnerId)
    if (partner && !seen.has(partnerId) && isCompatible(myProfile, partner)) {
      seen.add(partnerId)
      matches.push({ match: m, partner })
    }
  }

  // Connection requests involving this user
  const { data: reqs } = await supabase
    .from('connection_requests')
    .select('*')
    .or(`from_user.eq.${userId},to_user.eq.${userId}`)

  const incomingCount = (reqs ?? []).filter(
    (r) => r.to_user === userId && r.status === 'pending'
  ).length

  const requestState = (otherId: string) => {
    const received = (reqs ?? []).find(
      (r) => r.from_user === otherId && r.to_user === userId && r.status === 'pending'
    )
    if (received) return 'received'
    const sent = (reqs ?? []).find((r) => r.from_user === userId && r.to_user === otherId)
    if (sent?.status === 'pending') return 'sent'
    if (sent?.status === 'declined') return 'declined'
    return 'none'
  }

  // busy user sees existing matches but no new people
  if (myProfile.status === 'busy') {
    return res.json({ busy: true, matches, candidates: [], incomingCount, profile: myProfile })
  }

  const { data: found, error: candError } = await supabase
    .from('profiles')
    .select('*')
    .eq('subject_key', myProfile.subject_key)
    .eq('available_date', myProfile.available_date)
    .eq('status', 'available')
    .neq('id', userId)
    .lte('available_from', myProfile.available_to)
    .gte('available_to', myProfile.available_from)

  if (candError) {
    return res.status(500).json({ error: candError.message })
  }

  const candidates = (found ?? [])
    .filter((p) => !seen.has(p.id))
    .map((p) => ({ ...p, request_state: requestState(p.id) }))

  return res.json({ busy: false, matches, candidates, incomingCount, profile: myProfile })
})

// Send a connection request
app.post('/requests', async (req, res) => {
  const from_user = res.locals.userId as string
  const to_user = str(req.body?.to_user)

  if (!to_user || from_user === to_user) {
    return res.status(400).json({ error: 'A different to_user is required' })
  }

  const { data: profiles, error: profError } = await supabase
    .from('profiles')
    .select('*')
    .in('id', [from_user, to_user])

  if (profError) return res.status(500).json({ error: profError.message })

  const me = profiles?.find((p) => p.id === from_user)
  const other = profiles?.find((p) => p.id === to_user)

  if (!me || !other) return res.status(404).json({ error: 'Profile not found' })
  if (me.status === 'busy') return res.status(400).json({ error: 'You are marked as busy' })
  if (other.status === 'busy' || !isCompatible(me, other)) {
    return res.status(409).json({ error: 'This person is no longer available for your subject, date and time' })
  }

  // Already matched then just return the match
  const existingMatch = await findMatch(from_user, to_user)
  if (existingMatch) return res.json({ match: existingMatch })

  const { data: existingReqs } = await supabase
    .from('connection_requests')
    .select('*')
    .or(
      `and(from_user.eq.${from_user},to_user.eq.${to_user}),and(from_user.eq.${to_user},to_user.eq.${from_user})`
    )

  const sameDirection = existingReqs?.find((r) => r.from_user === from_user)
  const reverse = existingReqs?.find((r) => r.from_user === to_user)

  if (reverse && reverse.status === 'pending') {
    const { data: newMatch, error: matchError } = await supabase
      .from('matches')
      .insert({ user_a: to_user, user_b: from_user, subject: me.subject })
      .select()
      .single()

    if (matchError) return res.status(500).json({ error: matchError.message })

    await supabase
      .from('connection_requests')
      .update({ status: 'accepted', match_id: newMatch.id, responded_at: new Date().toISOString() })
      .eq('id', reverse.id)

    return res.json({ match: newMatch })
  }

  if (sameDirection) {
    const msg =
      sameDirection.status === 'declined'
        ? 'This person declined your request'
        : 'You already sent a request to this person'
    return res.status(409).json({ error: msg })
  }

  const { data: request, error: insertError } = await supabase
    .from('connection_requests')
    .insert({ from_user, to_user })
    .select()
    .single()

  if (insertError) return res.status(500).json({ error: insertError.message })

  return res.status(201).json({ request })
})

// List all requests for the logged-in user with the other person's profile
app.get('/requests', async (req, res) => {
  const userId = res.locals.userId as string

  const { data: rows, error } = await supabase
    .from('connection_requests')
    .select('*')
    .or(`from_user.eq.${userId},to_user.eq.${userId}`)
    .order('created_at', { ascending: false })
    .limit(100)

  if (error) return res.status(500).json({ error: error.message })

  const otherIds = Array.from(
    new Set((rows ?? []).map((r) => (r.from_user === userId ? r.to_user : r.from_user)))
  )

  let others: Profile[] = []
  if (otherIds.length > 0) {
    const { data } = await supabase.from('profiles').select('*').in('id', otherIds)
    others = data ?? []
  }

  const withProfiles = (rows ?? []).map((r) => {
    const otherId = r.from_user === userId ? r.to_user : r.from_user
    return {
      ...r,
      direction: r.to_user === userId ? 'incoming' : 'outgoing',
      other: others.find((p) => p.id === otherId) ?? null,
    }
  })

  return res.json({
    incoming: withProfiles.filter((r) => r.direction === 'incoming'),
    outgoing: withProfiles.filter((r) => r.direction === 'outgoing'),
  })
})

// Accept or decline a request 
app.patch('/requests/:id', async (req, res) => {
  const userId = res.locals.userId as string
  const { id } = req.params
  const action = str(req.body?.action)

  if (!['accept', 'decline'].includes(action)) {
    return res.status(400).json({ error: 'action must be accept or decline' })
  }

  const { data: request } = await supabase
    .from('connection_requests')
    .select('*')
    .eq('id', id)
    .maybeSingle()

  if (!request) return res.status(404).json({ error: 'Request not found' })
  if (request.to_user !== userId) {
    return res.status(403).json({ error: 'Only the person who received the request can respond' })
  }
  if (request.status !== 'pending') {
    return res.status(409).json({ error: 'This request was already answered' })
  }

  if (action === 'decline') {
    const { data, error } = await supabase
      .from('connection_requests')
      .update({ status: 'declined', responded_at: new Date().toISOString() })
      .eq('id', id)
      .select()
      .single()

    if (error) return res.status(500).json({ error: error.message })
    return res.json({ request: data })
  }

  // Accept: re-check that both people are still compatible
  const { data: profiles } = await supabase
    .from('profiles')
    .select('*')
    .in('id', [request.from_user, request.to_user])

  const sender = profiles?.find((p) => p.id === request.from_user)
  const me = profiles?.find((p) => p.id === request.to_user)

  if (!sender || !me) return res.status(404).json({ error: 'Profile not found' })
  if (me.status === 'busy') {
    return res.status(400).json({ error: 'You are marked as busy. Switch to Available to accept.' })
  }
  if (sender.status === 'busy' || !isCompatible(me, sender)) {
    return res.status(409).json({ error: 'This person is no longer available for your subject, date and time' })
  }

  let match = await findMatch(request.from_user, request.to_user)
  if (!match) {
    const { data: newMatch, error: matchError } = await supabase
      .from('matches')
      .insert({ user_a: request.from_user, user_b: request.to_user, subject: me.subject })
      .select()
      .single()

    if (matchError) return res.status(500).json({ error: matchError.message })
    match = newMatch
  }

  const { data: updated, error: updateError } = await supabase
    .from('connection_requests')
    .update({ status: 'accepted', match_id: match.id, responded_at: new Date().toISOString() })
    .eq('id', id)
    .select()
    .single()

  if (updateError) return res.status(500).json({ error: updateError.message })

  return res.json({ request: updated, match })
})

// Everything the dashboard needs in one request
app.get('/dashboard', async (req, res) => {
  const userId = res.locals.userId as string

  const { data: myProfile } = await supabase
    .from('profiles')
    .select('*')
    .eq('id', userId)
    .maybeSingle()

  if (!myProfile) {
    return res.status(404).json({ error: 'Profile not found' })
  }

  const { data: pastMatches } = await supabase
    .from('matches')
    .select('*')
    .or(`user_a.eq.${userId},user_b.eq.${userId}`)
    .order('created_at', { ascending: false })
    .limit(20)

  const { data: reqs } = await supabase
    .from('connection_requests')
    .select('*')
    .or(`from_user.eq.${userId},to_user.eq.${userId}`)
    .order('created_at', { ascending: false })
    .limit(30)

  // Load every other person's profile once
  const otherIds = new Set<string>()
  for (const m of pastMatches ?? []) otherIds.add(m.user_a === userId ? m.user_b : m.user_a)
  for (const r of reqs ?? []) otherIds.add(r.from_user === userId ? r.to_user : r.from_user)

  let others: Profile[] = []
  if (otherIds.size > 0) {
    const { data } = await supabase.from('profiles').select('*').in('id', Array.from(otherIds))
    others = data ?? []
  }
  const nameOf = (id: string) => others.find((p) => p.id === id)?.display_name ?? 'Someone'

  // Active matches: still compatible with current profiles, one per partner
  const seen = new Set<string>()
  const matches: { match: any; partner: Profile; window: { from: string; to: string } }[] = []
  for (const m of pastMatches ?? []) {
    const partnerId = m.user_a === userId ? m.user_b : m.user_a
    const partner = others.find((p) => p.id === partnerId)
    if (partner && !seen.has(partnerId) && isCompatible(myProfile, partner)) {
      seen.add(partnerId)
      matches.push({
        match: m,
        partner,
        // the time both people are free
        window: {
          from: myProfile.available_from > partner.available_from ? myProfile.available_from : partner.available_from,
          to: myProfile.available_to < partner.available_to ? myProfile.available_to : partner.available_to,
        },
      })
    }
  }

  const pendingRequests = (reqs ?? []).filter(
    (r) => r.to_user === userId && r.status === 'pending'
  ).length

  // Recent activity newest first
  const activity = (reqs ?? [])
    .map((r) => {
      const incoming = r.to_user === userId
      const other = nameOf(incoming ? r.from_user : r.to_user)
      let text: string
      let at: string = r.created_at
      if (r.status === 'pending') {
        text = incoming ? `${other} sent you a request` : `You sent a request to ${other}`
      } else {
        at = r.responded_at ?? r.created_at
        const verb = r.status === 'accepted' ? 'accepted' : 'declined'
        text = incoming ? `You ${verb} ${other}'s request` : `${other} ${verb} your request`
      }
      return { id: r.id, text, at: withZone(at) }
    })
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, 6)

  return res.json({
    profile: myProfile,
    stats: { activeMatches: matches.length, pendingRequests },
    matches,
    activity,
  })
})

// Everything the chat sidebar needs in one request
app.get('/conversations', async (req, res) => {
  const userId = res.locals.userId as string

  const [profileResult, matchResult, pendingResult] = await Promise.all([
    supabase
      .from('profiles')
      .select('*')
      .eq('id', userId)
      .maybeSingle(),
    supabase
      .from('matches')
      .select('*')
      .or(`user_a.eq.${userId},user_b.eq.${userId}`)
      .order('created_at', { ascending: false })
      .limit(60),
    supabase
      .from('connection_requests')
      .select('id', { count: 'exact', head: true })
      .eq('to_user', userId)
      .eq('status', 'pending'),
  ])

  const myProfile = profileResult.data

  if (!myProfile) {
    return res.status(404).json({ error: 'Profile not found' })
  }

  const { data: allMatches, error: matchError } = matchResult

  if (matchError) return res.status(500).json({ error: matchError.message })

  // One conversation per partner: their newest match
  const seen = new Set<string>()
  const chosen: { match: any; partnerId: string }[] = []
  for (const m of allMatches ?? []) {
    const partnerId = m.user_a === userId ? m.user_b : m.user_a
    if (seen.has(partnerId)) continue
    seen.add(partnerId)
    chosen.push({ match: m, partnerId })
    if (chosen.length === 30) break
  }

  const pending = pendingResult.count

  if (chosen.length === 0) {
    return res.json({ profile: myProfile, conversations: [], pendingRequests: pending ?? 0 })
  }

  const [partnerResult, lastMessageResults] = await Promise.all([
    supabase
      .from('profiles')
      .select('*')
      .in('id', chosen.map((c) => c.partnerId)),
    Promise.all(
      chosen.map(({ match }) =>
        supabase
          .from('messages')
          .select('content, sender_id, created_at')
          .eq('match_id', match.id)
          .order('created_at', { ascending: false })
          .limit(1)
          .maybeSingle()
      )
    ),
  ])
  const partners = partnerResult.data

  const conversations = chosen.map(({ match, partnerId }, index) => {
      const partner = partners?.find((p) => p.id === partnerId) ?? null
      const last = lastMessageResults[index].data

      return {
        match: { ...match, created_at: withZone(match.created_at) },
        partner,
        // still compatible with the current profiles?
        active: partner ? isCompatible(myProfile, partner) : false,
        last_message: last ? { ...last, created_at: withZone(last.created_at) } : null,
      }
  })

  return res.json({ profile: myProfile, conversations, pendingRequests: pending ?? 0 })
})

// How many available people match this subject, date and time window (a count only, no names)
app.get('/availability-count', async (req, res) => {
  const userId = res.locals.userId as string
  const subject = str(req.query.subject)
  const date = str(req.query.date)
  const from = str(req.query.from)
  const to = str(req.query.to)

  if (!subject.trim() || !date || !from || !to) {
    return res.status(400).json({ error: 'subject, date, from and to are required' })
  }

  // Same normalization as the subject_key column in the database
  const key = subject.trim().replace(/\s+/g, ' ').toLowerCase()

  const { count, error } = await supabase
    .from('profiles')
    .select('id', { count: 'exact', head: true })
    .eq('subject_key', key)
    .eq('available_date', date)
    .eq('status', 'available')
    .lte('available_from', to)
    .gte('available_to', from)
    .neq('id', userId)

  if (error) return res.status(500).json({ error: error.message })

  return res.json({ count: count ?? 0 })
})

// Send a message 
app.post('/messages', async (req, res) => {
  const userId = res.locals.userId as string
  const matchId = str(req.body?.match_id)
  const content = str(req.body?.content).trim()

  if (!matchId || !content) {
    return res.status(400).json({ error: 'match_id and content are required' })
  }
  if (content.length > 1000) {
    return res.status(400).json({ error: 'Message is too long (1000 characters max)' })
  }

  const match = await getMatchIfMember(matchId, userId)
  if (!match) {
    return res.status(404).json({ error: 'Conversation not found' })
  }

  const { data, error } = await supabase
    .from('messages')
    .insert({ match_id: matchId, sender_id: userId, content })
    .select()
    .single()

  if (error) {
    return res.status(500).json({ error: error.message })
  }

  io.to(`match:${matchId}`).emit('message:created', { message: data })
  return res.json({ message: data })
})

// Read messages (only for the two people in the match)
app.get('/messages/:matchId', async (req, res) => {
  const userId = res.locals.userId as string
  const { matchId } = req.params
  const since = str(req.query.since)

  if (since && Number.isNaN(Date.parse(since))) {
    return res.status(400).json({ error: 'since must be a valid timestamp' })
  }

  const match = await getMatchIfMember(matchId, userId)
  if (!match) {
    return res.status(404).json({ error: 'Conversation not found' })
  }

  let query = supabase
    .from('messages')
    .select('*')
    .eq('match_id', matchId)
    .order('created_at', { ascending: true })

  if (since) {
    query = query.gt('created_at', since)
  }

  const { data, error } = await query

  if (error) {
    return res.status(500).json({ error: error.message })
  }

  // How far the other person has read, so the sender can show "Seen"
  const partnerLastRead =
    match.user_a === userId ? match.user_b_last_read : match.user_a_last_read

  return res.json({ messages: data, partner_last_read_at: partnerLastRead ?? null })
})

// Mark everything in this conversation as read by the logged-in user
app.post('/messages/:matchId/read', async (req, res) => {
  const userId = res.locals.userId as string
  const { matchId } = req.params

  const match = await getMatchIfMember(matchId, userId)
  if (!match) {
    return res.status(404).json({ error: 'Conversation not found' })
  }

  // Newest message, using the database's own timestamp.
  const { data: latest, error } = await supabase
    .from('messages')
    .select('created_at')
    .eq('match_id', matchId)
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (error) return res.status(500).json({ error: error.message })
  if (!latest) return res.json({ read_at: null })

  const column = match.user_a === userId ? 'user_a_last_read' : 'user_b_last_read'
  const current = match[column] as string | null

  // The pointer only ever moves forward
  if (!current || Date.parse(withZone(latest.created_at)) > Date.parse(withZone(current))) {
    const { error: updateError } = await supabase
      .from('matches')
      .update({ [column]: latest.created_at })
      .eq('id', matchId)

    if (updateError) return res.status(500).json({ error: updateError.message })
  }

  io.to(`match:${matchId}`).emit('conversation:read', {
    matchId,
    userId,
    readAt: latest.created_at,
  })
  return res.json({ read_at: latest.created_at })
})

const PORT = process.env.PORT || 4000

httpServer.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`)
})
