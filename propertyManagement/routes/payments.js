const express = require("express");
const router = express.Router();
const mongoose = require("mongoose");
const multer = require("multer");
const auth = require("../middleware/auth");
const { requireDirectKeyEnabled } = require("../middleware/directUploads");
const Payment = require("../models/Payment");
const Voucher = require("../models/Voucher");
const Property = require("../models/Property");
const Tenant = require("../models/Tenant");
const User = require("../models/User");
const AccountingService = require("../services/accountingService");
const {
  resolveFileUrl,
  storeFile,
  verifyDirectKey,
} = require("../services/propertyFiles");

const BOOKKEEPER_ROLES = ["admin", "manager"];
const PAYMENT_CATEGORIES = { $in: ["rent", "security_deposit"] };
const proofTypes = ["application/pdf", "image/jpeg", "image/png", "image/webp"];

// Files are buffered and pushed to S3; the instance disk is ephemeral.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 1024 * 1024 * 5 },
  fileFilter: (req, file, cb) => {
    if (!proofTypes.includes(file.mimetype)) {
      return cb(new Error("Payment proof must be PDF, JPEG, PNG, or WebP"));
    }
    cb(null, true);
  },
});

const dateOnly = (value) => (value ? new Date(value).toISOString().split("T")[0] : null);

async function tenantForUser(userId) {
  const user = await User.findById(userId);
  return user ? Tenant.findOne({ email: user.email }) : null;
}

// Books the rent receipt voucher for a payment record inside the given session.
async function bookPaymentVoucher(payment, bookedBy, session) {
  const property = payment.property_id
    ? await Property.findById(payment.property_id).session(session)
    : null;
  return AccountingService.createVoucher(
    null,
    {
      type: "receipt",
      category: "rent",
      date: payment.date,
      description: `Rent payment ${payment.reference || ""}`.trim(),
      amount: payment.amount,
      method: payment.method,
      referenceNumber: payment.reference,
      propertyId: payment.property_id || undefined,
      tenantId: payment.tenant_id || undefined,
      ownerId: property?.owner_id || undefined,
      attachmentUrl: payment.proof_url || undefined,
    },
    bookedBy,
    session,
  );
}

router.get("/", auth, async (req, res) => {
  try {
    const { role, userId } = req.userData;
    let tenantFilter = null;
    if (role === "tenant") {
      const tenant = await tenantForUser(userId);
      if (!tenant) return res.json([]);
      tenantFilter = tenant._id;
    }

    const paymentQuery = tenantFilter ? { tenant_id: tenantFilter } : {};
    const payments = await Payment.find(paymentQuery)
      .populate("tenant_id", "name")
      .populate("property_id", "name")
      .sort({ date: -1 });

    // Vouchers booked outside the payments screen (e.g. Accounting) still count,
    // but ones linked to a payment record are already represented by it.
    const linkedVoucherIds = payments.map((p) => p.voucher_id).filter(Boolean);
    const voucherQuery = {
      category: PAYMENT_CATEGORIES,
      _id: { $nin: linkedVoucherIds },
      serial_number: { $not: /^REV-/ },
    };
    if (tenantFilter) voucherQuery.tenant_id = tenantFilter;
    const vouchers = await Voucher.find(voucherQuery)
      .populate("tenant_id", "name")
      .populate("property_id", "name")
      .sort({ date: -1 });

    const formatted = [
      ...(await Promise.all(payments.map(async (p) => ({
        id: p._id,
        tenantId: p.tenant_id?._id,
        tenantName: p.tenant_id?.name,
        propertyId: p.property_id?._id,
        propertyName: p.property_id?.name,
        amount: p.amount,
        date: dateOnly(p.date),
        status: p.status,
        method: p.method,
        reference: p.reference,
        proofUrl: await resolveFileUrl(p.proof_url),
        voucherId: p.voucher_id || undefined,
      })))),
      ...(await Promise.all(vouchers.map(async (v) => ({
        id: v._id,
        tenantId: v.tenant_id?._id,
        tenantName: v.tenant_id?.name,
        propertyId: v.property_id?._id,
        propertyName: v.property_id?.name,
        amount: v.amount,
        date: dateOnly(v.date),
        status: v.is_reversed ? "reversed" : "paid",
        method: v.method,
        reference: v.reference_number,
        proofUrl: await resolveFileUrl(v.attachment_url),
        voucherId: v._id,
      })))),
    ].sort((a, b) => String(b.date).localeCompare(String(a.date)));
    res.json(formatted);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/", auth, upload.single("proofFile"), requireDirectKeyEnabled("proofKey"), async (req, res) => {
  const { role, userId } = req.userData;
  const amount = Number(req.body.amount);
  const method = String(req.body.method || "").trim();
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: "Amount must be a positive number" });
  }
  if (!method) return res.status(400).json({ error: "Payment method is required" });

  let tenant;
  let status;
  if (role === "tenant") {
    tenant = await tenantForUser(userId);
    if (!tenant) return res.status(403).json({ error: "No tenant record linked to this account" });
    status = "pending";
  } else if (BOOKKEEPER_ROLES.includes(role)) {
    if (!req.body.tenantId) return res.status(400).json({ error: "tenantId is required" });
    tenant = await Tenant.findById(req.body.tenantId);
    if (!tenant) return res.status(404).json({ error: "Tenant not found" });
    status = req.body.status === "pending" ? "pending" : "paid";
  } else {
    return res.status(403).json({ error: "Not allowed to record payments" });
  }

  let proofUrl = null;
  try {
    if (req.body.proofKey) {
      proofUrl = await verifyDirectKey("payments", req.body.proofKey, userId);
    }
    if (req.file) proofUrl = await storeFile("payments", req.file);
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }

  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    const [payment] = await Payment.create(
      [
        {
          tenant_id: tenant._id,
          property_id: req.body.propertyId || tenant.property_id || null,
          amount,
          date: req.body.date ? new Date(req.body.date) : new Date(),
          status,
          method,
          reference: req.body.reference || "",
          proof_url: proofUrl,
        },
      ],
      { session },
    );
    if (status === "paid") {
      payment.voucher_id = await bookPaymentVoucher(payment, userId, session);
      await payment.save({ session });
    }
    await session.commitTransaction();
    res.status(201).json({ message: "Payment recorded", id: payment._id, status });
  } catch (err) {
    await session.abortTransaction();
    res.status(500).json({ error: err.message });
  } finally {
    session.endSession();
  }
});

router.patch("/:id/approve", auth, async (req, res) => {
  if (!BOOKKEEPER_ROLES.includes(req.userData.role)) {
    return res.status(403).json({ error: "Admin or manager role required" });
  }
  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    const payment = await Payment.findById(req.params.id).session(session);
    if (!payment) throw new Error("Payment not found");
    if (payment.status !== "pending") throw new Error("Payment is not pending");

    payment.voucher_id = await bookPaymentVoucher(payment, req.userData.userId, session);
    payment.status = "paid";
    await payment.save({ session });

    await session.commitTransaction();
    res.json({ message: "Payment approved", id: payment._id, voucherId: payment.voucher_id });
  } catch (err) {
    await session.abortTransaction();
    const status = /not found/.test(err.message) ? 404 : /not pending/.test(err.message) ? 409 : 500;
    res.status(status).json({ error: err.message });
  } finally {
    session.endSession();
  }
});

module.exports = router;
