import { createRemoteJWKSet, jwtVerify } from "jose";
import { getDb } from "../config/db.js";
import { oid } from "../util.js";

let jwks;
const getJwks = () => (jwks ??= createRemoteJWKSet(new URL(`${process.env.AUTH_URL}/api/auth/jwks`)));

// Verifies the BetterAuth JWT, then loads the *current* user so role/ban changes apply immediately.
export async function verifyJWT(req, res, next) {
  try {
    const h = req.headers.authorization || "";
    const token = h.startsWith("Bearer ") ? h.slice(7) : null;
    if (!token) return res.status(401).json({ message: "Authentication required" });
    const { payload } = await jwtVerify(token, getJwks(), { issuer: process.env.AUTH_URL, audience: process.env.AUTH_URL });
    const db = await getDb();
    const id = oid(payload.sub || payload.id);
    const user = id && (await db.collection("users").findOne({ _id: id }));
    if (!user) return res.status(401).json({ message: "Invalid session" });
    if (user.isBanned) return res.status(403).json({ message: "Your account has been banned" });
    req.user = user;
    req.db = db;
    next();
  } catch (e) {
    res.status(401).json({ message: "Invalid or expired token" });
  }
}

export const requireRole = (...roles) => (req, res, next) =>
  roles.includes(req.user?.role) ? next() : res.status(403).json({ message: "Forbidden: insufficient role" });

export const requireApprovedSeller = (req, res, next) =>
  req.user?.role === "seller" && req.user?.sellerStatus === "approved"
    ? next()
    : res.status(403).json({ message: "Seller account not approved yet" });
