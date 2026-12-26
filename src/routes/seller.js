import { Router } from "express";
import { wrap, oid, bad, notify, monthly } from "../util.js";
import { requireApprovedSeller, requireRole } from "../middleware/auth.js";
const r = Router();
r.use(requireRole("seller"), requireApprovedSeller);

const CONDITIONS = ["new", "like-new", "used", "refurbished"];
async function validate(db, b, partial = false) {
  const errs = [];
  const out = {};
  if (!partial || b.title !== undefined) { if (!b.title || b.title.trim().length < 3) errs.push("Title must be at least 3 characters"); out.title = b.title?.trim(); }
  if (!partial || b.description !== undefined) { if (!b.description || b.description.trim().length < 10) errs.push("Description must be at least 10 characters"); out.description = b.description?.trim(); }
  if (!partial || b.price !== undefined) { const p = Number(b.price); if (!(p > 0) || !isFinite(p)) errs.push("Price must be a positive number"); out.price = p; }
  if (!partial || b.categoryId !== undefined) { const c = oid(b.categoryId) && (await db.collection("categories").findOne({ _id: oid(b.categoryId), isActive: { $ne: false } })); if (!c) errs.push("Select a valid category"); out.categoryId = oid(b.categoryId); }
  if (!partial || b.condition !== undefined) { if (!CONDITIONS.includes(b.condition)) errs.push("Select a valid condition"); out.condition = b.condition; }
  if (!partial || b.location !== undefined) { if (!b.location?.trim()) errs.push("Location is required"); out.location = b.location?.trim(); }
  if (!partial || b.images !== undefined) { if (!Array.isArray(b.images) || !b.images.length || b.images.length > 6 || !b.images.every((u) => /^https?:\/\//.test(u))) errs.push("Add 1-6 images"); out.images = b.images; }
  return { errs, out };
}

r.get("/listings", wrap(async (req, res) =>
  res.json(await req.db.collection("listings").find({ sellerId: req.user._id, isDeleted: { $ne: true } }).sort({ createdAt: -1 }).toArray())));
r.get("/listings/:id", wrap(async (req, res) => {
  const l = await req.db.collection("listings").findOne({ _id: oid(req.params.id), sellerId: req.user._id, isDeleted: { $ne: true } });
  l ? res.json(l) : bad(res, "Listing not found", 404);
}));
r.post("/listings", wrap(async (req, res) => {
  const { errs, out } = await validate(req.db, req.body);
  if (errs.length) return bad(res, errs.join(". "));
  const now = new Date();
  const ins = await req.db.collection("listings").insertOne({ ...out, sellerId: req.user._id, status: "pending", isFeatured: false, views: 0, createdAt: now, updatedAt: now });
  res.status(201).json({ _id: ins.insertedId });
}));
r.put("/listings/:id", wrap(async (req, res) => {
  const l = await req.db.collection("listings").findOne({ _id: oid(req.params.id), sellerId: req.user._id, isDeleted: { $ne: true } });
  if (!l) return bad(res, "Listing not found", 404);
  if (l.status === "sold") return bad(res, "Sold listings cannot be edited");
  const hasOrders = await req.db.collection("orders").countDocuments({ listingId: l._id, status: { $in: ["confirmed", "shipped", "delivered"] } });
  if (hasOrders) return bad(res, "This listing has confirmed orders and cannot be edited");
  const { errs, out } = await validate(req.db, req.body, true);
  if (errs.length) return bad(res, errs.join(". "));
  // edits send it back for moderation
  await req.db.collection("listings").updateOne({ _id: l._id }, { $set: { ...out, status: "pending", updatedAt: new Date() } });
  res.json({ ok: true });
}));
r.delete("/listings/:id", wrap(async (req, res) => {
  const l = await req.db.collection("listings").findOne({ _id: oid(req.params.id), sellerId: req.user._id, isDeleted: { $ne: true } });
  if (!l) return bad(res, "Listing not found", 404);
  const active = await req.db.collection("orders").countDocuments({ listingId: l._id, status: { $in: ["confirmed", "shipped"] } });
  if (active) return bad(res, "Cannot delete a listing with orders in progress");
  // soft delete keeps historical orders intact (orders also store a title/image snapshot)
  await req.db.collection("listings").updateOne({ _id: l._id }, { $set: { isDeleted: true, updatedAt: new Date() } });
  res.json({ ok: true });
}));

r.get("/sales", wrap(async (req, res) =>
  res.json(await req.db.collection("orders").aggregate([
    { $match: { sellerId: req.user._id } }, { $sort: { createdAt: -1 } },
    { $lookup: { from: "users", localField: "buyerId", foreignField: "_id", as: "b" } },
    { $addFields: { buyerName: { $first: "$b.name" }, buyerPhone: { $first: "$b.phone" } } }, { $project: { b: 0 } },
  ]).toArray())));
r.patch("/orders/:id/ship", wrap(async (req, res) => {
  const o = await req.db.collection("orders").findOne({ _id: oid(req.params.id), sellerId: req.user._id });
  if (!o) return bad(res, "Order not found", 404);
  if (o.status !== "confirmed" || o.paymentStatus !== "paid") return bad(res, "Only paid, confirmed orders can be shipped");
  await req.db.collection("orders").updateOne({ _id: o._id }, { $set: { status: "shipped", updatedAt: new Date() }, $push: { timeline: { status: "shipped", at: new Date() } } });
  await notify(req.db, o.buyerId, "order", `Your order "${o.listingTitle}" has been shipped`, `/dashboard/user/orders/${o._id}`);
  res.json({ ok: true });
}));

// Challenge 4: seller analytics
r.get("/stats", wrap(async (req, res) => {
  const sid = req.user._id, db = req.db;
  const [byStatus, revenue, perMonth, orderMonths, pendingShipments, recentOrders, topListings] = await Promise.all([
    db.collection("listings").aggregate([{ $match: { sellerId: sid, isDeleted: { $ne: true } } },
      { $project: { s: { $switch: { branches: [{ case: { $in: ["$status", ["approved", "active"]] }, then: "active" }, { case: { $eq: ["$status", "sold"] }, then: "sold" }, { case: { $eq: ["$status", "pending"] }, then: "pending" }], default: "rejected" } } } },
      { $group: { _id: "$s", count: { $sum: 1 } } }]).toArray(),
    db.collection("orders").aggregate([{ $match: { sellerId: sid } }, { $group: { _id: null, orders: { $sum: 1 }, revenue: { $sum: { $cond: [{ $eq: ["$paymentStatus", "paid"] }, "$amount", 0] } } } }]).toArray(),
    db.collection("orders").aggregate([{ $match: { sellerId: sid, paymentStatus: "paid" } }, ...monthly("$createdAt", "$amount")]).toArray(),
    db.collection("orders").aggregate([{ $match: { sellerId: sid } }, ...monthly()]).toArray(),
    db.collection("orders").countDocuments({ sellerId: sid, status: "confirmed" }),
    db.collection("orders").find({ sellerId: sid }).sort({ createdAt: -1 }).limit(5).toArray(),
    db.collection("listings").find({ sellerId: sid, isDeleted: { $ne: true } }).sort({ views: -1 }).limit(5).project({ title: 1, views: 1 }).toArray(),
  ]);
  const counts = Object.fromEntries(byStatus.map((x) => [x._id, x.count]));
  res.json({ listings: { active: counts.active || 0, pending: counts.pending || 0, sold: counts.sold || 0, rejected: counts.rejected || 0, total: byStatus.reduce((a, b) => a + b.count, 0) }, totalOrders: revenue[0]?.orders || 0, revenue: revenue[0]?.revenue || 0, pendingShipments, monthlyRevenue: perMonth, monthlyOrders: orderMonths, recentOrders, topListings });
}));
export default r;
