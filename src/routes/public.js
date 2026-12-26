import { Router } from "express";
import { wrap, oid, bad, esc, PUBLIC_STATUSES } from "../util.js";
const r = Router();

r.get("/categories", wrap(async (req, res) => {
  const cats = await req.db.collection("categories").aggregate([
    { $match: { isActive: { $ne: false } } },
    { $lookup: { from: "listings", let: { c: "$_id" }, pipeline: [{ $match: { $expr: { $eq: ["$categoryId", "$$c"] }, status: { $in: PUBLIC_STATUSES }, isDeleted: { $ne: true } } }, { $count: "n" }], as: "cnt" } },
    { $addFields: { listingCount: { $ifNull: [{ $first: "$cnt.n" }, 0] } } },
    { $project: { cnt: 0 } }, { $sort: { name: 1 } },
  ]).toArray();
  res.json(cats);
}));
r.get("/categories/:id", wrap(async (req, res) => {
  const c = await req.db.collection("categories").findOne({ _id: oid(req.params.id) });
  c ? res.json(c) : bad(res, "Category not found", 404);
}));

// Challenge 2: all search/filter/sort/pagination happens in MongoDB
r.get("/listings", wrap(async (req, res) => {
  const { search, category, minPrice, maxPrice, condition, location, sort = "newest", featured } = req.query;
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.min(48, Math.max(1, parseInt(req.query.limit) || 12));
  const q = { status: { $in: PUBLIC_STATUSES }, isDeleted: { $ne: true } };
  if (search) q.$or = [{ title: { $regex: esc(search), $options: "i" } }, { description: { $regex: esc(search), $options: "i" } }];
  if (category && oid(category)) q.categoryId = oid(category);
  if (minPrice || maxPrice) q.price = { ...(minPrice && { $gte: +minPrice }), ...(maxPrice && { $lte: +maxPrice }) };
  if (condition) q.condition = { $in: String(condition).split(",") };
  if (location) q.location = { $regex: esc(location), $options: "i" };
  if (featured === "true") q.isFeatured = true;
  const sorts = { newest: { createdAt: -1 }, "price-asc": { price: 1 }, "price-desc": { price: -1 }, popular: { views: -1 } };
  const [items, total] = await Promise.all([
    req.db.collection("listings").aggregate([
      { $match: q }, { $sort: sorts[sort] || sorts.newest, ...{} }, { $skip: (page - 1) * limit }, { $limit: limit },
      { $lookup: { from: "categories", localField: "categoryId", foreignField: "_id", as: "category" } },
      { $addFields: { category: { $first: "$category.name" } } },
    ]).toArray(),
    req.db.collection("listings").countDocuments(q),
  ]);
  res.json({ items, total, page, pages: Math.ceil(total / limit) });
}));

r.get("/listings/:id", wrap(async (req, res) => {
  const id = oid(req.params.id);
  if (!id) return bad(res, "Invalid listing id", 404);
  const [l] = await req.db.collection("listings").aggregate([
    { $match: { _id: id, isDeleted: { $ne: true } } },
    { $lookup: { from: "categories", localField: "categoryId", foreignField: "_id", as: "category" } },
    { $lookup: { from: "users", localField: "sellerId", foreignField: "_id", as: "seller" } },
    { $addFields: { category: { $first: "$category" }, seller: { $first: "$seller" } } },
    { $project: { "seller.email": 0, "seller.phone": 0, "seller.address": 0, "seller.wishlist": 0, "seller.role": 0 } },
  ]).toArray();
  if (!l || !PUBLIC_STATUSES.concat("sold").includes(l.status)) return bad(res, "Listing not found", 404);
  await req.db.collection("listings").updateOne({ _id: id }, { $inc: { views: 1 } });
  const [rating] = await req.db.collection("reviews").aggregate([{ $match: { sellerId: l.sellerId } }, { $group: { _id: null, avg: { $avg: "$rating" }, count: { $sum: 1 } } }]).toArray();
  const reviews = await req.db.collection("reviews").aggregate([
    { $match: { sellerId: l.sellerId } }, { $sort: { createdAt: -1 } }, { $limit: 5 },
    { $lookup: { from: "users", localField: "reviewerId", foreignField: "_id", as: "u" } },
    { $addFields: { reviewerName: { $first: "$u.name" } } }, { $project: { u: 0 } },
  ]).toArray();
  res.json({ ...l, seller: { ...l.seller, avgRating: rating?.avg || 0, reviewCount: rating?.count || 0 }, reviews });
}));

r.get("/reviews/recent", wrap(async (req, res) => {
  res.json(await req.db.collection("reviews").aggregate([
    { $match: { rating: { $gte: 4 }, comment: { $ne: "" } } }, { $sort: { createdAt: -1 } }, { $limit: 6 },
    { $lookup: { from: "users", localField: "reviewerId", foreignField: "_id", as: "u" } },
    { $addFields: { reviewerName: { $first: "$u.name" }, reviewerImage: { $first: "$u.image" } } }, { $project: { u: 0 } },
  ]).toArray());
}));
export default r;
