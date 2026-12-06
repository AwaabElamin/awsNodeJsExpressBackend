const enabled = () => process.env.PROPERTY_DIRECT_UPLOADS_ENABLED === "true";

const disabled = (res) => res.status(503).json({
  status: "fail",
  message: "Direct property uploads are disabled",
  error: "Direct property uploads are disabled",
});

const requireDirectUploads = (req, res, next) =>
  enabled() ? next() : disabled(res);

const requireDirectKeyEnabled = (field) => (req, res, next) =>
  !enabled() && Object.prototype.hasOwnProperty.call(req.body || {}, field)
    ? disabled(res)
    : next();

module.exports = { isDirectUploadsEnabled: enabled, requireDirectUploads, requireDirectKeyEnabled };
