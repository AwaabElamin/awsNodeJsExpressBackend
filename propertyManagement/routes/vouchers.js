const express = require("express");
const router = express.Router();
const mongoose = require("mongoose");
const multer = require("multer");
const auth = require("../middleware/auth");
const { requireDirectKeyEnabled } = require("../middleware/directUploads");
const Voucher = require("../models/Voucher");
const JournalEntry = require("../models/JournalEntry");
const Account = require("../models/Account");
const AccountingService = require("../services/accountingService");
const {
  resolveFileUrl,
  storeFile,
  verifyDirectKey,
} = require("../services/propertyFiles");

const VOUCHER_TYPES = ["receipt", "payment"];
const BOOKKEEPER_ROLES = ["admin", "manager"];
const attachmentTypes = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
];

// Files are buffered and pushed to S3; the instance disk is ephemeral.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 1024 * 1024 * 5 },
  fileFilter: (req, file, cb) => {
    if (!attachmentTypes.includes(file.mimetype)) {
      return cb(new Error("Attachments must be PDF, JPEG, PNG, or WebP"));
    }
    cb(null, true);
  },
});

const requireBookkeeper = (req, res, next) => {
  if (!BOOKKEEPER_ROLES.includes(req.userData?.role)) {
    return res.status(403).json({ error: "Admin or manager role required" });
  }
  next();
};

const asBoolean = (value) => value === true || value === "true";
const dateOnly = (value) => (value ? new Date(value).toISOString().split("T")[0] : null);

const formatVoucher = async (v) => ({
  id: v._id,
  serialNumber: v.serial_number,
  type: v.type,
  category: v.category,
  date: dateOnly(v.date),
  description: v.description,
  amount: v.amount,
  method: v.method,
  bankName: v.bank_name,
  referenceNumber: v.reference_number,
  propertyId: v.property_id?._id,
  propertyName: v.property_id?.name,
  tenantId: v.tenant_id?._id,
  tenantName: v.tenant_id?.name,
  ownerId: v.owner_id?._id,
  ownerName: v.owner_id?.name,
  isVatApplicable: Boolean(v.is_vat_applicable),
  vatAmount: v.vat_amount || 0,
  deductCommission: Boolean(v.deduct_commission),
  commissionAmount: v.commission_amount || 0,
  createdBy: v.created_by,
  isReversed: Boolean(v.is_reversed),
  attachmentUrl: await resolveFileUrl(v.attachment_url),
});

router.get("/", auth, async (req, res) => {
  try {
    const { role, userId } = req.userData;
    const query = role === "owner" ? { owner_id: userId } : {};
    const vouchers = await Voucher.find(query)
      .populate("property_id", "name")
      .populate("tenant_id", "name")
      .populate("owner_id", "name")
      .sort({ date: -1, created_at: -1 });
    res.json(await Promise.all(vouchers.map(formatVoucher)));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/", auth, requireBookkeeper, upload.single("attachment"), requireDirectKeyEnabled("attachmentKey"), async (req, res) => {
  const data = { ...req.body };
  const amount = Number(data.amount);
  if (!VOUCHER_TYPES.includes(data.type)) {
    return res.status(400).json({ error: "Voucher type must be receipt or payment" });
  }
  if (!Number.isFinite(amount) || amount <= 0) {
    return res.status(400).json({ error: "Amount must be a positive number" });
  }
  data.isVatApplicable = asBoolean(data.isVatApplicable);
  data.deductCommission = asBoolean(data.deductCommission);
  for (const key of ["propertyId", "tenantId", "ownerId", "contractId"]) {
    if (!data[key]) delete data[key];
  }

  try {
    if (data.attachmentKey) {
      data.attachmentUrl = await verifyDirectKey("vouchers", data.attachmentKey, req.userData.userId);
    }
    delete data.attachmentKey;
    if (req.file) data.attachmentUrl = await storeFile("vouchers", req.file);
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }

  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    const voucherId = await AccountingService.createVoucher(null, data, req.userData.userId, session);
    await session.commitTransaction();
    res.status(201).json({ message: "Voucher created", id: voucherId });
  } catch (err) {
    await session.abortTransaction();
    res.status(500).json({ error: err.message });
  } finally {
    session.endSession();
  }
});

router.post("/:id/reverse", auth, requireBookkeeper, async (req, res) => {
  const reason = String(req.body?.reason || "").trim();
  if (!reason) return res.status(400).json({ error: "A reversal reason is required" });

  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    const original = await Voucher.findById(req.params.id).session(session);
    if (!original) throw new Error("Voucher not found");
    if (original.is_reversed) throw new Error("Voucher already reversed");

    const [reversal] = await Voucher.create(
      [
        {
          serial_number: `REV-${original.serial_number}`,
          type: original.type,
          category: original.category,
          date: new Date(),
          description: `Reversal of ${original.serial_number}: ${reason}`,
          amount: original.amount,
          base_amount: original.base_amount,
          method: original.method,
          bank_name: original.bank_name,
          reference_number: original.reference_number,
          property_id: original.property_id,
          tenant_id: original.tenant_id,
          owner_id: original.owner_id,
          contract_id: original.contract_id,
          created_by: req.userData.userId,
          is_reversed: true,
          vat_amount: original.vat_amount,
          commission_amount: original.commission_amount,
        },
      ],
      { session },
    );

    const entries = await JournalEntry.find({ voucher_id: original._id }).session(session);
    if (entries.length > 0) {
      // Go through addEntry so account balances are adjusted along with the journal.
      const accounts = await Account.find({}).session(session);
      for (const entry of entries) {
        const account = accounts.find((a) => String(a._id) === String(entry.account_id));
        await AccountingService.addEntry(
          reversal._id,
          account,
          entry.credit,
          entry.debit,
          `Reversal: ${entry.description || ""}`.trim(),
          session,
        );
      }
    }

    original.is_reversed = true;
    await original.save({ session });

    await session.commitTransaction();
    res.json({ message: "Voucher reversed successfully", id: reversal._id });
  } catch (err) {
    await session.abortTransaction();
    const status = /not found/.test(err.message) ? 404 : /already reversed/.test(err.message) ? 409 : 500;
    res.status(status).json({ error: err.message });
  } finally {
    session.endSession();
  }
});

module.exports = router;
