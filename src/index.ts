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

app.get('/health', (req, res) => {
  res.json({ status: 'ok', message: 'PeerPrep API is running' })
})

app.get('/', (req, res) => {
  res.json({ message: 'PeerPrep API — see /health for status' })
})

// List everyone the user can connect with, plus their still-valid existing matches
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

  // A busy user sees their existing matches but no new people
  if (myProfile.status === 'busy') {
    return res.json({ busy: true, matches, candidates: [] })
  }

  // Everyone available with the same subject and date and an overlapping time window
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

  const candidates = (found ?? []).filter((p) => !seen.has(p.id))
  return res.json({ busy: false, matches, candidates })
})

// Connect with the partner the user picked
app.post('/matches', async (req, res) => {
  const { user_id, partner_id } = req.body

  if (!user_id || !partner_id || user_id === partner_id) {
    return res.status(400).json({ error: 'user_id and a different partner_id are required' })
  }

  const { data: profiles, error: profError } = await supabase
    .from('profiles')
    .select('*')
    .in('id', [user_id, partner_id])

  if (profError) {
    return res.status(500).json({ error: profError.message })
  }

  const me = profiles?.find((p) => p.id === user_id)
  const partner = profiles?.find((p) => p.id === partner_id)

  if (!me || !partner) {
    return res.status(404).json({ error: 'Profile not found' })
  }
  if (me.status === 'busy') {
    return res.status(400).json({ error: 'You are marked as busy' })
  }
  if (partner.status === 'busy' || !isCompatible(me, partner)) {
    return res.status(409).json({ error: 'This person is no longer available for your subject, date and time' })
  }

  // Reuse an existing match between the pair instead of creating a duplicate
  const { data: existing } = await supabase
    .from('matches')
    .select('*')
    .or(
      `and(user_a.eq.${user_id},user_b.eq.${partner_id}),and(user_a.eq.${partner_id},user_b.eq.${user_id})`
    )
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  if (existing) {
    return res.json({ match: existing, partner })
  }

  const { data: newMatch, error: matchError } = await supabase
    .from('matches')
    .insert({ user_a: user_id, user_b: partner_id, subject: me.subject })
    .select()
    .single()

  if (matchError) {
    return res.status(500).json({ error: matchError.message })
  }

  return res.json({ match: newMatch, partner })
})

const PORT = process.env.PORT || 4000

app.post('/messages', async (req, res) => {
  const { match_id, sender_id, content } = req.body

  if (!match_id || !sender_id || !content || !content.trim()) {
    return res.status(400).json({ error: 'match_id, sender_id, and content are required' })
  }

  const { data, error } = await supabase
    .from('messages')
    .insert({ match_id, sender_id, content: content.trim() })
    .select()
    .single()

  if (error) {
    return res.status(500).json({ error: error.message })
  }

  return res.json({ message: data })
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