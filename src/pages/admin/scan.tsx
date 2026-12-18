import { useEffect, useState } from 'react'
import { useRouter } from 'next/router'
import Head from 'next/head'
import Link from 'next/link'
import api from '@/lib/api'
import { useAuth } from '@/context/AuthContext'
import { formatTripDate } from '@/lib/time'
import BoardingScanner, { ScanSummary } from '@/components/BoardingScanner'

// Trips this person can scan (boarding:myTrips): all for admins, assigned ones for controllers
type ScanTrip = { id: string; origin: string; destination: string; departure_date: string; departure_time: string }
const departureMs = (t: ScanTrip) => Date.parse(`${t.departure_date}T${t.departure_time}:00Z`)

export default function ScanPage() {
  const router = useRouter()
  const { user, loading: authLoading } = useAuth()
  const [trips, setTrips] = useState<ScanTrip[]>([])
  const [tripId, setTripId] = useState('')
  const [summary, setSummary] = useState<ScanSummary | null>(null)
  const [reloadKey, setReloadKey] = useState(0)
  const [chosen, setChosen] = useState('')
  const [savingScanner, setSavingScanner] = useState(false)
  const [scannerMessage, setScannerMessage] = useState<string | null>(null)
  const [newController, setNewController] = useState({ email: '', full_name: '' })
  const [controllerMessage, setControllerMessage] = useState<string | null>(null)
  const isAdmin = user?.role === 'admin'
  const canScan = isAdmin || user?.role === 'controller'

  useEffect(() => {
    if (!authLoading && !canScan) router.push('/login')
  }, [canScan, authLoading, router])

  useEffect(() => {
    if (!canScan || !router.isReady) return
    api.get<{ success: boolean; data: ScanTrip[] }>('/admin/boarding').then((response) => {
      const soon = (response.data.data || []).filter((t) => departureMs(t) > Date.now() - 12 * 3_600_000)
      setTrips(soon)
      const wanted = typeof router.query.trip === 'string' ? router.query.trip : ''
      setTripId(soon.some((t) => t.id === wanted) ? wanted : soon[0]?.id || '')
    })
  }, [canScan, router.isReady])

  useEffect(() => {
    setChosen('')
    setScannerMessage(null)
    setControllerMessage(null)
  }, [tripId])

  const changeControllers = async (body: { add: { email: string; full_name: string } } | { remove: string }) => {
    setControllerMessage(null)
    try {
      await api.patch('/admin/boarding', { trip_id: tripId, ...body })
      if ('add' in body) {
        setNewController({ email: '', full_name: '' })
        setControllerMessage('Added. They were emailed how to sign in.')
      }
      setReloadKey((k) => k + 1)
    } catch (err) {
      setControllerMessage((err as { response?: { data?: { error?: string } } }).response?.data?.error || 'Could not save')
    }
  }

  const scanLink = summary?.scanner?.token ? `${window.location.origin}/scan/${summary.scanner.token}` : null

  const setScanner = async (bookingId: string | null) => {
    setSavingScanner(true)
    setScannerMessage(null)
    try {
      const response = await api.put<{ success: boolean; data: { token: string | null; emailed: boolean } }>('/admin/boarding', {
        trip_id: tripId,
        booking_id: bookingId,
      })
      const { token, emailed } = response.data.data
      setScannerMessage(
        !token ? 'Scanner removed: the old link no longer works.'
          : emailed ? 'Scan link emailed. You can also copy it below.'
          : 'This passenger has no email: copy the link below and send it to them.',
      )
      setChosen('')
      setReloadKey((k) => k + 1)
    } catch (err) {
      setScannerMessage((err as { response?: { data?: { error?: string } } }).response?.data?.error || 'Could not save the scanner')
    } finally {
      setSavingScanner(false)
    }
  }

  const copyLink = async () => {
    if (!scanLink) return
    try {
      await navigator.clipboard.writeText(scanLink)
      setScannerMessage('Link copied.')
    } catch {
      setScannerMessage(scanLink)
    }
  }

  const trip = trips.find((t) => t.id === tripId)

  return (
    <>
      <Head>
        <title>Boarding - DaBus</title>
      </Head>
      <div className="max-w-lg mx-auto space-y-4 animate-fade-in">
        <div className="flex items-center justify-between gap-3">
          <h1 className="font-display text-2xl font-bold text-txt-primary">Boarding</h1>
          {isAdmin && <Link href="/admin" className="text-sm text-txt-muted hover:text-txt-secondary">Dashboard</Link>}
        </div>

        <select className="input-dark" value={tripId} onChange={(e) => setTripId(e.target.value)}>
          {trips.length === 0 && <option value="">{isAdmin ? 'No trips departing soon' : 'No trips assigned to you right now'}</option>}
          {trips.map((t) => (
            <option key={t.id} value={t.id}>
              {t.origin} → {t.destination} · {formatTripDate(t.departure_date, { day: 'numeric', month: 'short' })} {t.departure_time}
            </option>
          ))}
        </select>

        {isAdmin && trip && summary && (
          <div className="glass rounded-2xl p-4 space-y-3">
            <div>
              <p className="text-[10px] font-semibold text-txt-muted uppercase tracking-widest">Controllers</p>
              <p className="text-xs text-txt-muted mt-1">
                People who check tickets for this trip with their own sign-in. They don&apos;t need to be admins or passengers,
                and they only see the trips you add them to.
              </p>
            </div>
            {summary.controllers.map((c) => (
              <div key={c.id} className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm text-txt-primary">
                  {c.full_name || c.email} {c.full_name && <span className="text-xs text-txt-muted">{c.email}</span>}
                </p>
                <button type="button" className="text-xs text-txt-muted hover:underline" onClick={() => changeControllers({ remove: c.id })}>
                  Remove
                </button>
              </div>
            ))}
            <form
              className="flex flex-col sm:flex-row gap-2"
              onSubmit={(e) => {
                e.preventDefault()
                changeControllers({ add: newController })
              }}
            >
              <input
                type="text"
                className="input-dark"
                placeholder="Name"
                value={newController.full_name}
                onChange={(e) => setNewController({ ...newController, full_name: e.target.value })}
              />
              <input
                type="email"
                required
                className="input-dark"
                placeholder="Email"
                value={newController.email}
                onChange={(e) => setNewController({ ...newController, email: e.target.value })}
              />
              <button type="submit" className="px-4 py-2 rounded-xl bg-accent text-surface-primary text-sm font-medium whitespace-nowrap">
                Add
              </button>
            </form>
            {controllerMessage && <p className="text-xs text-txt-secondary">{controllerMessage}</p>}
          </div>
        )}

        {isAdmin && trip && summary && (
          <div className="glass rounded-2xl p-4 space-y-3">
            <div>
              <p className="text-[10px] font-semibold text-txt-muted uppercase tracking-widest">Ticket scanner</p>
              <p className="text-xs text-txt-muted mt-1">
                A passenger of this trip who checks tickets at the door. They get a private link, for this trip only,
                that works until the trip is completed.
              </p>
            </div>
            {summary.scanner && (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm text-txt-primary">{summary.scanner.full_name || 'Passenger'}</p>
                <div className="flex gap-3 text-xs">
                  <button type="button" className="text-accent hover:underline" onClick={copyLink}>Copy link</button>
                  <button type="button" className="text-txt-muted hover:underline" disabled={savingScanner} onClick={() => setScanner(null)}>Remove</button>
                </div>
              </div>
            )}
            {summary.passengers.length > 0 && (
              <div className="flex gap-2">
                <select className="input-dark" value={chosen} onChange={(e) => setChosen(e.target.value)}>
                  <option value="">{summary.scanner ? 'Choose someone else…' : 'Choose a passenger…'}</option>
                  {summary.passengers
                    .filter((p) => p.booking_id !== summary.scanner?.booking_id)
                    .map((p) => (
                      <option key={p.booking_id} value={p.booking_id}>
                        {p.full_name || 'Passenger'}{p.pickup_location ? ` · ${p.pickup_location}` : ''}
                        {summary.with_email.includes(p.booking_id) ? '' : ' (no email)'}
                      </option>
                    ))}
                </select>
                <button
                  type="button"
                  disabled={!chosen || savingScanner}
                  onClick={() => setScanner(chosen)}
                  className="px-4 rounded-xl bg-accent text-surface-primary text-sm font-medium whitespace-nowrap disabled:opacity-50"
                >
                  Send link
                </button>
              </div>
            )}
            {scannerMessage && <p className="text-xs text-txt-secondary break-all">{scannerMessage}</p>}
          </div>
        )}

        {tripId && <BoardingScanner endpoint="/admin/boarding" tripId={tripId} reloadKey={reloadKey} onSummary={setSummary} />}
      </div>
    </>
  )
}
