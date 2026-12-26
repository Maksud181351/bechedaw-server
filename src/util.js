import { ObjectId } from "mongodb";
export const wrap = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);
export const oid = (v) => { try { return v ? new ObjectId(String(v)) : null; } catch { return null; } };
export const bad = (res, msg, code = 400) => res.status(code).json({ message: msg });
export const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
export const PUBLIC_STATUSES = ["approved", "active"];
export const notify = (db, userId, type, message, link = null) =>
  db.collection("notifications").insertOne({ userId, type, message, link, read: false, createdAt: new Date() });
export const paging = (q) => {
  const page = Math.max(1, parseInt(q.page) || 1);
  const limit = Math.min(100, Math.max(1, parseInt(q.limit) || 10));
  return { page, limit, skip: (page - 1) * limit };
};
export const monthly = (field = "$createdAt", sum) => [
  { $group: { _id: { $dateToString: { format: "%Y-%m", date: field } }, count: { $sum: 1 }, ...(sum ? { revenue: { $sum: sum } } : {}) } },
  { $sort: { _id: 1 } },
];
