import "dotenv/config";
import express from "express";
import cors from "cors";
import { getDb } from "./config/db.js";
import { verifyJWT } from "./middleware/auth.js";
import publicRoutes from "./routes/public.js";
import aiRoutes from "./routes/ai.js";
import orderRoutes from "./routes/orders.js";
import accountRoutes from "./routes/account.js";
import sellerRoutes from "./routes/seller.js";
import adminRoutes from "./routes/admin.js";
import dns from "node:dns";
dns.setServers(["8.8.8.8", "1.1.1.1"]);
const app = express();
const origins = (process.env.CLIENT_URL || "http://localhost:3000").split(",").map((s) => s.trim());
app.use(cors({ origin: origins, credentials: true }));
app.use(express.json({ limit: "8mb" }));
app.get("/", (req, res) => res.json({ ok: true, name: "Bechedaw API" }));
app.use(async (req, res, next) => { try { req.db = await getDb(); next(); } catch (e) { next(e); } });

// public routes first, then authenticated ones
app.use("/api", publicRoutes);
app.use("/api/ai", aiRoutes);
app.use("/api", orderRoutes); // payment callback is public; order routes verify JWT individually
app.use("/api/seller", verifyJWT, sellerRoutes);
app.use("/api/admin", verifyJWT, adminRoutes);
app.use("/api", verifyJWT, accountRoutes);

app.use((req, res) => res.status(404).json({ message: "Route not found" }));
app.use((err, req, res, next) => {
  console.error(err);
  res.status(err.status || 500).json({ message: err.status ? err.message : "Something went wrong on the server" });
});
if (!process.env.VERCEL) app.listen(process.env.PORT || 5000, () => console.log("API on :" + (process.env.PORT || 5000)));
export default app;
