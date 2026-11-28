const { isHttpUrl, isStoredKey, resolveFileUrl } = require("./propertyFiles");

const MAX_PROPERTY_IMAGES = 10;

// Returns the ordered photo list for a property, falling back to the legacy
// single image_url for documents created before galleries existed.
const collectImageUrls = (property) => {
  const urls = Array.isArray(property.image_urls)
    ? property.image_urls.filter((url) => typeof url === "string" && url.trim())
    : [];
  if (urls.length > 0) return urls;
  return property.image_url ? [property.image_url] : [];
};

// Parses the retained-URL list sent by the client (JSON array or single URL).
// Returns null when the client did not send the field at all.
const parseRetainedUrls = (raw) => {
  if (raw === undefined || raw === null) return null;
  if (Array.isArray(raw)) return raw;
  const text = String(raw).trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : [];
  } catch (_) {
    return [text];
  }
};

// Builds the final gallery: retained values first (in client order), then the
// keys of newly stored uploads. Only S3 keys or http(s) URLs are accepted.
const mergeImageUrls = (retained, uploadedKeys) => {
  const seen = new Set();
  const result = [];
  for (const url of [...(retained || []), ...(Array.isArray(uploadedKeys) ? uploadedKeys : [])]) {
    if (typeof url !== "string") continue;
    const trimmed = url.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    if (!isStoredKey(trimmed) && !isHttpUrl(trimmed)) continue;
    seen.add(trimmed);
    result.push(trimmed);
    if (result.length >= MAX_PROPERTY_IMAGES) break;
  }
  return result;
};

// Display URLs (signed for S3 keys) plus the raw keys the client must send back
// when editing, so expiring signed URLs are never stored.
const formatImages = async (property) => {
  const keys = collectImageUrls(property);
  const urls = await Promise.all(keys.map((key) => resolveFileUrl(key)));
  const imageKeys = [];
  const imageUrls = [];
  keys.forEach((key, index) => {
    if (!urls[index]) return;
    imageKeys.push(key);
    imageUrls.push(urls[index]);
  });
  return { imageUrl: imageUrls[0] || "", imageUrls, imageKeys };
};

module.exports = {
  MAX_PROPERTY_IMAGES,
  collectImageUrls,
  formatImages,
  parseRetainedUrls,
  mergeImageUrls,
};
