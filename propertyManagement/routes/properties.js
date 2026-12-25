const express = require("express");
const router = express.Router();
const auth = require("../middleware/auth");
const multer = require("multer");
const Property = require("../models/Property");
const Tenant = require("../models/Tenant");
const User = require("../models/User");
const {
  MAX_PROPERTY_IMAGES,
  collectImageUrls,
  formatImages,
  parseRetainedUrls,
  mergeImageUrls,
  verifyRetainedImages,
} = require("../services/propertyImages");
const { storeFile } = require("../services/propertyFiles");

// Files are buffered and pushed to S3; the instance disk is ephemeral.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 1024 * 1024 * 5 },
  fileFilter: (req, file, cb) => {
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.mimetype)) {
      return cb(new Error("Property images must be JPEG, PNG, or WebP"));
    }
    cb(null, true);
  },
});

// Accepts the legacy single "image" field alongside the gallery "images" field.
const uploadImages = upload.fields([
  { name: "image", maxCount: 1 },
  { name: "images", maxCount: MAX_PROPERTY_IMAGES },
]);
const ownsProperty = (property, userData) =>
  ["admin", "manager"].includes(userData.role) ||
  (userData.role === "owner" &&
    (String(property?.owner_id?._id || property?.owner_id || "") === String(userData.userId) ||
      (property?.ownerships || []).some(
        (ownership) => String(ownership.ownerId) === String(userData.userId),
      )));
const uploadedFiles = (req) => [
  ...((req.files && req.files.image) || []),
  ...((req.files && req.files.images) || []),
];
const storeUploads = (req) =>
  Promise.all(uploadedFiles(req).map((file) => storeFile("properties", file)));

const ownershipSnapshot = (property) => ({
  ownerId: property.owner_id ? String(property.owner_id._id || property.owner_id) : null,
  ownerships: (property.ownerships || []).map((owner) => ({
    ownerId: String(owner.ownerId),
    ownerName: owner.ownerName || "",
    percentage: owner.percentage,
  })),
});

const formatProperty = async (p) => ({
  id: p._id,
  name: p.name,
  address: p.address,
  type: p.type,
  subType: p.sub_type,
  status: p.status,
  price: p.price,
  area: p.area,
  units: p.units,
  bedrooms: p.bedrooms,
  bathrooms: p.bathrooms,
  ...(await formatImages(p)),
  allImageKeys: collectImageUrls(p),
  ownershipRevision: ownershipSnapshot(p),
  ownerId: p.owner_id?._id,
  ownerName: p.owner_id?.name,
  ownerships: p.ownerships,
});

router.get("/", auth, async (req, res) => {
  try {
    const { userId, role } = req.userData;
    let query = {};

    if (role === "owner") {
      query = { $or: [{ owner_id: userId }, { "ownerships.ownerId": userId }] };
    } else if (role === "tenant") {
      const tenant = await Tenant.findOne({
        email: (await User.findById(userId)).email,
      });
      if (tenant) query = { _id: tenant.property_id };
      else return res.json([]);
    }

    const properties = await Property.find(query)
      .populate("owner_id", "name")
      .sort({ created_at: -1 });

    res.json(await Promise.all(properties.map(formatProperty)));
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

router.post("/", auth, (req, res, next) => {
  if (!req.companyAdmin && req.userData.role !== "owner") {
    return res.status(403).json({ error: "Only property owners or company administrators can create properties" });
  }
  return next();
}, uploadImages, async (req, res) => {
  const {
    name,
    address,
    type,
    subType,
    status,
    price,
    area,
    units,
    bedrooms,
    bathrooms,
    ownerships,
  } = req.body;
  let ownerId = req.body.ownerId;

  if (req.userData.role === "owner") ownerId = req.userData.userId;

  try {
    let parsedOwnerships = [];
    if (ownerships) {
      try {
        parsedOwnerships = JSON.parse(ownerships);
      } catch {
        return res.status(400).json({ error: "Invalid ownership" });
      }
      if (!Array.isArray(parsedOwnerships)) return res.status(400).json({ error: "Invalid ownership" });
      if (req.userData.role === "owner" && parsedOwnerships.length) {
        return res.status(403).json({ error: "Only company administrators can assign ownership" });
      }
    }
    const retained = parseRetainedUrls(req.body.imageUrls) || [];
    if (req.body.imageUrl) retained.unshift(req.body.imageUrl);
    // New records have no stored photos yet, so any stored key must be a
    // direct-upload key bound to this user.
    const verified = await verifyRetainedImages(retained, [], req.userData.userId);
    const imageUrls = mergeImageUrls(verified, await storeUploads(req));

    await Property.create({
      name,
      address,
      type,
      sub_type: subType,
      status,
      price,
      area,
      units,
      bedrooms,
      bathrooms,
      image_url: imageUrls[0] || "",
      image_urls: imageUrls,
      owner_id: ownerId || null,
      ownerships: parsedOwnerships,
    });
    res.status(201).json({ message: "Created" });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.patch("/:id", auth, uploadImages, async (req, res) => {
  try {
    const { id } = req.params;
    const body = req.body;
    const property = await Property.findById(id);
    if (!property) {
      return res.status(404).json({ error: "Property not found" });
    }
    if (!ownsProperty(property, req.userData)) {
      return res.status(403).json({ error: "You do not have access to this property" });
    }
    if (Object.keys(body).some((key) => key === "moderation_hidden" || key.startsWith("moderation_hidden."))) {
      return res.status(403).json({ error: "Moderation status can only be changed through safety review" });
    }
    if (["owner", "manager"].includes(req.userData.role) && Object.keys(body).some((key) =>
      key === "owner_id" || key.startsWith("owner_id.") || key.startsWith("ownerships."))) {
      return res.status(403).json({ error: "Only company administrators can assign ownership" });
    }
    if (req.userData.role === "owner") {
      delete body.ownerId;
      delete body.ownerships;
    }
    if (body.ownerships) {
      try {
        body.ownerships = JSON.parse(body.ownerships);
      } catch {
        return res.status(400).json({ error: "Invalid ownership" });
      }
    }
    if (req.userData.role === "manager") {
      if (body.ownerId && String(body.ownerId) !== String(property.owner_id || "")) {
        return res.status(403).json({ error: "Only company administrators can assign ownership" });
      }
      if (body.ownerships !== undefined) {
        const current = ownershipSnapshot(property);
        const owners = current.ownerships.length ? current.ownerships
          : current.ownerId ? [{ ownerId: current.ownerId, percentage: 100 }] : [];
        const canonical = (entries) => entries.map((owner) => ({
          ownerId: String(owner.ownerId), percentage: Number(owner.percentage),
        })).sort((a, b) => a.ownerId.localeCompare(b.ownerId));
        if (!Array.isArray(body.ownerships) ||
            JSON.stringify(canonical(body.ownerships)) !== JSON.stringify(canonical(owners))) {
          return res.status(403).json({ error: "Only company administrators can assign ownership" });
        }
        delete body.ownerships;
      }
      delete body.ownerId;
    }
    const hasOwnershipRevision = body.expectedOwnership !== undefined;
    if (hasOwnershipRevision) {
      if (!req.companyAdmin) return res.status(403).json({ error: "Only company administrators can change ownership here" });
      let expected;
      try {
        expected = JSON.parse(body.expectedOwnership);
      } catch {
        return res.status(400).json({ error: "Invalid ownership revision" });
      }
      if (JSON.stringify(expected) !== JSON.stringify(ownershipSnapshot(property))) {
        return res.status(409).json({ error: "Property ownership changed. Refresh and try again." });
      }
      const owners = body.ownerships;
      if (!Array.isArray(owners) || owners.length === 0 ||
          owners.some((owner) => typeof owner?.ownerId !== "string" ||
            !/^[a-f\d]{24}$/i.test(owner.ownerId) || typeof owner.percentage !== "number" ||
            !Number.isFinite(owner.percentage) || owner.percentage <= 0 || owner.percentage > 100) ||
          new Set(owners.map((owner) => owner.ownerId)).size !== owners.length ||
          Math.abs(owners.reduce((total, owner) => total + owner.percentage, 0) - 100) > 0.000001) {
        return res.status(400).json({ error: "Ownership percentages must total 100%" });
      }
      const users = await User.find({ _id: { $in: owners.map((owner) => owner.ownerId) }, role: "owner" }).select("_id name");
      const names = new Map(users.map((user) => [String(user._id), user.name]));
      if (owners.some((owner) => !names.has(owner.ownerId))) {
        return res.status(400).json({ error: "Select valid property owners" });
      }
      body.ownerships = owners.map((owner) => ({
        ownerId: owner.ownerId, ownerName: names.get(owner.ownerId), percentage: owner.percentage,
      }));
      body.owner_id = owners[0].ownerId;
      delete body.ownerId;
    }
    delete body.expectedOwnership;

    // Gallery: the client sends the retained keys/URLs (in order) plus new files.
    // When neither is present the existing photos are left untouched.
    const retained = parseRetainedUrls(body.imageUrls);
    const files = uploadedFiles(req);
    const hasPhotoRevision = body.expectedImageUrls !== undefined;
    if (hasPhotoRevision) {
      let expected;
      try {
        expected = JSON.parse(body.expectedImageUrls);
      } catch {
        return res.status(400).json({ error: "Invalid photo revision" });
      }
      const current = collectImageUrls(property);
      if (!Array.isArray(expected) || expected.some((key) => typeof key !== "string")) {
        return res.status(400).json({ error: "Invalid photo revision" });
      }
      if (JSON.stringify(expected) !== JSON.stringify(current)) {
        return res.status(409).json({ error: "Property photos changed. Refresh and try again." });
      }
      if (retained === null || retained.length + files.length > MAX_PROPERTY_IMAGES) {
        return res.status(400).json({ error: "A property can have up to 10 photos" });
      }
    }
    delete body.expectedImageUrls;
    delete body.imageUrls;
    if (retained !== null || files.length > 0 || body.imageUrl) {
      const current = collectImageUrls(property);
      const requested = retained !== null ? [...retained] : [...current];
      if (body.imageUrl && retained === null) requested.unshift(body.imageUrl);
      // Retained keys must already belong to this record; new keys must be
      // direct uploads bound to the caller.
      const existing = await verifyRetainedImages(requested, current, req.userData.userId);
      const imageUrls = mergeImageUrls(existing, await storeUploads(req), current);
      body.image_urls = imageUrls;
      body.image_url = imageUrls[0] || "";
    }
    delete body.imageUrl;

    // Map camelCase to snake_case for Mongoose
    if (Object.prototype.hasOwnProperty.call(body, "subType")) {
      body.sub_type = body.subType;
      delete body.subType;
    }
    if (body.ownerId) {
      body.owner_id = body.ownerId;
      delete body.ownerId;
    }

    if (hasPhotoRevision || hasOwnershipRevision) {
      const gallery = Array.isArray(property.image_urls) ? Array.from(property.image_urls) : [];
      const conditions = [{ _id: id }];
      if (hasPhotoRevision) conditions.push({
        image_url: property.image_url == null ? null : property.image_url,
        ...(gallery.length ? { image_urls: gallery } : {
          $or: [{ image_urls: { $exists: false } }, { image_urls: null }, { image_urls: { $size: 0 } }],
        }),
      });
      if (hasOwnershipRevision) {
        const existingOwners = (property.ownerships || []).map((owner) =>
          typeof owner.toObject === "function" ? owner.toObject() : owner);
        conditions.push({ owner_id: property.owner_id || null });
        conditions.push(existingOwners.length ? { ownerships: existingOwners } : {
          $or: [{ ownerships: { $exists: false } }, { ownerships: null }, { ownerships: { $size: 0 } }],
        });
      }
      const filter = { $and: conditions };
      if (!await Property.findOneAndUpdate(filter, { $set: body })) {
        return res.status(409).json({ error: "Property photos or ownership changed. Refresh and try again." });
      }
    } else {
      await Property.findByIdAndUpdate(id, { $set: body });
    }
    res.json({ message: "Updated" });
  } catch (err) {
    res.status(err.status || 500).json({ error: err.message });
  }
});

router.delete("/:id", auth, async (req, res) => {
  try {
    const property = await Property.findById(req.params.id);
    if (!property) {
      return res.status(404).json({ error: "Property not found" });
    }
    if (!ownsProperty(property, req.userData)) {
      return res.status(403).json({ error: "You do not have access to this property" });
    }
    await Property.findByIdAndDelete(req.params.id);
    res.json({ message: "Deleted" });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
