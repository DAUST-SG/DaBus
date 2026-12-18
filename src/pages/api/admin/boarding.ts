import type { NextApiRequest, NextApiResponse } from "next";
import { getBearerToken, methodNotAllowed, parseConvexError, sendError, sendSuccess } from "@/server/api";
import { convexMutation, convexQuery } from "@/server/convexClient";

// Admins and a trip's controllers (Convex checks which; see boarding.ts authorize):
// GET → trips I can scan; GET ?trip_id= → who should board; POST { trip_id, code } → check a ticket in;
// DELETE ?trip_id=&booking_id= → undo.
// Admins only: PUT { trip_id, booking_id | null } → choose the passenger scanner;
// PATCH { trip_id, add: { email, full_name } } or { trip_id, remove: user_id } → trip controllers
export default async function handler(req: NextApiRequest, res: NextApiResponse) {
  if (!["GET", "POST", "DELETE", "PUT", "PATCH"].includes(req.method || "")) {
    return methodNotAllowed(req, res, ["GET", "POST", "DELETE", "PUT", "PATCH"]);
  }

  const token = getBearerToken(req);
  if (!token) {
    return sendError(res, 401, "Unauthorized");
  }

  const tripId = String(req.query.trip_id || req.body?.trip_id || "");
  try {
    if (req.method === "GET" && !tripId) {
      return sendSuccess(res, await convexQuery("boarding:myTrips", { sessionToken: token }));
    }
    if (req.method === "PATCH") {
      const add = req.body?.add;
      return sendSuccess(
        res,
        add
          ? await convexMutation("boarding:addController", { sessionToken: token, tripId, email: String(add.email || ""), full_name: add.full_name ? String(add.full_name) : undefined })
          : await convexMutation("boarding:removeController", { sessionToken: token, tripId, userId: String(req.body?.remove || "") }),
      );
    }
    if (req.method === "GET") {
      return sendSuccess(res, await convexQuery("boarding:tripSummary", { sessionToken: token, tripId }));
    }
    if (req.method === "POST") {
      return sendSuccess(res, await convexMutation("boarding:checkIn", { sessionToken: token, tripId, code: String(req.body?.code || "") }));
    }
    if (req.method === "PUT") {
      return sendSuccess(res, await convexMutation("boarding:setScanner", { sessionToken: token, tripId, bookingId: req.body?.booking_id || null }));
    }
    return sendSuccess(res, await convexMutation("boarding:undo", { sessionToken: token, tripId, bookingId: String(req.query.booking_id || "") }));
  } catch (error) {
    const parsed = parseConvexError(error);
    return sendError(res, parsed.status, parsed.message || "Boarding check failed");
  }
}
