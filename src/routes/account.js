import { Router } from "express";
import { wrap, oid, bad, notify, PUBLIC_STATUSES } from "../util.js";
const r = Router();

r.get("/me", wrap(async (req, res) => res.json(req.user)));
r.patch("/me", wrap(async (req, res) => {
  const allowed = ["name", "image", "phone", "address", "businessName", "businessDescription"];
  const set = {};
  for (const k of allowed) if (typeof req.body[k] === "string") set[k] = req.body[k].trim();
  if (set.name !== undefined && set.name.length < 2) return bad(res, "Name must be at least 2 characters");
  if (set.phone && !/^[+\d][\d\s-]{6,}$/.test(set.phone)) return bad(res, "Invalid phone number");
  if (req.user.role === "user") { delete set.businessName; delete set.businessDescription; }
  await req.db.collection("users").updateOne({ _id: req.user._id }, { $set: { ...set, updatedAt: new Date() } });
  res.json(await req.db.collection("users").findOne({ _id: req.user._id }));
}));

r.get("/me/wishlist", wrap(async (req, res) => {
  const ids = (req.user.wishlist || []).map(oid).filter(Boolean);
  res.json(await req.db.collection("listings").find({ _id: { $in: ids }, isDeleted: { $ne: true } }).toArray());
}));
r.post("/me/wishlist/:id", wrap(async (req, res) => {
  const id = oid(req.params.id);
  if (!id) return bad(res, "Invalid id");
  const has = (req.user.wishlist || []).map(String).includes(String(id));
  await req.db.collection("users").updateOne({ _id: req.user._id }, has ? { $pull: { wishlist: id } } : { $addToSet: { wishlist: id } });
  res.json({ saved: !has });
}));

r.get("/notifications", wrap(async (req, res) =>
  res.json(await req.db.collection("notifications").find({ userId: req.user._id }).sort({ createdAt: -1 }).limit(30).toArray())));
r.patch("/notifications/read", wrap(async (req, res) => {
  await req.db.collection("notifications").updateMany({ userId: req.user._id }, { $set: { read: true } });
  res.json({ ok: true });
}));

// Become a seller (upgrade flow)
r.post("/seller-applications", wrap(async (req, res) => {
  if (req.user.role === "admin") return bad(res, "Admins cannot apply");
  if (req.user.role === "seller" && req.user.sellerStatus === "approved") return bad(res, "You are already an approved seller");
  const { businessName, businessDescription, nidOrDocument } = req.body;
  if (!businessName?.trim() || !businessDescription?.trim() || !nidOrDocument) return bad(res, "Business name, description and NID/document are required");
  const col = req.db.collection("sellerApplications");
  if (await col.findOne({ userId: req.user._id, status: "pending" })) return bad(res, "You already have a pending application", 409);
  await col.insertOne({ userId: req.user._id, businessName: businessName.trim(), businessDescription: businessDescription.trim(), nidOrDocument, status: "pending", source: "upgrade", reviewedBy: null, reviewedAt: null, createdAt: new Date() });
  await req.db.collection("users").updateOne({ _id: req.user._id }, { $set: { businessName: businessName.trim(), businessDescription: businessDescription.trim() } });
  res.status(201).json({ ok: true });
}));
r.get("/seller-applications/mine", wrap(async (req, res) =>
  res.json(await req.db.collection("sellerApplications").find({ userId: req.user._id }).sort({ createdAt: -1 }).toArray())));

// Reviews
r.post("/reviews", wrap(async (req, res) => {
  const { orderId, rating, comment = "" } = req.body;
  const order = await req.db.collection("orders").findOne({ _id: oid(orderId) });
  if (!order || !order.buyerId.equals(req.user._id)) return bad(res, "Order not found", 404);
  if (order.status !== "delivered") return bad(res, "You can only review delivered orders");
  const n = Number(rating);
  if (!Number.isInteger(n) || n < 1 || n > 5) return bad(res, "Rating must be 1-5");
  if (String(comment).length > 1000) return bad(res, "Comment is too long");
  try {
    await req.db.collection("reviews").insertOne({ orderId: order._id, reviewerId: req.user._id, sellerId: order.sellerId, listingId: order.listingId, rating: n, comment: String(comment).trim(), createdAt: new Date() });
  } catch (e) {
    if (e.code === 11000) return bad(res, "You already reviewed this order", 409);
    throw e;
  }
  await notify(req.db, order.sellerId, "review", `You received a ${n}-star review`, "/dashboard/seller");
  res.status(201).json({ ok: true });
}));
r.get("/reviews/mine", wrap(async (req, res) =>
  res.json(await req.db.collection("reviews").aggregate([
    { $match: { reviewerId: req.user._id } }, { $sort: { createdAt: -1 } },
    { $lookup: { from: "listings", localField: "listingId", foreignField: "_id", as: "l" } },
    { $addFields: { listingTitle: { $first: "$l.title" } } }, { $project: { l: 0 } },
  ]).toArray())));

// User dashboard stats (aggregation)
r.get("/me/stats", wrap(async (req, res) => {
  const o = req.db.collection("orders");
  const [spent] = await o.aggregate([{ $match: { buyerId: req.user._id, paymentStatus: "paid" } }, { $group: { _id: null, total: { $sum: "$amount" } } }]).toArray();
  const [totalOrders, recentOrders, recentReviews] = await Promise.all([
    o.countDocuments({ buyerId: req.user._id }),
    o.find({ buyerId: req.user._id }).sort({ createdAt: -1 }).limit(5).toArray(),
    req.db.collection("reviews").find({ reviewerId: req.user._id }).sort({ createdAt: -1 }).limit(5).toArray(),
  ]);
  const monthlySpend = await o.aggregate([{ $match: { buyerId: req.user._id, paymentStatus: "paid" } }, { $group: { _id: { $dateToString: { format: "%Y-%m", date: "$createdAt" } }, total: { $sum: "$amount" } } }, { $sort: { _id: 1 } }]).toArray();
  res.json({ totalOrders, totalSpent: spent?.total || 0, wishlistCount: (req.user.wishlist || []).length, recentOrders, recentReviews, monthlySpend });
}));

// Image upload proxy (ImgBB key stays on the server)
r.post("/upload", wrap(async (req, res) => {
  const { image } = req.body;
  if (!image || typeof image !== "string") return bad(res, "Image is required");
  if (!process.env.IMGBB_API_KEY) return bad(res, "Image hosting is not configured", 500);
  const form = new URLSearchParams({ image: image.replace(/^data:image\/\w+;base64,/, "") });
  const resp = await fetch(`https://api.imgbb.com/1/upload?key=${process.env.IMGBB_API_KEY}`, { method: "POST", body: form });
  const data = await resp.json();
  if (!data?.success) return bad(res, "Image upload failed", 502);
  res.json({ url: data.data.url });
}));
export default r;
