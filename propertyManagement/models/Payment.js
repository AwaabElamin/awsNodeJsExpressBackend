const mongoose = require("mongoose");
const DB = require("../../lib/db");
const { randomUUID } = require("crypto");

const paymentSchema = new mongoose.Schema({
  id: { type: String, unique: true, default: randomUUID },
  tenant_id: { type: mongoose.Schema.Types.ObjectId, ref: "Tenant" },
  property_id: { type: mongoose.Schema.Types.ObjectId, ref: "Property" },
  amount: { type: Number, required: true },
  date: { type: Date, required: true },
  status: { type: String, required: true },
  method: String,
  reference: String,
  proof_url: String,
  // Set once the payment is booked as a receipt voucher (paid/approved).
  voucher_id: { type: mongoose.Schema.Types.ObjectId, ref: "Voucher" },
  created_at: { type: Date, default: Date.now },
});

module.exports = DB.getModel("property-management", "Payment", paymentSchema);
