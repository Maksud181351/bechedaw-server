// Usage: start the Next.js client (BetterAuth) first, then `npm run seed`
import "dotenv/config";
import { MongoClient } from "mongodb";
import dns from "node:dns";
dns.setServers(["8.8.8.8", "1.1.1.1"]);

const AUTH = process.env.AUTH_URL || "http://localhost:3000";
const people = [
  { name: "Admin Bechedaw", email: "admin@bechedaw.com", password: "Admin123", role: "admin" },
  { name: "Rafiq Seller", email: "seller@bechedaw.com", password: "Seller123", role: "seller", sellerStatus: "approved", businessName: "Rafiq Used Gadgets", businessDescription: "Quality pre-owned electronics in Dhaka." },
  { name: "Nusrat Buyer", email: "user@bechedaw.com", password: "User1234", role: "user" },
];
const img = (s) => `https://picsum.photos/seed/${s}/800/600`;
const cats = [["Electronics", "Phones, laptops, cameras"], ["Furniture", "Sofas, beds, tables"], ["Vehicles", "Bikes, cars, scooters"], ["Books", "Textbooks and novels"], ["Fashion", "Clothing and accessories"], ["Home Appliances", "Fridges, fans, cookers"]];
const items = [
  ["iPhone 11 128GB", "Electronics", 28500, "used", "Dhaka", "Battery health 84%, no scratches, box and charger included."],
  ["Dell Latitude 7490 Laptop", "Electronics", 36000, "refurbished", "Dhaka", "Core i5 8th gen, 16GB RAM, 256GB SSD, refurbished with new battery."],
  ["Canon EOS 1500D Camera", "Electronics", 32000, "like-new", "Chattogram", "Lightly used with 18-55mm lens and bag."],
  ["Wooden Study Table", "Furniture", 4500, "used", "Dhaka", "Solid wood table with two drawers, minor surface wear."],
  ["3-Seater Fabric Sofa", "Furniture", 12000, "used", "Sylhet", "Comfortable grey sofa in good condition."],
  ["Yamaha FZ-S V2 Motorbike", "Vehicles", 215000, "used", "Dhaka", "2019 model, regular servicing, papers up to date."],
  ["Hero Cycle 26 inch", "Vehicles", 6500, "used", "Khulna", "Well maintained bicycle, new tyres."],
  ["Fundamentals of Physics Set", "Books", 1800, "used", "Dhaka", "Halliday & Resnick, clean pages."],
  ["Leather Jacket (L)", "Fashion", 3200, "like-new", "Rajshahi", "Genuine leather, worn twice."],
  ["Walton Refrigerator 250L", "Home Appliances", 17500, "used", "Dhaka", "Frost-free double door fridge, working perfectly."],
  ["Philips Rice Cooker", "Home Appliances", 1500, "like-new", "Dhaka", "1.8 litre, barely used."],
  ["Samsung 43in Smart TV", "Electronics", 29000, "used", "Dhaka", "Full HD, remote and wall bracket included."],
];

const client = new MongoClient(process.env.MONGODB_URI);
await client.connect();
const db = client.db(process.env.DB_NAME || "bechedaw");

for (const p of people) {
  const r = await fetch(`${AUTH}/api/auth/sign-up/email`, { method: "POST", headers: { "Content-Type": "application/json", Origin: AUTH }, body: JSON.stringify({ name: p.name, email: p.email, password: p.password }) });
  console.log(p.email, r.ok ? "created" : "exists/skip (" + r.status + ")");
  const { password, ...set } = p; delete set.name; delete set.email;
  await db.collection("users").updateOne({ email: p.email }, { $set: { ...set, isBanned: false, wishlist: [], updatedAt: new Date() } });
}
for (const [name, description] of cats)
  await db.collection("categories").updateOne({ name }, { $setOnInsert: { name, description, image: img(name.replace(/\s/g, "")), isActive: true, createdAt: new Date() } }, { upsert: true });

const seller = await db.collection("users").findOne({ email: "seller@bechedaw.com" });
const catMap = Object.fromEntries((await db.collection("categories").find().toArray()).map((c) => [c.name, c._id]));
let n = 0;
for (const [title, cat, price, condition, location, description] of items) {
  const r = await db.collection("listings").updateOne({ title, sellerId: seller._id }, { $setOnInsert: { title, description, price, condition, location, categoryId: catMap[cat], sellerId: seller._id, images: [img(title.replace(/\W/g, "")), img(title.replace(/\W/g, "") + "2")], status: "approved", isFeatured: n < 6, views: Math.floor(Math.random() * 200), createdAt: new Date(Date.now() - n * 864e5), updatedAt: new Date() } }, { upsert: true });
  n++;
}
console.log("Seed complete");
await client.close();
