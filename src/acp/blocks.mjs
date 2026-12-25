const MAX_BLOCKS = 256;
const MAX_TEXT_CHARS = 1000000;
const MAX_INLINE_BYTES = 4194304;
const IMAGE_MIME = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function isPlainObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function invalidParams(message) {
  const err = new Error(message);
  err.code = "invalid_params";
  return err;
}

function decodedBytes(data) {
  if (typeof data !== "string" || data.length === 0 || data.length % 4 !== 0 || !BASE64.test(data)) return -1;
  let pad = 0;
  if (data.endsWith("==")) pad = 2;
  else if (data.endsWith("=")) pad = 1;
  return (data.length / 4) * 3 - pad;
}

function optionalString(value, field) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw invalidParams("Invalid params: " + field);
  return value;
}

function normalizeResourceLink(block) {
  if (typeof block.name !== "string" || !block.name) throw invalidParams("Invalid params: resource_link name");
  if (typeof block.uri !== "string" || !block.uri) throw invalidParams("Invalid params: resource_link uri");
  const out = { type: "resource_link", name: block.name, uri: block.uri };
  const mimeType = optionalString(block.mimeType, "resource_link mimeType");
  if (mimeType !== undefined) out.mimeType = mimeType;
  const description = optionalString(block.description, "resource_link description");
  if (description !== undefined) out.description = description;
  const title = optionalString(block.title, "resource_link title");
  if (title !== undefined) out.title = title;
  if (block.size !== undefined && block.size !== null) {
    if (typeof block.size !== "number" || !Number.isSafeInteger(block.size) || block.size < 0) {
      throw invalidParams("Invalid params: resource_link size");
    }
    out.size = block.size;
  }
  return out;
}

function normalizeImage(block) {
  if (typeof block.mimeType !== "string" || !IMAGE_MIME.has(block.mimeType)) {
    throw invalidParams("Invalid params: image mimeType");
  }
  const bytes = decodedBytes(block.data);
  if (bytes <= 0) throw invalidParams("Invalid params: image data");
  if (bytes > MAX_INLINE_BYTES) throw invalidParams("Invalid params: image data too large");
  const out = { type: "image", data: block.data, mimeType: block.mimeType };
  const uri = optionalString(block.uri, "image uri");
  if (uri !== undefined) out.uri = uri;
  return out;
}

function normalizeResource(block) {
  const resource = block.resource;
  if (!isPlainObject(resource)) throw invalidParams("Invalid params: resource");
  if (typeof resource.uri !== "string" || !resource.uri) throw invalidParams("Invalid params: resource uri");
  const mimeType = optionalString(resource.mimeType, "resource mimeType");
  const hasText = typeof resource.text === "string";
  const hasBlob = typeof resource.blob === "string";
  if (hasText === hasBlob) throw invalidParams("Invalid params: resource content");
  const out = { type: "resource", resource: { uri: resource.uri } };
  if (mimeType !== undefined) out.resource.mimeType = mimeType;
  if (hasText) {
    if (resource.text.length > MAX_TEXT_CHARS) throw invalidParams("Invalid params: resource text too large");
    out.resource.text = resource.text;
  } else {
    const bytes = decodedBytes(resource.blob);
    if (bytes < 0) throw invalidParams("Invalid params: resource blob");
    if (bytes > MAX_INLINE_BYTES) throw invalidParams("Invalid params: resource blob too large");
    out.resource.blob = resource.blob;
  }
  return out;
}

function summaryFor(block) {
  if (block.type === "text") return block.text;
  if (block.type === "resource_link") {
    const parts = ["[resource_link", "name=" + JSON.stringify(block.name), "uri=" + JSON.stringify(block.uri)];
    if (block.mimeType) parts.push("mimeType=" + JSON.stringify(block.mimeType));
    if (block.description) parts.push("description=" + JSON.stringify(block.description));
    if (block.title) parts.push("title=" + JSON.stringify(block.title));
    if (block.size !== undefined) parts.push("size=" + block.size);
    return parts.join(" ") + "]";
  }
  if (block.type === "image") {
    return "[image mimeType=" + JSON.stringify(block.mimeType) + " bytes=" + decodedBytes(block.data) + "]";
  }
  const kind = typeof block.resource.text === "string" ? "text" : "blob";
  const size = kind === "text" ? block.resource.text.length : decodedBytes(block.resource.blob);
  return "[resource uri=" + JSON.stringify(block.resource.uri) + " " + kind + "=" + size + "]";
}

export function parsePromptBlocks(blocks, capabilities) {
  if (!Array.isArray(blocks) || blocks.length === 0) throw invalidParams("Invalid params: prompt");
  if (blocks.length > MAX_BLOCKS) throw invalidParams("Invalid params: too many content blocks");
  const normalized = [];
  const parts = [];
  let chars = 0;
  for (const block of blocks) {
    if (!isPlainObject(block) || typeof block.type !== "string") throw invalidParams("Invalid params: content block");
    let next;
    if (block.type === "text") {
      if (typeof block.text !== "string") throw invalidParams("Invalid params: text block");
      chars += block.text.length;
      if (chars > MAX_TEXT_CHARS) throw invalidParams("Invalid params: prompt text too large");
      next = { type: "text", text: block.text };
    } else if (block.type === "resource_link") {
      next = normalizeResourceLink(block);
    } else if (block.type === "image") {
      if (!capabilities.image) throw invalidParams("Unsupported content block type: image");
      next = normalizeImage(block);
    } else if (block.type === "resource") {
      if (!capabilities.embeddedContext) throw invalidParams("Unsupported content block type: resource");
      next = normalizeResource(block);
    } else if (block.type === "audio") {
      throw invalidParams("Unsupported content block type: audio");
    } else {
      throw invalidParams("Unsupported content block type: " + block.type);
    }
    normalized.push(next);
    parts.push(summaryFor(next));
  }
  return { blocks: normalized, text: parts.join("\n") };
}
