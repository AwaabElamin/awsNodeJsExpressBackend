import mongoose from "mongoose";
import jwt from "jsonwebtoken";
import { User } from "../models/User.js";

export async function requireClientAuth(req, res, next) {
  const secret = process.env.BUILDSUDAN_ADMIN_JWT_SECRET;
  if (!secret) {
    return res.status(500).json({ message: "Client access is not configured on the server" });
  }
  if (User.db.readyState !== 1) {
    return res.status(503).json({ message: "Database is not connected" });
  }

  const header = req.headers.authorization || "";
  const token = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
  if (!token) {
    return res.status(401).json({ message: "Unauthorized client access" });
  }

  let payload;
  try {
    payload = jwt.verify(token, secret, { audience: "buildsudan-client" });
  } catch {
    return res.status(401).json({ message: "Unauthorized client access" });
  }
  if (payload.role !== "user" || !mongoose.isValidObjectId(payload.sub)) {
    return res.status(403).json({ message: "Client role is required" });
  }

  try {
    const user = await User.findById(payload.sub).select("username role emailVerified");
    if (!user || user.role !== "user" || user.emailVerified === false) {
      return res.status(403).json({ message: "Client account is no longer active" });
    }
    req.buildSudanClient = { userId: user._id, username: user.username };
    return next();
  } catch (error) {
    return next(error);
  }
}
