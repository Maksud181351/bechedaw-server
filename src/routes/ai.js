import { Router } from "express";
import { wrap, bad, esc, PUBLIC_STATUSES } from "../util.js";
const r = Router();

const FAQ = `Platform facts:
- Buyers browse approved listings, click Buy Now, confirm shipping, pay securely via Stripe; the order becomes "confirmed".
- Sellers must be approved by an admin before listing. Each new listing is reviewed by an admin before it appears publicly.
- Seller ships the item; the buyer marks it delivered; then the buyer can leave one review per order.
- Conditions: new, like-new, used, refurbished.
- Payments are verified on the server. Refunds are handled by admins.
- Users can apply to become a seller from the "Become a Seller" page.`;

const STOP = new Set(["i", "need", "want", "a", "an", "the", "in", "under", "below", "for", "to", "me", "find", "looking", "used", "new", "with", "and", "of", "on", "my", "is", "are", "any", "have", "show", "buy", "bdt", "tk", "price", "less", "than", "cheap", "good"]);

r.post("/chat", wrap(async (req, res) => {
  const msgs = Array.isArray(req.body.messages) ? req.body.messages.slice(-10) : [];
  const last = [...msgs].reverse().find((m) => m.role === "user")?.content?.toString().slice(0, 500);
  if (!last) return bad(res, "Message is required");
  if (!process.env.GEMINI_API_KEY) return bad(res, "AI assistant is not configured", 503);

  // 1) retrieve REAL candidate listings from the DB
  const words = last.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter((w) => w.length > 2 && !STOP.has(w)).slice(0, 6);
  const budget = last.match(/(?:under|below|less than|within|max|upto|up to)\s*(?:bdt|tk|৳)?\s*([\d,]+)\s*(k)?/i);
  const maxPrice = budget ? parseInt(budget[1].replace(/,/g, "")) * (budget[2] ? 1000 : 1) : null;
  const q = { status: { $in: PUBLIC_STATUSES }, isDeleted: { $ne: true } };
  if (maxPrice) q.price = { $lte: maxPrice };
  if (words.length) q.$or = words.flatMap((w) => [{ title: { $regex: esc(w), $options: "i" } }, { description: { $regex: esc(w), $options: "i" } }, { location: { $regex: esc(w), $options: "i" } }]);
  let found = await req.db.collection("listings").aggregate([
    { $match: q }, { $sort: { views: -1 } }, { $limit: 6 },
    { $lookup: { from: "categories", localField: "categoryId", foreignField: "_id", as: "c" } },
    { $project: { title: 1, price: 1, condition: 1, location: 1, image: { $first: "$images" }, category: { $first: "$c.name" } } },
  ]).toArray();
  const cats = (await req.db.collection("categories").find({ isActive: { $ne: false } }).project({ name: 1 }).toArray()).map((c) => c.name);

  const system = `You are "Bechedaw Assistant", a shopping helper for Bechedaw.com, a pre-owned goods marketplace in Bangladesh.
RULES: Recommend ONLY listings from the JSON list below. Never invent listings, prices, availability or sellers. If nothing matches, say so and suggest browsing categories or adjusting the budget/location. Prices are in BDT. Be concise and friendly. Refer to listings by exact title.
Available categories: ${cats.join(", ") || "none yet"}.
${FAQ}
Matching listings (safe public data): ${JSON.stringify(found.map(({ _id, title, price, condition, location, category }) => ({ id: String(_id), title, price, condition, location, category })))}`;

  const contents = msgs.filter((m) => m.content).map((m) => ({ role: m.role === "assistant" ? "model" : "user", parts: [{ text: String(m.content).slice(0, 500) }] }));
  const model = process.env.GEMINI_MODEL || "gemini-2.0-flash";
  const resp = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
    body: JSON.stringify({ systemInstruction: { parts: [{ text: system }] }, contents, generationConfig: { temperature: 0.4, maxOutputTokens: 600 } }),
  });
  if (!resp.ok) return bad(res, "The assistant is temporarily unavailable. Please try again.", 502);
  const data = await resp.json();
  const reply = data?.candidates?.[0]?.content?.parts?.map((p) => p.text).join("") || "Sorry, I couldn't come up with an answer.";
  // only surface cards for listings the model actually mentioned
  found = found.filter((l) => reply.toLowerCase().includes(l.title.toLowerCase())).slice(0, 4);
  res.json({ reply, listings: found });
}));
export default r;
