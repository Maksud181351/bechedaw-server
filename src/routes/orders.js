import { Router } from "express";
import Stripe from "stripe";
import { randomUUID } from "crypto";
import { wrap, oid, bad, notify, PUBLIC_STATUSES } from "../util.js";
import { verifyJWT } from "../middleware/auth.js";
import { getDb } from "../config/db.js";

const r = Router();
const stripe = () => new Stripe(process.env.STRIPE_SECRET_KEY);
const clientUrl = () => (process.env.CLIENT_URL || "").split(",")[0];
const evt = (status) => ({ status, at: new Date() });

// ---- Payment callback (called by Stripe redirect; verified server-side) ----
r.get("/payments/callback", wrap(async (req, res) => {
  const db = await getDb();
  const { session_id } = req.query;
  const fail = (orderId, why) => res.redirect(`${clientUrl()}/payment/cancel?order=${orderId || ""}&reason=${encodeURIComponent(why)}`);
  if (!session_id) return fail("", "missing session");
  const session = await stripe().checkout.sessions.retrieve(String(session_id));
  const order = await db.collection("orders").findOne({ _id: oid(session.metadata?.orderId) });
  if (!order) return fail("", "order not found");
  if (order.paymentStatus === "paid") return res.redirect(`${clientUrl()}/payment/success?order=${order._id}`); // idempotent
  if (session.payment_status !== "paid") {
    await db.collection("payments").updateOne({ transactionId: `failed_${session.id}` }, { $setOnInsert: { orderId: order._id, amount: order.amount, method: "stripe", status: "failed", gatewayResponse: { id: session.id, status: session.payment_status }, createdAt: new Date() } }, { upsert: true });
    await db.collection("orders").updateOne({ _id: order._id }, { $set: { paymentStatus: "failed", updatedAt: new Date() } });
    return fail(order._id, "payment not completed");
  }
  // server-side amount check: must equal DB amount
  if (session.amount_total !== Math.round(order.amount * 100)) return fail(order._id, "amount mismatch");
  // atomically claim the listing so two buyers cannot both succeed
  const claimed = await db.collection("listings").findOneAndUpdate({ _id: order.listingId, status: { $in: PUBLIC_STATUSES } }, { $set: { status: "sold", updatedAt: new Date() } });
  if (!claimed) {
    await stripe().refunds.create({ payment_intent: session.payment_intent });
    await db.collection("orders").updateOne({ _id: order._id }, { $set: { status: "cancelled", paymentStatus: "refunded", updatedAt: new Date() } });
    return fail(order._id, "item was just sold; you were refunded");
  }
  try {
    await db.collection("payments").insertOne({ orderId: order._id, transactionId: String(session.payment_intent), amount: order.amount, method: "stripe", status: "paid", gatewayResponse: { sessionId: session.id, paymentIntent: session.payment_intent, currency: session.currency }, createdAt: new Date() });
  } catch (e) { if (e.code !== 11000) throw e; }
  await db.collection("orders").updateOne({ _id: order._id }, { $set: { paymentStatus: "paid", status: "confirmed", updatedAt: new Date() }, $push: { timeline: evt("confirmed") } });
  await db.collection("orders").updateMany({ listingId: order.listingId, _id: { $ne: order._id }, paymentStatus: "unpaid" }, { $set: { status: "cancelled", updatedAt: new Date() } });
  await notify(db, order.buyerId, "payment", "Payment successful for " + order.listingTitle, `/dashboard/user/orders/${order._id}`);
  await notify(db, order.sellerId, "order", "New order received: " + order.listingTitle, "/dashboard/seller/sales");
  res.redirect(`${clientUrl()}/payment/success?order=${order._id}`);
}));


r.post("/orders/checkout", verifyJWT, wrap(async (req, res) => {
  const { listingId, shippingAddress } = req.body;
  const sa = shippingAddress || {};
  if (!sa.name?.trim() || !sa.phone?.trim() || !sa.address?.trim() || !sa.city?.trim()) return bad(res, "Complete shipping details are required");
  const listing = await req.db.collection("listings").findOne({ _id: oid(listingId), isDeleted: { $ne: true } });
  if (!listing || !PUBLIC_STATUSES.includes(listing.status)) return bad(res, "This listing is not available", 404);
  if (listing.sellerId.equals(req.user._id)) return bad(res, "You cannot buy your own listing");
  const seller = await req.db.collection("users").findOne({ _id: listing.sellerId });
  if (!seller || seller.isBanned) return bad(res, "Seller unavailable");
  const base = { buyerId: req.user._id, sellerId: listing.sellerId, listingId: listing._id, listingTitle: listing.title, listingImage: listing.images?.[0] || null, amount: listing.price, shippingAddress: sa };
  // reuse an open unpaid order for this buyer/listing; amount always comes from the DB
  let order = await req.db.collection("orders").findOne({ buyerId: req.user._id, listingId: listing._id, paymentStatus: { $in: ["unpaid", "failed"] }, status: "pending" });
  if (order) await req.db.collection("orders").updateOne({ _id: order._id }, { $set: { ...base, paymentStatus: "unpaid", updatedAt: new Date() } });
  else {
    const ins = await req.db.collection("orders").insertOne({ ...base, status: "pending", paymentStatus: "unpaid", timeline: [evt("pending")], createdAt: new Date(), updatedAt: new Date() });
    order = { _id: ins.insertedId };
  }
  const session = await stripe().checkout.sessions.create({
    mode: "payment",
    line_items: [{ quantity: 1, price_data: { currency: process.env.STRIPE_CURRENCY || "bdt", unit_amount: Math.round(listing.price * 100), product_data: { name: listing.title, images: listing.images?.[0] ? [listing.images[0]] : [] } } }],
    metadata: { orderId: String(order._id) },
    customer_email: req.user.email,
    success_url: `${process.env.SERVER_URL}/api/payments/callback?session_id={CHECKOUT_SESSION_ID}`,
    cancel_url: `${clientUrl()}/payment/cancel?order=${order._id}`,
  }, { idempotencyKey: `${order._id}-${randomUUID()}` });
  res.json({ url: session.url, orderId: order._id });
}));

r.get("/orders/mine", verifyJWT, wrap(async (req, res) =>
  res.json(await req.db.collection("orders").find({ buyerId: req.user._id }).sort({ createdAt: -1 }).toArray())));

r.get("/orders/:id", verifyJWT, wrap(async (req, res) => {
  const id = oid(req.params.id);
  const [o] = id ? await req.db.collection("orders").aggregate([
    { $match: { _id: id } },
    { $lookup: { from: "users", localField: "sellerId", foreignField: "_id", as: "seller" } },
    { $lookup: { from: "users", localField: "buyerId", foreignField: "_id", as: "buyer" } },
    { $lookup: { from: "payments", localField: "_id", foreignField: "orderId", as: "payments" } },
    { $lookup: { from: "reviews", localField: "_id", foreignField: "orderId", as: "review" } },
    { $addFields: { seller: { $first: "$seller" }, buyer: { $first: "$buyer" }, review: { $first: "$review" } } },
    { $project: { "seller.wishlist": 0, "buyer.wishlist": 0 } },
  ]).toArray() : [];
  const me = req.user;
  if (!o || !(me.role === "admin" || o.buyerId.equals(me._id) || o.sellerId.equals(me._id))) return bad(res, "Order not found", 404);
  res.json(o);
}));

r.patch("/orders/:id/deliver", verifyJWT, wrap(async (req, res) => {
  const o = await req.db.collection("orders").findOne({ _id: oid(req.params.id), buyerId: req.user._id });
  if (!o) return bad(res, "Order not found", 404);
  if (o.status !== "shipped") return bad(res, "Order can be marked delivered only after the seller ships it");
  await req.db.collection("orders").updateOne({ _id: o._id }, { $set: { status: "delivered", updatedAt: new Date() }, $push: { timeline: evt("delivered") } });
  await notify(req.db, o.sellerId, "order", `Order for ${o.listingTitle} was marked delivered`, "/dashboard/seller/sales");
  res.json({ ok: true });
}));
r.patch("/orders/:id/cancel", verifyJWT, wrap(async (req, res) => {
  const o = await req.db.collection("orders").findOne({ _id: oid(req.params.id), buyerId: req.user._id });
  if (!o) return bad(res, "Order not found", 404);
  if (o.paymentStatus === "paid" || o.status !== "pending") return bad(res, "Only unpaid pending orders can be cancelled");
  await req.db.collection("orders").updateOne({ _id: o._id }, { $set: { status: "cancelled", updatedAt: new Date() }, $push: { timeline: evt("cancelled") } });
  res.json({ ok: true });
}));
export default r;
