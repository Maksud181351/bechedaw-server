import { MongoClient } from "mongodb";
let cached;
export function getDb() {
  if (!cached) {
    cached = (async () => {
      const client = new MongoClient(process.env.MONGODB_URI);
      await client.connect();
      const db = client.db(process.env.DB_NAME || "bechedaw");
      await Promise.all([
        db.collection("payments").createIndex({ transactionId: 1 }, { unique: true }),
        db.collection("payments").createIndex({ orderId: 1, status: 1 }),
        db.collection("reviews").createIndex({ orderId: 1 }, { unique: true }),
        db.collection("listings").createIndex({ title: "text", description: "text" }),
        db.collection("listings").createIndex({ status: 1, createdAt: -1 }),
        db.collection("orders").createIndex({ buyerId: 1 }),
        db.collection("orders").createIndex({ sellerId: 1 }),
      ]);
      return db;
    })().catch((e) => { cached = null; throw e; });
  }
  return cached;
}
