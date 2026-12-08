import express from 'express'
import cors from 'cors'
import dotenv from 'dotenv'
import { supabase } from './supabase'

dotenv.config()

const app = express()
app.use(cors())
app.use(express.json())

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

app.get('/health', (req, res) => {
  res.json({ status: 'ok', message: 'PeerPrep API is running' })
})

app.get('/', (req, res) => {
  res.json({ message: 'PeerPrep API — see /health for status' })
})

app.get('/candidates/:userId', async (req, res) => {
  const { userId } = req.params

  const { data: myProfile, error: myError } = await supabase
    .from('profiles')
    .select('*')
    .eq('id', userId)
    .single()

  if (myError || !myProfile) {
    return res.status(404).json({ error: 'Profile not found' })
  }

  // Existing matches, newest first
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

  // Keep only matches that are still compatible, one per partner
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

  // A busy user sees existing matches but no new people
  if (myProfile.status === 'busy') {
    return res.json({ busy: true, matches, candidates: [], incomingCount })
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

  return res.json({ busy: false, matches, candidates, incomingCount })
})

app.get('/messages/:matchId', async (req, res) => {
  const { matchId } = req.params
  const { since } = req.query

  let query = supabase
    .from('messages')
    .select('*')
    .eq('match_id', matchId)
    .order('created_at', { ascending: true })

  if (since) {
    query = query.gt('created_at', since as string)
  }

  const { data, error } = await query

  if (error) {
    return res.status(500).json({ error: error.message })
  }

  return res.json({ messages: data })
})

app.listen(PORT, () => {
  console.log(`Server running on port ${PORT}`)
})