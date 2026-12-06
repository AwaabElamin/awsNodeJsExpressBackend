export function requireLegacyClientAccess(req, res, next) {
  if (process.env.BUILDSUDAN_ALLOW_LEGACY_CLIENT_ACCESS === "false") {
    return res.status(410).json({ message: "Please update your app and sign in again" });
  }
  return next();
}
