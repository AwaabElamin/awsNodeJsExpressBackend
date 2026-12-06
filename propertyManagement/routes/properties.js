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

router.post("/", auth, uploadImages, async (req, res) => {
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
      ownerships: ownerships ? JSON.parse(ownerships) : [],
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
    if (req.userData.role === "owner") {
      delete body.ownerId;
      delete body.ownerships;
    }
    if (body.ownerships) body.ownerships = JSON.parse(body.ownerships);

    // Gallery: the client sends the retained keys/URLs (in order) plus new files.
    // When neither is present the existing photos are left untouched.
    const retained = parseRetainedUrls(body.imageUrls);
    const files = uploadedFiles(req);
    delete body.imageUrls;
    if (retained !== null || files.length > 0 || body.imageUrl) {
      const current = collectImageUrls(property);
      const requested = retained !== null ? [...retained] : [...current];
      if (body.imageUrl && retained === null) requested.unshift(body.imageUrl);
      // Retained keys must already belong to this record; new keys must be
      // direct uploads bound to the caller.
      const existing = await verifyRetainedImages(requested, current, req.userData.userId);
      const imageUrls = mergeImageUrls(existing, await storeUploads(req));
      body.image_urls = imageUrls;
      body.image_url = imageUrls[0] || "";
    }
    delete body.imageUrl;

    // Map camelCase to snake_case for Mongoose
    if (body.subType) {
      body.sub_type = body.subType;
      delete body.subType;
    }
    if (body.ownerId) {
      body.owner_id = body.ownerId;
      delete body.ownerId;
    }

    await Property.findByIdAndUpdate(id, { $set: body });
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
