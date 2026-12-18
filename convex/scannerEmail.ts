import { internalAction } from "./_generated/server";
import { internal } from "./_generated/api";
import { v } from "convex/values";

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

// Sends the chosen passenger their private scan link for one trip (see boarding:setScanner)
export const send = internalAction({
  args: { tripId: v.id("trips"), token: v.string() },
  handler: async (ctx, args) => {
    const data = await ctx.runQuery(internal.boarding.scannerEmailContext, { tripId: args.tripId });
    // Skip if the admin picked someone else before this ran
    if (!data || !data.email || data.token !== args.token) return;

    const apiKey = process.env.RESEND_API_KEY;
    const from = process.env.DABUS_FROM_EMAIL || process.env.RESEND_FROM_EMAIL;
    const base = process.env.APP_BASE_URL;
    if (!apiKey || !from || !base) {
      const message = "Scan link email not sent: set RESEND_API_KEY, DABUS_FROM_EMAIL and APP_BASE_URL in Convex env";
      console.warn(message);
      await ctx.runMutation(internal.problems.report, { kind: "email", message });
      return;
    }

    const { trip } = data;
    const link = `${base.replace(/\/$/, "")}/scan/${args.token}`;
    const day = new Date(`${trip.departure_date}T00:00:00Z`).toLocaleDateString("en-US", {
      weekday: "long", day: "numeric", month: "long", timeZone: "Africa/Dakar",
    });
    const html = `
      <p>Hi ${escapeHtml(data.first_name)},</p>
      <p>The DaBus team asked you to check tickets for your trip:</p>
      <p style="font-size:16px"><strong>${escapeHtml(trip.origin)} → ${escapeHtml(trip.destination)}</strong><br>
        ${escapeHtml(day)} at ${escapeHtml(trip.departure_time)} (Dakar time)</p>
      <p>When passengers board, <a href="${link}"><strong>open the scanner</strong></a> on your phone and scan each ticket's QR code.
        It shows who is valid and who hasn't boarded yet.</p>
      <p>This link is only for you and only for this trip. It stops working when the trip ends.</p>
      <p>Thank you!<br>The DaBus team — DAUST Student Government</p>`;

    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from,
        to: [data.email],
        subject: `Check tickets for DaBus ${trip.origin} → ${trip.destination}, ${day}`,
        html,
      }),
    });
    if (!response.ok) {
      // The admin was told the link was emailed; they can still copy it from the Boarding page
      const message = `Scan link email failed for trip ${trip.origin} → ${trip.destination} ${trip.departure_date} (${data.email}): ${await response.text()}`;
      console.error(message);
      await ctx.runMutation(internal.problems.report, { kind: "email", message });
    }
  },
});

// Tells a controller an admin added them to a trip, and how to sign in (see boarding:addController)
export const sendController = internalAction({
  args: { tripId: v.id("trips"), userId: v.id("users") },
  handler: async (ctx, args) => {
    const data = await ctx.runQuery(internal.boarding.controllerEmailContext, args);
    if (!data) return;

    const apiKey = process.env.RESEND_API_KEY;
    const from = process.env.DABUS_FROM_EMAIL || process.env.RESEND_FROM_EMAIL;
    const base = process.env.APP_BASE_URL;
    if (!apiKey || !from || !base) {
      const message = "Controller email not sent: set RESEND_API_KEY, DABUS_FROM_EMAIL and APP_BASE_URL in Convex env";
      console.warn(message);
      await ctx.runMutation(internal.problems.report, { kind: "email", message });
      return;
    }

    const { trip } = data;
    const login = `${base.replace(/\/$/, "")}/login`;
    const day = new Date(`${trip.departure_date}T00:00:00Z`).toLocaleDateString("en-US", {
      weekday: "long", day: "numeric", month: "long", timeZone: "Africa/Dakar",
    });
    const html = `
      <p>Hi${data.first_name ? ` ${escapeHtml(data.first_name)}` : ""},</p>
      <p>The DaBus team added you as a ticket controller for this trip:</p>
      <p style="font-size:16px"><strong>${escapeHtml(trip.origin)} → ${escapeHtml(trip.destination)}</strong><br>
        ${escapeHtml(day)} at ${escapeHtml(trip.departure_time)} (Dakar time)</p>
      <p>To check tickets, <a href="${login}"><strong>sign in to DaBus</strong></a> with this email address
        (${escapeHtml(data.email)}): we'll email you a sign-in link, no password needed. Then open <strong>Scan tickets</strong>.</p>
      <p>Thank you!<br>The DaBus team — DAUST Student Government</p>`;

    const response = await fetch("https://api.resend.com/emails", {
      method: "POST",
      headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        from,
        to: [data.email],
        subject: `You're checking tickets for DaBus ${trip.origin} → ${trip.destination}, ${day}`,
        html,
      }),
    });
    if (!response.ok) {
      const message = `Controller email failed for trip ${trip.origin} → ${trip.destination} ${trip.departure_date} (${data.email}): ${await response.text()}`;
      console.error(message);
      await ctx.runMutation(internal.problems.report, { kind: "email", message });
    }
  },
});
