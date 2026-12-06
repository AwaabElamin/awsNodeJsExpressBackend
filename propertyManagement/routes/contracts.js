const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth");
const { requireDirectKeyEnabled } = require("../middleware/directUploads");
const multer = require("multer");
const mongoose = require("mongoose");
const Contract = require("../models/Contract");
const Tenant = require("../models/Tenant");
const Property = require("../models/Property");
const {
  resolveFileUrl,
  storeFile,
  verifyDirectKey,
} = require("../services/propertyFiles");

const contractTypes = [
  "application/pdf",
  "image/jpeg",
  "image/png",
  "image/webp",
  "application/msword",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
];
// Files are buffered and pushed to S3; the instance disk is ephemeral.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 1024 * 1024 * 10 },
  fileFilter: (req, file, cb) => {
    if (!contractTypes.includes(file.mimetype)) {
      return cb(new Error("Contract files must be PDF, JPEG, PNG, WebP, DOC, or DOCX"));
    }
    cb(null, true);
  },
});

router.get("/", auth, async (req, res) => {
  try {
    const result = await Contract.find({})
      .populate("tenant_id", "name")
      .populate("property_id", "name")
      .sort({ created_at: -1 });

    const formatted = await Promise.all(result.map(async (c) => ({
      id: c._id,
      contractNumber: c.contract_number,
      tenantId: c.tenant_id?._id,
      tenantName: c.tenant_id?.name,
      propertyId: c.property_id?._id,
      propertyName: c.property_id?.name,
      startDate: c.start_date.toISOString().split("T")[0],
      endDate: c.end_date.toISOString().split("T")[0],
      amount: c.amount,
      status: c.status,
      fileUrl: await resolveFileUrl(c.file_url),
    })));
    res.json(formatted);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/", auth, upload.single("contractFile"), requireDirectKeyEnabled("fileKey"), async (req, res) => {
  const {
    contractNumber,
    propertyId,
    startDate,
    endDate,
    amount,
    status,
    tenantName,
    tenantEmail,
    tenantPhone,
    tenantNationalId,
  } = req.body;

  let fileUrl = null;
  try {
    if (req.file) {
      fileUrl = await storeFile("contracts", req.file);
    } else if (req.body.fileKey) {
      fileUrl = await verifyDirectKey("contracts", req.body.fileKey, req.userData.userId);
    } else if (req.body.fileUrl) {
      fileUrl = req.body.fileUrl;
    }
  } catch (err) {
    return res.status(err.status || 500).json({ error: err.message });
  }
  const session = await mongoose.startSession();
  session.startTransaction();

  try {
    const property = await Property.findById(propertyId).session(session);
    if (!property) throw Object.assign(new Error("Property not found"), { status: 404 });
    if (
      req.userData.role === "owner" &&
      String(property.owner_id) !== String(req.userData.userId) &&
      !(property.ownerships || []).some(
        (ownership) => String(ownership.ownerId) === String(req.userData.userId),
      )
    ) {
      throw Object.assign(new Error("You do not have access to this property"), { status: 403 });
    }

    let tenant;
    if (req.body.tenantId) {
      tenant = await Tenant.findById(req.body.tenantId).session(session);
      if (!tenant) throw Object.assign(new Error("Tenant not found"), { status: 404 });
      if (String(tenant.property_id) !== String(propertyId)) {
        throw Object.assign(new Error("Tenant is not assigned to this property"), { status: 400 });
      }
    } else {
      tenant = await Tenant.findOne({
        $or: [{ national_id: tenantNationalId }, { email: tenantEmail }],
      }).session(session);
    }

    if (tenant) {
      if (!req.body.tenantId) {
        tenant.name = tenantName;
        tenant.phone = tenantPhone;
        tenant.property_id = propertyId;
      }
      tenant.lease_end = endDate;
      tenant.status = "active";
      await tenant.save({ session });
    } else {
      tenant = await Tenant.create(
        [
          {
            name: tenantName,
            email: tenantEmail,
            phone: tenantPhone,
            national_id: tenantNationalId,
            property_id: propertyId,
            lease_end: endDate,
            status: "active",
          },
        ],
        { session }
      );
      tenant = tenant[0];
    }

    const contract = await Contract.create(
      [
        {
          contract_number: contractNumber,
          tenant_id: tenant._id,
          property_id: propertyId,
          start_date: startDate,
          end_date: endDate,
          amount,
          status,
          file_url: fileUrl,
        },
      ],
      { session }
    );

    await Property.findByIdAndUpdate(propertyId, { status: "مؤجر" }).session(session);

    await session.commitTransaction();
    res.status(201).json(contract[0]);
  } catch (err) {
    await session.abortTransaction();
    res.status(err.status || 500).json({ error: err.message });
  } finally {
    session.endSession();
  }
});

router.patch("/:id", auth, upload.none(), requireDirectKeyEnabled("fileKey"), async (req, res) => {
  const { id } = req.params;
  const { contractNumber, startDate, endDate, amount, status, fileKey } = req.body;
  const session = await mongoose.startSession();
  session.startTransaction();
  try {
    const existing = await Contract.findById(id).session(session);
    if (!existing) throw Object.assign(new Error("Contract not found"), { status: 404 });
    const property = await Property.findById(existing.property_id).session(session);
    if (!property) throw Object.assign(new Error("Property not found"), { status: 404 });
    if (
      req.userData.role === "owner" &&
      String(property.owner_id) !== String(req.userData.userId) &&
      !(property.ownerships || []).some(
        (ownership) => String(ownership.ownerId) === String(req.userData.userId),
      )
    ) {
      throw Object.assign(new Error("You do not have access to this contract"), { status: 403 });
    }
    if (!["admin", "manager", "owner"].includes(req.userData.role)) {
      throw Object.assign(new Error("Not allowed to update contracts"), { status: 403 });
    }
    const update = {};
    if (contractNumber) update.contract_number = contractNumber;
    if (startDate) update.start_date = startDate;
    if (endDate) update.end_date = endDate;
    if (amount) update.amount = amount;
    if (status) update.status = status;
    if (fileKey) {
      update.file_url = await verifyDirectKey("contracts", fileKey, req.userData.userId);
    }

    const contract = await Contract.findByIdAndUpdate(
      id,
      { $set: update },
      { new: true, session }
    );

    if (contract && endDate) {
      await Tenant.findByIdAndUpdate(contract.tenant_id, {
        lease_end: endDate,
      }).session(session);
    }

    await session.commitTransaction();
    res.json({ message: "Contract updated and tenant lease synchronized" });
  } catch (err) {
    await session.abortTransaction();
    res.status(err.status || 500).json({ error: err.message });
  } finally {
    session.endSession();
  }
});

module.exports = router;
