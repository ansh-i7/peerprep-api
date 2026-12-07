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
  subject: string
  available_date: string
  available_from: string
  available_to: string
}

// Two people are compatible if subject and date match and their time windows overlap
const isCompatible = (a: Profile, b: Profile) =>
  a.subject === b.subject &&
  a.available_date === b.available_date &&
  a.available_from <= b.available_to &&
  a.available_to >= b.available_from

app.get('/health', (req, res) => {
  res.json({ status: 'ok', message: 'PeerPrep API is running' })
})

app.get('/', (req, res) => {
  res.json({ message: 'PeerPrep API — see /health for status' })
})

app.get('/match/:userId', async (req, res) => {
  const { userId } = req.params

  // Get the requesting user's profile
  const { data: myProfile, error: myError } = await supabase
    .from('profiles')
    .select('*')
    .eq('id', userId)
    .single()

  if (myError || !myProfile) {
    return res.status(404).json({ matched: false, error: 'Profile not found' })
  }

  // Look at past matches, newest first, and return one only if it's still compatible
  const { data: pastMatches } = await supabase
    .from('matches')
    .select('*')
    .or(`user_a.eq.${userId},user_b.eq.${userId}`)
    .order('created_at', { ascending: false })
    .limit(10)

  for (const m of pastMatches ?? []) {
    const partnerId = m.user_a === userId ? m.user_b : m.user_a
    const { data: partnerProfile } = await supabase
      .from('profiles')
      .select('*')
      .eq('id', partnerId)
      .single()

    if (partnerProfile && isCompatible(myProfile, partnerProfile)) {
      return res.json({ matched: true, match: m, partner: partnerProfile })
    }
  }

  // A busy user doesn't get new matches (existing ones above are still shown)
  if (myProfile.status === 'busy') {
    return res.json({ matched: false, busy: true })
  }

  // Find a candidate: same subject, same date, overlapping time, available, not self
  const { data: candidates, error: candError } = await supabase
    .from('profiles')
    .select('*')
    .eq('subject', myProfile.subject)
    .eq('available_date', myProfile.available_date)
    .eq('status', 'available')
    .neq('id', userId)
    .lte('available_from', myProfile.available_to)
    .gte('available_to', myProfile.available_from)

  if (candError || !candidates || candidates.length === 0) {
    return res.json({ matched: false })
  }

  const partner = candidates[0]

  const { data: newMatch, error: matchError } = await supabase
    .from('matches')
    .insert({ user_a: userId, user_b: partner.id, subject: myProfile.subject })
    .select()
    .single()

  if (matchError) {
    return res.status(500).json({ matched: false, error: matchError.message })
  }

  return res.json({ matched: true, match: newMatch, partner })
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