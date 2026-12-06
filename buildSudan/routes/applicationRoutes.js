import { Router } from "express";
import {
  createAdminApplication,
  createApplication,
  createClientApplication,
  deleteAdminApplication,
  getAdminApplications,
  getEngineerApplications,
  getApplications,
  getClientAttachment,
  submitEngineerAssessment,
  updateAdminApplication,
} from "../controllers/applicationController.js";
import { requireAdminAuth } from "../middleware/adminAuth.js";
import { requireClientAuth } from "../middleware/clientAuth.js";
import { requireEngineerAuth } from "../middleware/engineerAuth.js";
import { requireLegacyClientAccess } from "../middleware/legacyClientAccess.js";
import { createClientUpload } from "../controllers/clientUploadsController.js";
import { rateLimit } from "express-rate-limit";

const router = Router();

const clientUploadLimit = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => String(req.buildSudanClient.userId),
  message: { message: "Too many upload requests; please try again later" },
});

router.post("/client/attachment-uploads", requireClientAuth, clientUploadLimit, createClientUpload);
router.get("/client/:id/attachments/:name", requireClientAuth, getClientAttachment);
router.get("/engineer/:id/attachments/:name", requireEngineerAuth, getClientAttachment);
router.get("/admin/:id/attachments/:name", requireAdminAuth, getClientAttachment);
router.get("/client", requireClientAuth, (req, res, next) => {
  req.query.username = req.buildSudanClient.username;
  return getApplications(req, res, next);
});
router.post("/client", requireClientAuth, (req, res, next) => {
  req.body = { ...req.body, username: req.buildSudanClient.username };
  return createClientApplication(req, res, next);
});
router.get("/", requireLegacyClientAccess, getApplications);
router.post("/", requireLegacyClientAccess, createApplication);
router.get("/engineer/assigned", requireEngineerAuth, getEngineerApplications);
router.post(
  "/engineer/:id/assessment",
  requireEngineerAuth,
  submitEngineerAssessment,
);
router.get("/admin/all", requireAdminAuth, getAdminApplications);
router.post("/admin", requireAdminAuth, createAdminApplication);
router.put("/admin/:id", requireAdminAuth, updateAdminApplication);
router.delete("/admin/:id", requireAdminAuth, deleteAdminApplication);

router.get("/requests", requireLegacyClientAccess, getApplications);
router.post("/requests", requireLegacyClientAccess, createApplication);
router.get("/admin/requests", requireAdminAuth, getAdminApplications);
router.post("/admin/requests", requireAdminAuth, createAdminApplication);
router.put("/admin/requests/:id", requireAdminAuth, updateAdminApplication);
router.delete("/admin/requests/:id", requireAdminAuth, deleteAdminApplication);

export default router;
