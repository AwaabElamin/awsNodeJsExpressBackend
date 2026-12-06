import {
  createClientAttachmentUpload,
  validClientAttachment,
} from "../services/clientUploads.js";

export async function createClientUpload(req, res, next) {
  if (process.env.BUILDSUDAN_CLIENT_UPLOADS_ENABLED !== "true") {
    return res.status(503).json({ message: "Client uploads are not enabled" });
  }

  const { contentType, size } = req.body || {};
  if (!validClientAttachment(contentType, size)) {
    return res.status(400).json({
      message: "Choose a JPEG, PNG, WebP or PDF file up to 2 MB",
    });
  }

  try {
    const data = await createClientAttachmentUpload(req.buildSudanClient.userId, contentType, size);
    res.set("Cache-Control", "no-store");
    return res.status(201).json({ data });
  } catch (error) {
    return next(error);
  }
}
