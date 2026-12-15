import { getStore } from "@netlify/blobs"
import { createClient } from "@supabase/supabase-js"

export const config = { schedule: "*/5 * * * *" }
const minute = 60000
const localDay = ms => new Date(ms + 120*minute).toISOString().slice(0,10)

function plan(b, now, since) {
  if (!b.id || !b.whatsapp_opt_in || b.status !== "confirmed" || b.manual_flag || b.needs_reply) return
  const consent = Date.parse(b.whatsapp_opt_in_at)
  if (!(consent >= since && consent <= now)) return
  const day = Date.parse(b.date+"T00:00:00+02:00")
  const slot = day + (Number(b.hour)*60 + Number(b.minute))*minute
  if (!(slot > now && slot > consent)) return
  const to = String(b.phone).replace(/[\s()+-]/g,"").replace(/^0/,"27")
  if (!/^27[678]\d{8}$/.test(to)) return
  const first = String(b.name || "").trim().split(/\s+/)[0]
  if (!first || first.length > 50) return
  const age = now - consent
  const morning = now >= day+480*minute && now < day+540*minute && consent < day && age >= 60*minute
  if (!morning && age >= 60*minute) return
  const name = morning ? "youfemism_morning_reminder_v1" : "youfemism_booking_confirmation_v1"
  const time = new Date(slot+120*minute).toISOString().slice(11,16)
  const parameters = [first,b.date.split("-").reverse().join("/"),time].map(text=>({type:"text",text}))
  return { messaging_product:"whatsapp",to,type:"template",
    template:{name,language:{code:"en_ZA"},components:[{type:"body",parameters}]} }
}

// Set WA_START_UTC to the authorised rollout time. Keep disabled until reviewed.
// WA_BOOKINGS_KEY should have read access only to the required booking fields.
export default async () => {
  const env = process.env
  if (env.CONTEXT !== "production" || env.WA_ENABLED !== "true") return
  const since = Date.parse(env.WA_START_UTC)
  if (!Number.isFinite(since) || !env.WA_BOOKINGS_KEY || !env.WA_META_TOKEN) throw Error("WhatsApp configuration incomplete")
  const db = createClient("https://qgueglrjpgqigxeripwt.supabase.co",env.WA_BOOKINGS_KEY)
  const store = getStore({name:"appointment-notices",consistency:"strong"})
  const now = Date.now()
  const fields = "id,name,phone,date,hour,minute,status,manual_flag,needs_reply,whatsapp_opt_in,whatsapp_opt_in_at"
  const {data,error} = await db.from("bookings").select(fields).eq("status","confirmed")
    .eq("whatsapp_opt_in",true).gte("date",localDay(now))
    .or("date.eq."+localDay(now)+",whatsapp_opt_in_at.gte."+new Date(now-60*minute).toISOString())
  if (error) throw Error("Booking lookup failed")
  for (const b of data) {
    const payload = plan(b,Date.now(),since)
    if (!payload) continue
    const key = encodeURIComponent(b.id)+"-"+payload.template.name
    // Reserve first. Ambiguous failures require manual review, never blind retries.
    const claim = await store.set(key,"reserved",{onlyIfNew:true})
    if (!claim.modified) continue
    try {
      const latest = await db.from("bookings").select(fields).eq("id",b.id).maybeSingle()
      if (latest.error || !latest.data || JSON.stringify(plan(latest.data,Date.now(),since)) !== JSON.stringify(payload)) {
        await store.set(key,"skipped")
        continue
      }
      const response = await fetch("https://graph.facebook.com/v23.0/100702972659806/messages",{
        method:"POST",headers:{Authorization:"Bearer "+env.WA_META_TOKEN,"Content-Type":"application/json"},
        body:JSON.stringify(payload),signal:AbortSignal.timeout(5000)
      })
      await store.set(key,response.ok?"accepted":"review-"+response.status)
      if (!response.ok) console.error("WhatsApp request failed",response.status)
    } catch {
      console.error("Review reserved WhatsApp notice before retrying")
    }
  }
}
