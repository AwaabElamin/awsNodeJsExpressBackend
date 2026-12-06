const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth");
const { requireDirectUploads } = require("../middleware/directUploads");
const Property = require("../models/Property");
const Tenant = require("../models/Tenant");
const User = require("../models/User");
const { createUploadPost } = require("../services/propertyFiles");

const BOOKKEEPER_ROLES = ["admin", "manager"];
const PROPERTY_UPLOAD_ROLES = [...BOOKKEEPER_ROLES, "owner"];
const fail = (res, status, message) =>
  res.status(status).json({ status: "fail", message, error: message });

const sameId = (left, right) => String(left?._id || left || "") === String(right || "");

async function requireOwnedProperty(propertyId, userData, { required = false } = {}) {
  if (!propertyId) {
    if (required) throw Object.assign(new Error("propertyId is required"), { status: 400 });
    return;
  }
  const property = await Property.findById(propertyId);
  if (!property) throw Object.assign(new Error("Property not found"), { status: 404 });
  if (
    userData.role === "owner" &&
    !sameId(property.owner_id, userData.userId) &&
    !(property.ownerships || []).some((ownership) =>
      sameId(ownership.ownerId, userData.userId),
    )
  ) {
    throw Object.assign(new Error("You do not have access to this property"), { status: 403 });
  }
  return property;
}

async function requirePaymentAccess({ userId, role }, data) {
  if (role === "tenant") {
    const user = await User.findById(userId);
    const tenant = user ? await Tenant.findOne({ email: user.email }) : null;
    if (!tenant) throw Object.assign(new Error("No tenant record linked to this account"), { status: 403 });
    if (data.tenantId && !sameId(data.tenantId, tenant._id)) {
      throw Object.assign(new Error("You cannot upload for another tenant"), { status: 403 });
    }
    if (data.propertyId && !sameId(data.propertyId, tenant.property_id)) {
      throw Object.assign(new Error("You cannot upload payment proof for another property"), { status: 403 });
    }
    return;
  }
  if (!BOOKKEEPER_ROLES.includes(role)) {
    throw Object.assign(new Error("Not allowed to upload payment proof"), { status: 403 });
  }
  if (!data.tenantId) throw Object.assign(new Error("tenantId is required"), { status: 400 });
  if (!(await Tenant.findById(data.tenantId))) {
    throw Object.assign(new Error("Tenant not found"), { status: 404 });
  }
}

router.post("/presign", auth, requireDirectUploads, async (req, res) => {
  const { folder, contentType, size } = req.body || {};
  try {
    if (!["properties", "contracts", "payments", "vouchers"].includes(folder)) {
      return fail(res, 400, "Unsupported upload purpose");
    }

    if (folder === "properties") {
      if (!PROPERTY_UPLOAD_ROLES.includes(req.userData.role)) {
        return fail(res, 403, "Not allowed to upload property images");
      }
      await requireOwnedProperty(req.body.propertyId, req.userData);
    } else if (folder === "contracts") {
      if (!["admin", "manager", "owner"].includes(req.userData.role)) {
        return fail(res, 403, "Not allowed to upload contract files");
      }
      await requireOwnedProperty(req.body.propertyId, req.userData, { required: true });
    } else if (folder === "payments") {
      await requirePaymentAccess(req.userData, req.body);
      if (req.body.propertyId) {
        await requireOwnedProperty(req.body.propertyId, req.userData);
      }
    } else if (!BOOKKEEPER_ROLES.includes(req.userData.role)) {
      return fail(res, 403, "Admin or manager role required");
    }

    const upload = await createUploadPost(folder, { contentType, size }, req.userData.userId);
    res.json({ status: "success", data: upload });
  } catch (error) {
    const status = error.status || (
      /Unsupported|File size/.test(error.message) ? 400 : 500
    );
    const message = status === 500
      ? "Unable to prepare file upload. Please try again later."
      : error.message;
    fail(res, status, message);
  }
});

module.exports = router;
