import { internalQuery, mutation, query } from "./_generated/server";
import { internal } from "./_generated/api";
import type { Doc, Id } from "./_generated/dataModel";
import { ConvexError, v } from "convex/values";
import { getCurrentUser, requireAdmin } from "./lib/guards";
import { now } from "./lib/time";
import { assertValidEmail, generateSessionToken, normalizeEmail } from "./lib/validation";
import { ticketRef } from "./tickets";
import { routeOrder } from "./checkpoints";

// Seats that should board: paid and not cancelled
const expected = (b: Doc<"bookings">) => b.payment_status === "paid" && b.status !== "cancelled";

// A passenger scanner sees "Abdoulaye F.", admins and controllers the full name
const shortName = (name?: string) => {
  const [first, ...rest] = (name || "").trim().split(/\s+/);
  return first ? `${first}${rest.length ? ` ${rest[rest.length - 1][0]}.` : ""}` : undefined;
};

const passenger = (b: Doc<"bookings">, fullNames: boolean) => {
  const name = b.personal_data_erased_at ? undefined : b.full_name;
  return {
    booking_id: b._id,
    ref: ticketRef(b._id),
    full_name: fullNames ? name : shortName(name),
    pickup_location: b.pickup_location,
    dropoff_location: b.dropoff_location,
    boarded_at: b.boarded_at ?? null,
  };
};

const tripLabel = (trip: Doc<"trips">) => `${trip.origin} → ${trip.destination}, ${trip.departure_date} ${trip.departure_time}`;

const scanArgs = {
  sessionToken: v.optional(v.string()),
  scanToken: v.optional(v.string()),
  tripId: v.optional(v.id("trips")),
};

// Who may scan: an admin (any trip), a controller (the trips assigned to them, not cancelled
// or archived), or the passenger holding a trip's scan link (that trip, while scheduled or full)
const authorize = async (ctx: any, args: { sessionToken?: string; scanToken?: string; tripId?: Id<"trips"> }) => {
  if (args.scanToken) {
    const trip: Doc<"trips"> | null =
      args.scanToken.length < 32
        ? null
        : await ctx.db.query("trips").withIndex("by_scanner_token", (q: any) => q.eq("scanner_token", args.scanToken)).unique();
    if (!trip || (trip.status !== "scheduled" && trip.status !== "full")) {
      throw new ConvexError({ status: 403, message: "This scan link is no longer valid" });
    }
    return { trip, scannedBy: undefined, isAdmin: false, fullNames: false };
  }
  const user = await getCurrentUser(ctx, args.sessionToken);
  if (!user) throw new ConvexError({ status: 401, message: "Unauthorized" });
  const trip: Doc<"trips"> | null = args.tripId ? await ctx.db.get(args.tripId) : null;
  if (user.role === "admin") {
    if (!trip) throw new ConvexError({ status: 404, message: "Trip not found" });
    return { trip, scannedBy: user._id as Id<"users">, isAdmin: true, fullNames: true };
  }
  if (user.role !== "controller" || !trip || !controls(trip, user._id)) {
    throw new ConvexError({ status: 403, message: "You are not a controller for this trip" });
  }
  return { trip, scannedBy: user._id as Id<"users">, isAdmin: false, fullNames: true };
};

const controls = (trip: Doc<"trips">, userId: Id<"users">) =>
  (trip.status === "scheduled" || trip.status === "full" || trip.status === "completed") &&
  (trip.controller_ids ?? []).includes(userId);

// Trips this person can scan, from 12 hours ago on: every one for an admin, assigned ones for a controller
export const myTrips = query({
  args: { sessionToken: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const user = await getCurrentUser(ctx, args.sessionToken);
    if (!user || (user.role !== "admin" && user.role !== "controller")) {
      throw new ConvexError({ status: 403, message: "Forbidden" });
    }
    const since = new Date(Date.now() - 12 * 3_600_000).toISOString().slice(0, 10);
    const trips = await ctx.db.query("trips").withIndex("by_departure_date", (q) => q.gte("departure_date", since)).collect();
    return trips
      .filter((t) => (user.role === "admin" ? t.status === "scheduled" || t.status === "full" || t.status === "completed" : controls(t, user._id)))
      .sort((a, b) => `${a.departure_date}${a.departure_time}`.localeCompare(`${b.departure_date}${b.departure_time}`))
      .map((t) => ({ id: t._id, origin: t.origin, destination: t.destination, departure_date: t.departure_date, departure_time: t.departure_time, status: t.status }));
  },
});

// Scan page: who should board this trip and who already has
export const tripSummary = query({
  args: scanArgs,
  handler: async (ctx, args) => {
    const { trip, isAdmin, fullNames } = await authorize(ctx, args);
    const order = await routeOrder(ctx, trip.origin);
    const bookings = await ctx.db.query("bookings").withIndex("by_trip_id", (q) => q.eq("trip_id", trip._id)).collect();
    // In the order the bus reaches each pickup stop; no stop or an unknown one last
    const stopIndex = (b: Doc<"bookings">) => order[b.pickup_location ?? ""] ?? Infinity;
    const seated = bookings
      .filter(expected)
      .sort((a, b) => stopIndex(a) - stopIndex(b) || (a.full_name ?? "").localeCompare(b.full_name ?? ""));
    const passengers = seated.map((b) => passenger(b, fullNames));
    const scanner = trip.scanner_booking_id ? seated.find((b) => b._id === trip.scanner_booking_id) : undefined;
    return {
      trip: { id: trip._id, label: tripLabel(trip) },
      boarded: passengers.filter((p) => p.boarded_at).length,
      expected: passengers.length,
      passengers,
      // Admins only: who scans for this trip, and which passengers have an email to send the link to
      scanner: isAdmin && scanner ? { booking_id: scanner._id, full_name: scanner.full_name, token: trip.scanner_token } : null,
      with_email: isAdmin ? seated.filter((b) => b.email || b.user_id).map((b) => b._id) : [],
      controllers: isAdmin
        ? (await Promise.all((trip.controller_ids ?? []).map((id) => ctx.db.get(id))))
            .filter((u): u is Doc<"users"> => !!u)
            .map((u) => ({ id: u._id, full_name: u.full_name, email: u.email }))
        : [],
    };
  },
});

// code = what the QR holds (the ticket URL), the bare ticket token, or the 8-character ref printed on the ticket
export const checkIn = mutation({
  args: { ...scanArgs, code: v.string() },
  handler: async (ctx, args) => {
    const { trip, scannedBy, fullNames } = await authorize(ctx, args);
    const code = args.code.trim();
    const token = code.match(/\/ticket\/([A-Za-z0-9]+)/)?.[1] ?? (code.length >= 32 ? code : null);

    let booking: Doc<"bookings"> | null | undefined;
    if (token) {
      booking = await ctx.db.query("bookings").withIndex("by_ticket_token", (q) => q.eq("ticket_token", token)).unique();
    } else {
      // A ref is only unique enough within one trip
      const ref = code.toUpperCase();
      const tripBookings = await ctx.db.query("bookings").withIndex("by_trip_id", (q) => q.eq("trip_id", trip._id)).collect();
      booking = tripBookings.find((b) => ticketRef(b._id) === ref);
    }
    if (!booking) return { result: "not_found" as const };

    const info = passenger(booking, fullNames);
    if (booking.trip_id !== trip._id) {
      const other = await ctx.db.get(booking.trip_id);
      return { result: "wrong_trip" as const, ...info, trip_label: other ? tripLabel(other) : null };
    }
    if (booking.status === "cancelled") return { result: "cancelled" as const, ...info };
    if (booking.payment_status !== "paid") return { result: "not_paid" as const, ...info };
    if (booking.boarded_at) return { result: "already" as const, ...info };

    const boardedAt = now();
    // boarded_by stays empty when the trip's passenger scanner checked them in
    await ctx.db.patch(booking._id, { boarded_at: boardedAt, boarded_by: scannedBy });
    return { result: "ok" as const, ...info, boarded_at: boardedAt };
  },
});

// For a scan made by mistake
export const undo = mutation({
  args: { ...scanArgs, bookingId: v.id("bookings") },
  handler: async (ctx, args) => {
    const { trip } = await authorize(ctx, args);
    const booking = await ctx.db.get(args.bookingId);
    if (!booking || booking.trip_id !== trip._id) {
      throw new ConvexError({ status: 404, message: "Booking not found on this trip" });
    }
    await ctx.db.patch(booking._id, { boarded_at: undefined, boarded_by: undefined });
    return { undone: true };
  },
});

// Admin picks the passenger who scans this trip (null removes them). A new link is made each
// time, so the previous one stops working, and it is emailed when the passenger has an address.
export const setScanner = mutation({
  args: { sessionToken: v.optional(v.string()), tripId: v.id("trips"), bookingId: v.union(v.id("bookings"), v.null()) },
  handler: async (ctx, args) => {
    await requireAdmin(ctx, args.sessionToken);
    const trip = await ctx.db.get(args.tripId);
    if (!trip) throw new ConvexError({ status: 404, message: "Trip not found" });
    if (!args.bookingId) {
      await ctx.db.patch(trip._id, { scanner_booking_id: undefined, scanner_token: undefined });
      return { token: null, emailed: false };
    }
    const booking = await ctx.db.get(args.bookingId);
    if (!booking || booking.trip_id !== trip._id || !expected(booking)) {
      throw new ConvexError({ status: 400, message: "Choose a paid passenger of this trip" });
    }
    const token = generateSessionToken() as string;
    await ctx.db.patch(trip._id, { scanner_booking_id: booking._id, scanner_token: token });
    const user = booking.user_id ? await ctx.db.get(booking.user_id) : null;
    const emailed = !!(booking.email || user?.email);
    if (emailed) await ctx.scheduler.runAfter(0, internal.scannerEmail.send, { tripId: trip._id, token });
    return { token, emailed };
  },
});

export const scannerEmailContext = internalQuery({
  args: { tripId: v.id("trips") },
  handler: async (ctx, args) => {
    const trip = await ctx.db.get(args.tripId);
    const booking = trip?.scanner_booking_id ? await ctx.db.get(trip.scanner_booking_id) : null;
    if (!trip || !booking) return null;
    const user = booking.user_id ? await ctx.db.get(booking.user_id) : null;
    return {
      token: trip.scanner_token,
      email: booking.email || user?.email,
      first_name: (booking.full_name || "").trim().split(/\s+/)[0] || "",
      trip: { origin: trip.origin, destination: trip.destination, departure_date: trip.departure_date, departure_time: trip.departure_time },
    };
  },
});

// Admin adds a controller to a trip by email. A new address becomes a controller account;
// a student's account becomes a controller (they can still book). They are emailed how to sign in.
export const addController = mutation({
  args: { sessionToken: v.optional(v.string()), tripId: v.id("trips"), email: v.string(), full_name: v.optional(v.string()) },
  handler: async (ctx, args) => {
    await requireAdmin(ctx, args.sessionToken);
    const trip = await ctx.db.get(args.tripId);
    if (!trip) throw new ConvexError({ status: 404, message: "Trip not found" });
    const email = normalizeEmail(args.email);
    try {
      assertValidEmail(email);
    } catch {
      throw new ConvexError({ status: 400, message: "Enter a valid email address" });
    }
    const fullName = args.full_name?.trim() || undefined;

    let user = await ctx.db.query("users").withIndex("by_email", (q) => q.eq("email", email)).unique();
    if (user?.role === "admin") {
      throw new ConvexError({ status: 400, message: "This person is an admin: admins can already scan every trip" });
    }
    if (!user) {
      const id = await ctx.db.insert("users", { email, full_name: fullName, phone: "", role: "controller", created_at: now(), updated_at: now() });
      user = (await ctx.db.get(id))!;
    } else if (user.role !== "controller" || (fullName && !user.full_name)) {
      await ctx.db.patch(user._id, { role: "controller", full_name: user.full_name || fullName, updated_at: now() });
    }

    const ids = trip.controller_ids ?? [];
    if (!ids.includes(user._id)) {
      await ctx.db.patch(trip._id, { controller_ids: [...ids, user._id], updated_at: now() });
      await ctx.scheduler.runAfter(0, internal.scannerEmail.sendController, { tripId: trip._id, userId: user._id });
    }
    return { id: user._id, email };
  },
});

// Takes them off this trip only; their account stays a controller for other trips
export const removeController = mutation({
  args: { sessionToken: v.optional(v.string()), tripId: v.id("trips"), userId: v.id("users") },
  handler: async (ctx, args) => {
    await requireAdmin(ctx, args.sessionToken);
    const trip = await ctx.db.get(args.tripId);
    if (!trip) throw new ConvexError({ status: 404, message: "Trip not found" });
    await ctx.db.patch(trip._id, { controller_ids: (trip.controller_ids ?? []).filter((id) => id !== args.userId), updated_at: now() });
    return { removed: true };
  },
});

export const controllerEmailContext = internalQuery({
  args: { tripId: v.id("trips"), userId: v.id("users") },
  handler: async (ctx, args) => {
    const [trip, user] = await Promise.all([ctx.db.get(args.tripId), ctx.db.get(args.userId)]);
    if (!trip || !user || !(trip.controller_ids ?? []).includes(user._id)) return null;
    return {
      email: user.email,
      first_name: (user.full_name || "").trim().split(/\s+/)[0] || "",
      trip: { origin: trip.origin, destination: trip.destination, departure_date: trip.departure_date, departure_time: trip.departure_time },
    };
  },
});
