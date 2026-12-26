import { Router } from "express";
import { wrap, oid, bad, esc, notify, paging, monthly } from "../util.js";
import { requireRole } from "../middleware/auth.js";
import Stripe from "stripe";
const r = Router();
r.use(requireRole("admin"));
const now = () => new Date();

// ---------- Challenge 4: platform analytics ----------
r.get("/stats", wrap(async (req, res) => {
  const db = req.db;
  const c = (col, q = {}) => db.collection(col).countDocuments(q);
  const [users, sellersApproved, sellersPending, byStatus, orders, revenue, monthlyListings, monthlyOrders, monthlyRevenue, topCategories, topSellers, appCounts, approvalTrend] = await Promise.all([
    c("users", { role: "user" }), c("users", { role: "seller", sellerStatus: "approved" }), c("users", { role: "seller", sellerStatus: "pending" }),
    db.collection("listings").aggregate([{ $match: { isDeleted: { $ne: true } } }, { $group: { _id: { $cond: [{ $in: ["$status", ["approved", "active"]] }, "active", "$status"] }, count: { $sum: 1 } } }]).toArray(),
    c("orders"),
    db.collection("payments").aggregate([{ $match: { status: "paid" } }, { $group: { _id: null, total: { $sum: "$amount" } } }]).toArray(),
    db.collection("listings").aggregate(monthly()).toArray(),
    db.collection("orders").aggregate(monthly()).toArray(),
    db.collection("payments").aggregate([{ $match: { status: "paid" } }, ...monthly("$createdAt", "$amount")]).toArray(),
    db.collection("listings").aggregate([{ $match: { isDeleted: { $ne: true } } }, { $group: { _id: "$categoryId", count: { $sum: 1 } } }, { $sort: { count: -1 } }, { $limit: 6 }, { $lookup: { from: "categories", localField: "_id", foreignField: "_id", as: "c" } }, { $project: { name: { $first: "$c.name" }, count: 1 } }]).toArray(),
    db.collection("orders").aggregate([{ $match: { paymentStatus: "paid" } }, { $group: { _id: "$sellerId", orders: { $sum: 1 }, revenue: { $sum: "$amount" } } }, { $sort: { revenue: -1 } }, { $limit: 5 }, { $lookup: { from: "users", localField: "_id", foreignField: "_id", as: "u" } }, { $project: { name: { $first: "$u.name" }, orders: 1, revenue: 1 } }]).toArray(),
    db.collection("sellerApplications").aggregate([{ $group: { _id: "$status", count: { $sum: 1 } } }]).toArray(),
    db.collection("sellerApplications").aggregate([{ $match: { status: "approved" } }, { $group: { _id: { $dateToString: { format: "%Y-%m", date: { $ifNull: ["$reviewedAt", "$createdAt"] } } }, count: { $sum: 1 } } }, { $sort: { _id: 1 } }]).toArray(),
  ]);
  const s = Object.fromEntries(byStatus.map((x) => [x._id, x.count]));
  res.json({ users, sellers: { approved: sellersApproved, pending: sellersPending }, listings: { active: s.active || 0, pending: s.pending || 0, sold: s.sold || 0, rejected: s.rejected || 0 }, orders, revenue: revenue[0]?.total || 0, monthlyListings, monthlyOrders, monthlyRevenue, topCategories, topSellers, applications: Object.fromEntries(appCounts.map((x) => [x._id, x.count])), approvalTrend });
}));

// ---------- users ----------
r.get("/users", wrap(async (req, res) => {
  const { page, limit, skip } = paging(req.query);
  const q = { role: { $in: ["user", "admin"] } };
  if (req.query.search) q.$or = [{ name: { $regex: esc(req.query.search), $options: "i" } }, { email: { $regex: esc(req.query.search), $options: "i" } }];
  const [items, total] = await Promise.all([req.db.collection("users").find(q).sort({ createdAt: -1 }).skip(skip).limit(limit).toArray(), req.db.collection("users").countDocuments(q)]);
  res.json({ items, total, page, pages: Math.ceil(total / limit) });
}));
r.get("/users/:id", wrap(async (req, res) => {
  const user = await req.db.collection("users").findOne({ _id: oid(req.params.id) });
  if (!user) return bad(res, "User not found", 404);
  res.json({ user, orders: await req.db.collection("orders").find({ buyerId: user._id }).sort({ createdAt: -1 }).limit(20).toArray() });
}));
const guardSelf = (req, res) => (String(req.params.id) === String(req.user._id) ? (bad(res, "You cannot do this to your own account"), true) : false);
r.patch("/users/:id/ban", wrap(async (req, res) => {
  if (guardSelf(req, res)) return;
  const target = await req.db.collection("users").findOne({ _id: oid(req.params.id) });
  if (!target || target.role === "admin") return bad(res, "User not found or protected", 404);
  const isBanned = req.body.isBanned !== false;
  await req.db.collection("users").updateOne({ _id: target._id }, { $set: { isBanned, updatedAt: now() } });
  if (isBanned) await req.db.collection("sessions").deleteMany({ userId: target._id }).catch(() => {});
  res.json({ ok: true });
}));
r.patch("/users/:id/promote", wrap(async (req, res) => {
  const u = await req.db.collection("users").findOne({ _id: oid(req.params.id), role: "user" });
  if (!u) return bad(res, "Only regular users can be promoted", 404);
  await req.db.collection("users").updateOne({ _id: u._id }, { $set: { role: "seller", sellerStatus: "approved", updatedAt: now() } });
  await notify(req.db, u._id, "seller", "You have been promoted to seller. You can now create listings.", "/dashboard/seller");
  res.json({ ok: true });
}));

// ---------- sellers ----------
r.get("/sellers", wrap(async (req, res) => {
  const q = { role: "seller" };
  if (req.query.status) q.sellerStatus = req.query.status;
  res.json(await req.db.collection("users").aggregate([
    { $match: q }, { $sort: { createdAt: -1 } },
    { $lookup: { from: "sellerApplications", let: { u: "$_id" }, pipeline: [{ $match: { $expr: { $eq: ["$userId", "$$u"] } } }, { $sort: { createdAt: -1 } }, { $limit: 1 }], as: "application" } },
    { $lookup: { from: "listings", localField: "_id", foreignField: "sellerId", as: "ls" } },
    { $lookup: { from: "orders", let: { u: "$_id" }, pipeline: [{ $match: { $expr: { $eq: ["$sellerId", "$$u"] }, paymentStatus: "paid" } }], as: "os" } },
    { $addFields: { application: { $first: "$application" }, listingCount: { $size: "$ls" }, salesCount: { $size: "$os" }, salesTotal: { $sum: "$os.amount" } } },
    { $project: { ls: 0, os: 0 } },
  ]).toArray());
}));
async function decide(req, res, status) {
  const u = await req.db.collection("users").findOne({ _id: oid(req.params.id) });
  if (!u) return bad(res, "Seller not found", 404);
  const app = await req.db.collection("sellerApplications").findOne({ userId: u._id, status: "pending" });
  if (app) await req.db.collection("sellerApplications").updateOne({ _id: app._id }, { $set: { status, reviewedBy: req.user._id, reviewedAt: now() } });
  const set = status === "approved" ? { role: "seller", sellerStatus: "approved" } : { sellerStatus: "rejected", ...(app?.source === "upgrade" || u.role === "user" ? { role: "user" } : {}) };
  await req.db.collection("users").updateOne({ _id: u._id }, { $set: { ...set, updatedAt: now() } });
  await notify(req.db, u._id, "seller", status === "approved" ? "Your seller application was approved! You can now create listings." : "Your seller application was rejected.", status === "approved" ? "/dashboard/seller" : "/dashboard/user/become-seller");
  res.json({ ok: true });
}
r.patch("/sellers/:id/approve", wrap((req, res) => decide(req, res, "approved")));
r.patch("/sellers/:id/reject", wrap((req, res) => decide(req, res, "rejected")));
r.patch("/sellers/:id/suspend", wrap(async (req, res) => {
  const u = await req.db.collection("users").findOne({ _id: oid(req.params.id), role: "seller" });
  if (!u) return bad(res, "Seller not found", 404);
  await req.db.collection("users").updateOne({ _id: u._id }, { $set: { sellerStatus: "rejected", updatedAt: now() } });
  await req.db.collection("listings").updateMany({ sellerId: u._id, status: { $in: ["approved", "active"] } }, { $set: { status: "rejected", updatedAt: now() } });
  await notify(req.db, u._id, "seller", "Your seller account has been suspended by an admin.");
  res.json({ ok: true });
}));
r.get("/sellers/:id/details", wrap(async (req, res) => {
  const id = oid(req.params.id);
  const [listings, sales] = await Promise.all([req.db.collection("listings").find({ sellerId: id, isDeleted: { $ne: true } }).toArray(), req.db.collection("orders").find({ sellerId: id }).sort({ createdAt: -1 }).toArray()]);
  res.json({ listings, sales });
}));

// ---------- listings ----------
r.get("/listings", wrap(async (req, res) => {
  const { page, limit, skip } = paging(req.query);
  const q = { isDeleted: { $ne: true } };
  if (req.query.status) q.status = req.query.status;
  if (req.query.search) q.title = { $regex: esc(req.query.search), $options: "i" };
  const sorts = { newest: { createdAt: -1 }, oldest: { createdAt: 1 }, "price-asc": { price: 1 }, "price-desc": { price: -1 }, popular: { views: -1 } };
  const [items, total] = await Promise.all([
    req.db.collection("listings").aggregate([{ $match: q }, { $sort: sorts[req.query.sort] || sorts.newest }, { $skip: skip }, { $limit: limit },
      { $lookup: { from: "users", localField: "sellerId", foreignField: "_id", as: "s" } }, { $addFields: { sellerName: { $first: "$s.name" } } }, { $project: { s: 0 } }]).toArray(),
    req.db.collection("listings").countDocuments(q),
  ]);
  res.json({ items, total, page, pages: Math.ceil(total / limit) });
}));
r.patch("/listings/:id/status", wrap(async (req, res) => {
  const { status } = req.body;
  if (!["approved", "rejected"].includes(status)) return bad(res, "Status must be approved or rejected");
  const l = await req.db.collection("listings").findOneAndUpdate({ _id: oid(req.params.id), status: { $in: ["pending", "approved", "active", "rejected"] } }, { $set: { status, updatedAt: now() } });
  if (!l) return bad(res, "Listing not found or already sold", 404);
  await notify(req.db, l.sellerId, "listing", `Your listing "${l.title}" was ${status}.`, "/dashboard/seller/listings");
  res.json({ ok: true });
}));
r.patch("/listings/:id/feature", wrap(async (req, res) => {
  await req.db.collection("listings").updateOne({ _id: oid(req.params.id) }, { $set: { isFeatured: !!req.body.isFeatured } });
  res.json({ ok: true });
}));
r.delete("/listings/:id", wrap(async (req, res) => {
  await req.db.collection("listings").updateOne({ _id: oid(req.params.id) }, { $set: { isDeleted: true, updatedAt: now() } });
  res.json({ ok: true });
}));

// ---------- categories CRUD ----------
const catBody = (b) => ({ name: b.name?.trim(), description: b.description?.trim() || "", image: b.image || "", isActive: b.isActive !== false });
r.get("/categories", wrap(async (req, res) => res.json(await req.db.collection("categories").find().sort({ name: 1 }).toArray())));
r.post("/categories", wrap(async (req, res) => {
  const c = catBody(req.body);
  if (!c.name) return bad(res, "Name is required");
  if (await req.db.collection("categories").findOne({ name: { $regex: `^${esc(c.name)}$`, $options: "i" } })) return bad(res, "Category already exists", 409);
  await req.db.collection("categories").insertOne({ ...c, createdAt: now() });
  res.status(201).json({ ok: true });
}));
r.put("/categories/:id", wrap(async (req, res) => {
  const c = catBody(req.body);
  if (!c.name) return bad(res, "Name is required");
  await req.db.collection("categories").updateOne({ _id: oid(req.params.id) }, { $set: c });
  res.json({ ok: true });
}));
r.delete("/categories/:id", wrap(async (req, res) => {
  const id = oid(req.params.id);
  if (await req.db.collection("listings").countDocuments({ categoryId: id, isDeleted: { $ne: true } })) return bad(res, "Cannot delete a category that has listings", 409);
  await req.db.collection("categories").deleteOne({ _id: id });
  res.json({ ok: true });
}));

// ---------- orders / transactions / reviews ----------
r.get("/orders", wrap(async (req, res) => {
  const { page, limit, skip } = paging(req.query);
  const { status, paymentStatus, from, to, search } = req.query;
  const q = {};
  if (status) q.status = status;
  if (paymentStatus) q.paymentStatus = paymentStatus;
  if (from || to) q.createdAt = { ...(from && { $gte: new Date(from) }), ...(to && { $lte: new Date(to + "T23:59:59") }) };
  if (search) { const id = oid(search); const us = await req.db.collection("users").find({ $or: [{ name: { $regex: esc(search), $options: "i" } }, { email: { $regex: esc(search), $options: "i" } }] }).project({ _id: 1 }).toArray(); q.$or = [...(id ? [{ _id: id }] : []), { buyerId: { $in: us.map((u) => u._id) } }, { sellerId: { $in: us.map((u) => u._id) } }]; }
  const [items, total] = await Promise.all([
    req.db.collection("orders").aggregate([{ $match: q }, { $sort: { createdAt: -1 } }, { $skip: skip }, { $limit: limit },
      { $lookup: { from: "users", localField: "buyerId", foreignField: "_id", as: "b" } }, { $lookup: { from: "users", localField: "sellerId", foreignField: "_id", as: "s" } },
      { $addFields: { buyerName: { $first: "$b.name" }, sellerName: { $first: "$s.name" } } }, { $project: { b: 0, s: 0 } }]).toArray(),
    req.db.collection("orders").countDocuments(q),
  ]);
  res.json({ items, total, page, pages: Math.ceil(total / limit) });
}));
r.patch("/orders/:id/refund", wrap(async (req, res) => {
  const o = await req.db.collection("orders").findOne({ _id: oid(req.params.id) });
  if (!o || o.paymentStatus !== "paid") return bad(res, "Only paid orders can be refunded");
  const p = await req.db.collection("payments").findOne({ orderId: o._id, status: "paid" });
  if (p && process.env.STRIPE_SECRET_KEY) await new Stripe(process.env.STRIPE_SECRET_KEY).refunds.create({ payment_intent: p.transactionId });
  await req.db.collection("payments").updateMany({ orderId: o._id, status: "paid" }, { $set: { status: "refunded" } });
  await req.db.collection("orders").updateOne({ _id: o._id }, { $set: { status: "refunded", paymentStatus: "refunded", updatedAt: now() }, $push: { timeline: { status: "refunded", at: now() } } });
  await req.db.collection("listings").updateOne({ _id: o.listingId, status: "sold" }, { $set: { status: "approved" } });
  await notify(req.db, o.buyerId, "payment", `Your payment for "${o.listingTitle}" was refunded.`);
  res.json({ ok: true });
}));
r.get("/transactions", wrap(async (req, res) => {
  const [items, [sum]] = await Promise.all([
    req.db.collection("payments").aggregate([{ $sort: { createdAt: -1 } }, { $limit: 200 },
      { $lookup: { from: "orders", localField: "orderId", foreignField: "_id", as: "o" } }, { $addFields: { o: { $first: "$o" } } },
      { $lookup: { from: "users", localField: "o.buyerId", foreignField: "_id", as: "b" } }, { $lookup: { from: "users", localField: "o.sellerId", foreignField: "_id", as: "s" } },
      { $addFields: { buyerName: { $first: "$b.name" }, sellerName: { $first: "$s.name" } } }, { $project: { o: 0, b: 0, s: 0, gatewayResponse: 0 } }]).toArray(),
    req.db.collection("payments").aggregate([{ $match: { status: "paid" } }, { $group: { _id: null, total: { $sum: "$amount" } } }]).toArray(),
  ]);
  res.json({ items, revenue: sum?.total || 0 });
}));
r.get("/reviews", wrap(async (req, res) => res.json(await req.db.collection("reviews").aggregate([
  { $sort: { createdAt: -1 } }, { $limit: 200 },
  { $lookup: { from: "users", localField: "reviewerId", foreignField: "_id", as: "u" } }, { $lookup: { from: "users", localField: "sellerId", foreignField: "_id", as: "s" } },
  { $addFields: { reviewerName: { $first: "$u.name" }, sellerName: { $first: "$s.name" } } }, { $project: { u: 0, s: 0 } }]).toArray())));
r.delete("/reviews/:id", wrap(async (req, res) => { await req.db.collection("reviews").deleteOne({ _id: oid(req.params.id) }); res.json({ ok: true }); }));
export default r;
