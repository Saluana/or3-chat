// Generated from or3-marketplace with Bun 1.3.14. Do not edit.
// Regenerate with bun packages/marketplace-cli/scripts/sync-contracts.mjs in or3-chat.
// shared/contracts/manifest.ts
var MANIFEST_FILES = {
  manifest: "or3.manifest.json",
  policy: "or3.package-policy.json",
  setup: "or3.setup.json",
  settings: "settings.schema.json",
  license: "LICENSE",
  notices: "THIRD_PARTY_NOTICES",
  readme: "README.md"
};

// shared/contracts/uploads.ts
var UPLOAD_LIMITS = {
  packageBytes: 32 * 1024 * 1024,
  sourceBytes: 32 * 1024 * 1024,
  maxOpenReservationsPerUser: 12,
  maxOutstandingBytesPerUser: 256 * 1024 * 1024,
  reservationTtlMinutes: 60,
  stagedRetentionHours: 168,
  draftRetentionHours: 336,
  maxExtractedBytes: 256 * 1024 * 1024,
  maxExtractedFiles: 2048,
  maxExpansionRatio: 60
};

// shared/validation/candidate-receipt.ts
class CandidateReceiptValidationError extends Error {
  code;
  constructor(code, message) {
    super(message);
    this.name = "CandidateReceiptValidationError";
    this.code = code;
  }
}
var CANDIDATE_RECEIPT_MAX_BYTES = 16 * 1024;
var VERIFICATION_RECEIPT_MAX_BYTES = 4 * 1024;
var CANDIDATE_ATTACH_MAX_BYTES = 64 * 1024;
var SHA256_PATTERN = /^sha256-[a-f0-9]{64}$/;
var PLUGIN_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,127}$/;
function fail(code, message) {
  throw new CandidateReceiptValidationError(code, message);
}
function canonicalReceiptJson(value) {
  if (value === null || typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      fail("field-invalid", "Receipt contains a non-finite number");
    return JSON.stringify(value);
  }
  if (Array.isArray(value))
    return `[${value.map(canonicalReceiptJson).join(",")}]`;
  if (typeof value !== "object")
    fail("field-invalid", "Receipt contains an unsupported value");
  const record = value;
  return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalReceiptJson(record[key])}`).join(",")}}`;
}
function utf8Length(value) {
  return new TextEncoder().encode(value).byteLength;
}
function checkDigest(value, field) {
  if (typeof value !== "string" || !SHA256_PATTERN.test(value)) {
    fail("digest-invalid", `Candidate receipt field "${field}" must be a lowercase sha256 digest`);
  }
  return value;
}
function checkString(value, field, maxLength) {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLength) {
    fail("field-invalid", `Candidate receipt field "${field}" must be 1–${maxLength} characters`);
  }
  return value;
}
function checkStringArray(value, field, maxItems, maxLength) {
  if (!Array.isArray(value) || value.length > maxItems) {
    fail("field-invalid", `Candidate receipt field "${field}" must be an array of at most ${maxItems} strings`);
  }
  for (const entry of value) {
    if (typeof entry !== "string" || entry.length > maxLength) {
      fail("field-invalid", `Candidate receipt field "${field}" entries must be strings of at most ${maxLength} characters`);
    }
  }
  return Object.freeze([...value]);
}
function isRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
var CANDIDATE_RECEIPT_FIELDS = new Set([
  "schemaVersion",
  "pluginId",
  "version",
  "profile",
  "archiveSha256",
  "packageTreeSha256",
  "manifestSha256",
  "sourceSha256",
  "sourceArchiveSha256",
  "authoritySha256",
  "buildProvenanceSha256",
  "requiredHostFeatures",
  "source",
  "build"
]);
function parseCandidateReceipt(raw) {
  if (!isRecord(raw))
    fail("identity-invalid", "Candidate receipt must be a JSON object");
  for (const key of Object.keys(raw)) {
    if (!CANDIDATE_RECEIPT_FIELDS.has(key)) {
      fail("field-invalid", `Candidate receipt has an unknown field: ${key}`);
    }
  }
  if (raw.schemaVersion !== 1 && raw.schemaVersion !== 2) {
    fail("schema-unsupported", `Candidate receipt schema ${String(raw.schemaVersion)} is not supported`);
  }
  const schemaVersion = raw.schemaVersion;
  const pluginId = checkString(raw.pluginId, "pluginId", 128);
  if (!PLUGIN_ID_PATTERN.test(pluginId))
    fail("identity-invalid", "Candidate receipt pluginId is malformed");
  if (!isRecord(raw.source))
    fail("identity-invalid", "Candidate receipt needs a source identity");
  if (!isRecord(raw.build))
    fail("identity-invalid", "Candidate receipt needs build inputs");
  const receipt = {
    schemaVersion,
    pluginId,
    version: checkString(raw.version, "version", 64),
    profile: checkString(raw.profile, "profile", 128),
    archiveSha256: checkDigest(raw.archiveSha256, "archiveSha256"),
    packageTreeSha256: checkDigest(raw.packageTreeSha256, "packageTreeSha256"),
    manifestSha256: checkDigest(raw.manifestSha256, "manifestSha256"),
    sourceSha256: checkDigest(raw.sourceSha256, "sourceSha256"),
    sourceArchiveSha256: schemaVersion === 2 ? checkDigest(raw.sourceArchiveSha256, "sourceArchiveSha256") : null,
    authoritySha256: checkDigest(raw.authoritySha256, "authoritySha256"),
    buildProvenanceSha256: checkDigest(raw.buildProvenanceSha256, "buildProvenanceSha256"),
    requiredHostFeatures: checkStringArray(raw.requiredHostFeatures, "requiredHostFeatures", 64, 128),
    source: {
      revision: checkString(raw.source.revision, "source.revision", 256),
      dirty: typeof raw.source.dirty === "boolean" ? raw.source.dirty : fail("field-invalid", "Candidate receipt source.dirty must be a boolean")
    },
    build: {
      bunVersion: checkString(raw.build.bunVersion, "build.bunVersion", 64),
      sdkVersion: checkString(raw.build.sdkVersion, "build.sdkVersion", 64),
      sdkArtifactSha256: checkDigest(raw.build.sdkArtifactSha256, "build.sdkArtifactSha256"),
      lockfileSha256: raw.build.lockfileSha256 === null ? null : checkDigest(raw.build.lockfileSha256, "build.lockfileSha256"),
      command: checkString(raw.build.command, "build.command", 512)
    }
  };
  if (utf8Length(canonicalReceiptJson(receipt)) > CANDIDATE_RECEIPT_MAX_BYTES) {
    fail("oversized", "Candidate receipt exceeds 16 KiB");
  }
  return receipt;
}
var VERIFICATION_RECEIPT_FIELDS = new Set([
  "schemaVersion",
  "candidateReceiptSha256",
  "hostBuild",
  "hostFeatures",
  "scope",
  "outcome",
  "recordedAt"
]);
function parseDeveloperVerificationReceipt(raw) {
  if (!isRecord(raw))
    fail("identity-invalid", "Verification receipt must be a JSON object");
  for (const key of Object.keys(raw)) {
    if (!VERIFICATION_RECEIPT_FIELDS.has(key)) {
      fail("field-invalid", `Verification receipt has an unknown field: ${key}`);
    }
  }
  if (raw.schemaVersion !== 1) {
    fail("schema-unsupported", `Verification receipt schema ${String(raw.schemaVersion)} is not supported`);
  }
  if (raw.scope !== "runtime-canary" && raw.scope !== "recorded-interaction-check") {
    fail("field-invalid", "Verification receipt scope must be runtime-canary or recorded-interaction-check");
  }
  if (raw.outcome !== "passed" && raw.outcome !== "failed") {
    fail("field-invalid", "Verification receipt outcome must be passed or failed");
  }
  const receipt = {
    schemaVersion: 1,
    candidateReceiptSha256: checkDigest(raw.candidateReceiptSha256, "candidateReceiptSha256"),
    hostBuild: checkString(raw.hostBuild, "hostBuild", 128),
    hostFeatures: checkStringArray(raw.hostFeatures, "hostFeatures", 64, 128),
    scope: raw.scope,
    outcome: raw.outcome,
    recordedAt: checkString(raw.recordedAt, "recordedAt", 64)
  };
  if (utf8Length(canonicalReceiptJson(receipt)) > VERIFICATION_RECEIPT_MAX_BYTES) {
    fail("oversized", "Verification receipt exceeds 4 KiB");
  }
  return receipt;
}

// shared/validation/license.ts
var IDENTIFIER = /^[A-Za-z0-9][A-Za-z0-9.+-]*$/;
var MAX_TOKENS = 64;
function isSpdxExpression(value, maxLength = 128) {
  if (typeof value !== "string")
    return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLength)
    return false;
  if (/[\u0000-\u001f\u007f]/.test(trimmed))
    return false;
  const tokens = trimmed.match(/\(|\)|[^\s()]+/g) ?? [];
  if (tokens.length === 0 || tokens.length > MAX_TOKENS)
    return false;
  let depth = 0;
  let expectOperand = true;
  for (let index = 0;index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token === "(") {
      if (!expectOperand)
        return false;
      depth += 1;
      continue;
    }
    if (token === ")") {
      if (expectOperand || depth === 0)
        return false;
      depth -= 1;
      continue;
    }
    if (token === "WITH") {
      if (expectOperand)
        return false;
      const next = tokens[index + 1];
      if (!next || next === "(" || next === ")" || next === "WITH")
        return false;
      if (!IDENTIFIER.test(next))
        return false;
      if (next === "AND" || next === "OR")
        return false;
      index += 1;
      continue;
    }
    if (token === "AND" || token === "OR") {
      if (expectOperand)
        return false;
      expectOperand = true;
      continue;
    }
    if (!IDENTIFIER.test(token))
      return false;
    if (!expectOperand)
      return false;
    expectOperand = false;
  }
  return depth === 0 && !expectOperand;
}

// shared/validation/primitives.ts
function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// shared/contracts/catalog.ts
var CATALOG_CATEGORIES = [
  "research",
  "writing",
  "developer-tools",
  "automation",
  "data",
  "design",
  "utilities",
  "business",
  "social",
  "images",
  "pdf",
  "other"
];
var CATALOG_TAGS = [
  "research",
  "productivity",
  "education",
  "writing",
  "communication",
  "automation",
  "data",
  "integrations",
  "design",
  "developer-tools"
];
var CATALOG_TONES = ["sky", "violet", "emerald", "amber", "rose", "slate"];
var CATALOG_LIMITS = {
  defaultPageSize: 24,
  maxPageSize: 48,
  maxSearchLength: 80,
  maxTags: 3,
  maxExternalCostNoteLength: 200,
  maxScreenshots: 6,
  maxScreenshotBytes: 2 * 1024 * 1024,
  maxScreenshotAltLength: 160,
  maxReleaseNotesLength: 4000,
  maxExcludedIds: 24
};

// shared/validation/catalog.ts
var PLUGIN_ID_PATTERN2 = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/;
var NUMERIC = "(?:0|[1-9]\\d*)";
var PRERELEASE = "(?:-(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*)(?:\\.(?:0|[1-9]\\d*|\\d*[A-Za-z-][0-9A-Za-z-]*))*)?";
var BUILD = "(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?";
var SEMVER_PATTERN = new RegExp(`^${NUMERIC}\\.${NUMERIC}\\.${NUMERIC}${PRERELEASE}${BUILD}$`);
var MAX_PLUGIN_ID_LENGTH = 128;
var MAX_VERSION_LENGTH = 64;
var MAX_URL_LENGTH = 300;
function isPluginId(value) {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_PLUGIN_ID_LENGTH && PLUGIN_ID_PATTERN2.test(value);
}
function isSemverVersion(value) {
  return typeof value === "string" && value.length <= MAX_VERSION_LENGTH && SEMVER_PATTERN.test(value);
}
function isCatalogCategory(value) {
  return typeof value === "string" && CATALOG_CATEGORIES.includes(value);
}
function normalizeCatalogCategory(value) {
  if (value === "text")
    return "writing";
  if (value === "developer")
    return "developer-tools";
  return isCatalogCategory(value) ? value : null;
}
function isCatalogTag(value) {
  return typeof value === "string" && CATALOG_TAGS.includes(value);
}
function isCatalogTone(value) {
  return typeof value === "string" && CATALOG_TONES.includes(value);
}
function issue(path, code, message) {
  return { path, code, message };
}
function normalizeHttpsUrl(value) {
  if (typeof value !== "string")
    return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_URL_LENGTH)
    return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed))
    return null;
  let url;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.protocol !== "https:")
    return null;
  if (!url.hostname || url.username || url.password)
    return null;
  return url.toString();
}
function normalizeNote(value, maxLength) {
  if (typeof value !== "string")
    return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength)
    return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed))
    return null;
  return trimmed;
}
function packageImagePath(value) {
  if (typeof value !== "string" || value.length > 240 || /[\u0000-\u001f\u007f\\:]/.test(value))
    return null;
  if (value.split("/").some((part) => !part || part === "." || part === ".."))
    return null;
  return /\.(png|webp)$/i.test(value) ? value : null;
}
function manifestIconName(value) {
  return typeof value === "string" && /^lucide:[a-z0-9]+(?:-[a-z0-9]+)*$/.test(value) && value.length <= 72 ? value : null;
}
function youtubeVideoId(value) {
  const normalized = normalizeHttpsUrl(value);
  if (!normalized)
    return null;
  const url = new URL(normalized);
  if (url.port)
    return null;
  let id = null;
  if (url.hostname === "youtu.be") {
    id = url.pathname.slice(1);
  } else if (["youtube.com", "www.youtube.com", "m.youtube.com", "www.youtube-nocookie.com"].includes(url.hostname)) {
    id = url.pathname === "/watch" ? url.searchParams.get("v") : url.pathname.match(/^\/(?:embed|shorts)\/([\w-]+)$/)?.[1] ?? null;
  }
  return id && /^[A-Za-z0-9_-]{11}$/.test(id) ? id : null;
}
function normalizeReleaseNotes(value) {
  if (typeof value !== "string" || value.length > CATALOG_LIMITS.maxReleaseNotesLength || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value))
    return null;
  return value.replace(/\r\n?/g, `
`).trim() || null;
}
function parseScreenshots(value) {
  if (!Array.isArray(value) || value.length > CATALOG_LIMITS.maxScreenshots)
    return null;
  const screenshots = [];
  for (const entry of value) {
    if (!isPlainObject(entry))
      return null;
    const path = packageImagePath(entry.path);
    const alt = normalizeNote(entry.alt, CATALOG_LIMITS.maxScreenshotAltLength);
    if (!path || !alt || screenshots.some((image) => image.path === path))
      return null;
    screenshots.push({ path, alt });
  }
  return screenshots;
}
function normalizeGlyph(value) {
  if (typeof value !== "string")
    return null;
  const trimmed = value.trim();
  const codepoints = [...trimmed];
  if (codepoints.length === 0 || codepoints.length > 4)
    return null;
  if (codepoints.some((character) => /[\u0000-\u001f\u007f]/.test(character)))
    return null;
  return trimmed;
}
function parseListingMetadata(input) {
  if (!isPlainObject(input)) {
    return { ok: false, issues: [issue("listing", "listing-invalid", "Listing must be an object.")] };
  }
  const issues = [];
  const category = normalizeCatalogCategory(input.category);
  if (!category) {
    issues.push(issue("listing.category", "category-invalid", `Category must be one of: ${CATALOG_CATEGORIES.join(", ")}.`));
  }
  const tags = [];
  if (input.tags !== undefined) {
    if (!Array.isArray(input.tags)) {
      issues.push(issue("listing.tags", "tags-invalid", "Tags must be an array."));
    } else if (input.tags.length > CATALOG_LIMITS.maxTags) {
      issues.push(issue("listing.tags", "tags-too-many", `At most ${CATALOG_LIMITS.maxTags} tags are allowed.`));
    } else {
      for (const tag of input.tags) {
        if (!isCatalogTag(tag)) {
          issues.push(issue("listing.tags", "tag-invalid", "Tags must come from the catalog list."));
          break;
        }
        if (tags.includes(tag)) {
          issues.push(issue("listing.tags", "tag-duplicate", "Tags must be unique."));
          break;
        }
        tags.push(tag);
      }
    }
  }
  let icon;
  if (input.icon !== undefined) {
    if (!isPlainObject(input.icon)) {
      issues.push(issue("listing.icon", "icon-invalid", "Icon must be an object."));
    } else {
      const glyph = normalizeGlyph(input.icon.glyph);
      const tone = input.icon.tone;
      if (!glyph)
        issues.push(issue("listing.icon.glyph", "icon-glyph-invalid", "Icon glyph is required."));
      if (!isCatalogTone(tone)) {
        issues.push(issue("listing.icon.tone", "icon-tone-invalid", "Icon tone is not supported."));
      }
      if (glyph && isCatalogTone(tone))
        icon = { glyph, tone };
    }
  }
  const listing = {
    category: category ?? "other",
    tags
  };
  if (icon)
    listing.icon = icon;
  if (input.supportUrl !== undefined) {
    const supportUrl = normalizeHttpsUrl(input.supportUrl);
    if (!supportUrl) {
      issues.push(issue("listing.supportUrl", "url-invalid", "Support URL must be an absolute HTTPS URL."));
    } else {
      listing.supportUrl = supportUrl;
    }
  }
  if (input.privacyUrl !== undefined) {
    const privacyUrl = normalizeHttpsUrl(input.privacyUrl);
    if (!privacyUrl) {
      issues.push(issue("listing.privacyUrl", "url-invalid", "Privacy URL must be an absolute HTTPS URL."));
    } else {
      listing.privacyUrl = privacyUrl;
    }
  }
  if (input.sourceRepositoryUrl !== undefined) {
    const url = normalizeHttpsUrl(input.sourceRepositoryUrl);
    if (url)
      listing.sourceRepositoryUrl = url;
    else
      issues.push(issue("listing.sourceRepositoryUrl", "url-invalid", "Source repository URL must be an absolute HTTPS URL."));
  }
  if (input.youtubeUrl !== undefined) {
    const id = youtubeVideoId(input.youtubeUrl);
    if (id)
      listing.youtubeUrl = `https://www.youtube.com/watch?v=${id}`;
    else
      issues.push(issue("listing.youtubeUrl", "youtube-url-invalid", "Enter an HTTPS link to a YouTube video."));
  }
  parseDraftExtras(input, listing, [], issues);
  if (input.externalCostNote !== undefined) {
    const note = normalizeNote(input.externalCostNote, CATALOG_LIMITS.maxExternalCostNoteLength);
    if (!note) {
      issues.push(issue("listing.externalCostNote", "external-cost-note-invalid", `External cost note must be 1–${CATALOG_LIMITS.maxExternalCostNoteLength} characters.`));
    } else {
      listing.externalCostNote = note;
    }
  }
  if (issues.length > 0)
    return { ok: false, issues };
  return { ok: true, value: listing };
}
function parseDraftListingMetadata(input) {
  if (!isPlainObject(input)) {
    return { ok: false, issues: [issue("listing", "listing-invalid", "Listing must be an object.")] };
  }
  const issues = [];
  const listing = {};
  const cleared = [];
  if (input.category === null)
    cleared.push("category");
  if (input.category !== undefined && input.category !== null) {
    const category = normalizeCatalogCategory(input.category);
    if (!category) {
      issues.push(issue("listing.category", "category-invalid", `Category must be one of: ${CATALOG_CATEGORIES.join(", ")}.`));
    } else {
      listing.category = category;
    }
  }
  if (input.tags === null)
    cleared.push("tags");
  if (input.tags !== undefined && input.tags !== null) {
    if (!Array.isArray(input.tags)) {
      issues.push(issue("listing.tags", "tags-invalid", "Tags must be an array."));
    } else if (input.tags.length > CATALOG_LIMITS.maxTags) {
      issues.push(issue("listing.tags", "tags-too-many", `At most ${CATALOG_LIMITS.maxTags} tags are allowed.`));
    } else {
      const tags = [];
      for (const tag of input.tags) {
        if (!isCatalogTag(tag)) {
          issues.push(issue("listing.tags", "tag-invalid", "Tags must come from the catalog list."));
          break;
        }
        if (tags.includes(tag)) {
          issues.push(issue("listing.tags", "tag-duplicate", "Tags must be unique."));
          break;
        }
        tags.push(tag);
      }
      if (!issues.length)
        listing.tags = tags;
    }
  }
  if (input.icon === null)
    cleared.push("icon");
  if (input.icon !== undefined && input.icon !== null) {
    if (!isPlainObject(input.icon)) {
      issues.push(issue("listing.icon", "icon-invalid", "Icon must be an object."));
    } else {
      const glyph = normalizeGlyph(input.icon.glyph);
      const tone = input.icon.tone;
      if (!glyph)
        issues.push(issue("listing.icon.glyph", "icon-glyph-invalid", "Icon glyph is required."));
      if (!isCatalogTone(tone)) {
        issues.push(issue("listing.icon.tone", "icon-tone-invalid", "Icon tone is not supported."));
      }
      if (glyph && isCatalogTone(tone))
        listing.icon = { glyph, tone };
    }
  }
  for (const key of ["supportUrl", "privacyUrl", "sourceRepositoryUrl", "youtubeUrl"]) {
    const value = input[key];
    if (value === null) {
      cleared.push(key);
      continue;
    }
    if (value === undefined)
      continue;
    if (typeof value !== "string") {
      issues.push(issue(`listing.${key}`, "url-invalid", `${key} must be a string.`));
      continue;
    }
    const trimmed = value.trim();
    if (trimmed.length === 0)
      continue;
    if (trimmed.length > MAX_URL_LENGTH || /[\u0000-\u001f\u007f]/.test(trimmed)) {
      issues.push(issue(`listing.${key}`, "url-invalid", `${key} is too long or contains control characters.`));
      continue;
    }
    listing[key] = trimmed;
  }
  if (input.externalCostNote === null)
    cleared.push("externalCostNote");
  if (input.externalCostNote !== undefined && input.externalCostNote !== null) {
    const note = normalizeNote(input.externalCostNote, CATALOG_LIMITS.maxExternalCostNoteLength);
    if (!note) {
      issues.push(issue("listing.externalCostNote", "external-cost-note-invalid", `External cost note must be 1–${CATALOG_LIMITS.maxExternalCostNoteLength} characters.`));
    } else {
      listing.externalCostNote = note;
    }
  }
  parseDraftExtras(input, listing, cleared, issues);
  if (issues.length > 0)
    return { ok: false, issues };
  return { ok: true, value: { value: listing, cleared } };
}
function parseDraftExtras(input, listing, cleared, issues) {
  if (input.screenshots === null)
    cleared.push("screenshots");
  else if (input.screenshots !== undefined) {
    const screenshots = parseScreenshots(input.screenshots);
    if (screenshots)
      listing.screenshots = screenshots;
    else
      issues.push(issue("listing.screenshots", "screenshots-invalid", `Choose up to ${CATALOG_LIMITS.maxScreenshots} distinct package PNG or WebP paths, each with alt text.`));
  }
  if (input.releaseNotes === null)
    cleared.push("releaseNotes");
  else if (input.releaseNotes !== undefined) {
    const notes = normalizeReleaseNotes(input.releaseNotes);
    if (notes)
      listing.releaseNotes = notes;
    else
      issues.push(issue("listing.releaseNotes", "release-notes-invalid", `Release notes must be 1–${CATALOG_LIMITS.maxReleaseNotesLength} characters of plain text.`));
  }
}

// shared/validation/manifest.ts
var MAX_STRING = 512;
function readString(value, max = MAX_STRING) {
  if (typeof value !== "string")
    return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max)
    return null;
  if (/[\u0000-\u001f\u007f]/.test(trimmed))
    return null;
  return trimmed;
}
function readStringArray(value, max = 64) {
  if (!Array.isArray(value) || value.length > max)
    return null;
  const entries = [];
  for (const entry of value) {
    const text = readString(entry, 128);
    if (!text)
      return null;
    entries.push(text);
  }
  return entries;
}
function readEngines(value) {
  if (!isPlainObject(value))
    return null;
  const or3 = readString(value.or3, 64);
  const pluginApi = readString(value.pluginApi, 64);
  if (!or3 || !pluginApi)
    return null;
  return { or3, pluginApi };
}
function parseManifestV2(input) {
  if (!isPlainObject(input)) {
    return { ok: false, issues: [{ path: "manifest", code: "manifest-invalid", message: "Manifest must be an object." }] };
  }
  const issues = [];
  const push = (path, code, message) => issues.push({ path, code, message });
  if (input.manifestVersion !== 2) {
    push("manifestVersion", "manifest-version-unsupported", "manifestVersion must be 2.");
  }
  const id = readString(input.id, 128);
  if (!isPluginId(id)) {
    push("id", "plugin-id-invalid", "A dotted lowercase plugin id is required.");
  }
  const name = readString(input.name, 80);
  if (!name)
    push("name", "name-invalid", "A display name of 1–80 characters is required.");
  const version = input.version;
  if (!isSemverVersion(version)) {
    push("version", "version-invalid", "version must be strict semver, for example 1.2.0.");
  }
  const engines = readEngines(input.engines);
  if (!engines)
    push("engines", "engines-invalid", "engines.or3 and engines.pluginApi are required.");
  const runtime = isPlainObject(input.runtime) ? input.runtime : null;
  const client = runtime && isPlainObject(runtime.client) ? runtime.client : null;
  const clientEntry = client ? readString(client.entry, 256) : null;
  const server = runtime && isPlainObject(runtime.server) ? runtime.server : null;
  const hasServerEntry = Boolean(server && (readString(server.entry, 256) || Array.isArray(server.routes) && server.routes.some((route) => isPlainObject(route) && readString(route.handler, 256))));
  if (!clientEntry && (runtime?.client !== undefined || !hasServerEntry)) {
    push("runtime.client.entry", "client-entry-missing", "A client or server runtime entry is required.");
  }
  const { worksOffline } = input;
  if (worksOffline !== undefined && typeof worksOffline !== "boolean") {
    push("worksOffline", "works-offline-invalid", "worksOffline must be a boolean.");
  }
  const trust = readString(input.trust, 64);
  if (!trust)
    push("trust", "trust-invalid", "A trust level is required.");
  let features = [];
  if (input.features !== undefined) {
    const parsed = isPlainObject(input.features) ? input.features.required : undefined;
    const required = parsed === undefined ? readStringArray(input.features) : readStringArray(parsed);
    if (required === null)
      push("features", "features-invalid", "features must be a list of strings.");
    else
      features = required;
  }
  let grants = [];
  if (input.requestedGrants !== undefined) {
    const parsed = readStringArray(input.requestedGrants);
    if (parsed === null)
      push("requestedGrants", "grants-invalid", "requestedGrants must be a list of strings.");
    else
      grants = parsed;
  }
  const settings = isPlainObject(input.settings) ? input.settings : null;
  const settingsSchemaPath = settings ? readString(settings.schema, 256) : null;
  let stateCompatibility = null;
  if (isPlainObject(input.stateCompatibility)) {
    const rollback = readString(input.stateCompatibility.rollback, 32);
    const reads = isPlainObject(input.stateCompatibility.reads) ? input.stateCompatibility.reads : null;
    const minimum = reads && Number.isInteger(reads.minimum) ? reads.minimum : null;
    if (rollback && minimum !== null)
      stateCompatibility = { rollback, minimum };
  }
  const summary = readString(input.description, 280) ?? readString(input.summary, 280);
  let license = null;
  if (input.license !== undefined) {
    if (!isSpdxExpression(input.license)) {
      push("license", "license-invalid", "license must be an SPDX expression such as MIT or Apache-2.0.");
    } else {
      license = input.license.trim();
    }
  }
  if (issues.length > 0)
    return { ok: false, issues };
  return {
    ok: true,
    value: {
      id,
      name,
      version,
      summary,
      iconPath: packageImagePath(input.icon),
      iconName: manifestIconName(input.iconName),
      engines,
      profile: features.includes("or3-portable-client-v1") ? "or3-portable-client-v1" : trust === "trusted-host" && client?.isolation === "host" ? "or3-trusted-host-v2" : null,
      clientEntry,
      runtimeKind: hasServerEntry ? clientEntry ? "client-server" : "server-only" : "client-only",
      ...typeof worksOffline === "boolean" ? { worksOffline } : {},
      trust,
      features,
      requestedGrants: grants,
      settingsSchemaPath,
      stateCompatibility,
      license
    }
  };
}

// shared/validation/archive-safety.ts
function isCredentialPath(path) {
  const parts = path.toLowerCase().split("/");
  const name = parts.pop() ?? "";
  return parts.some((part) => [".ssh", ".aws", ".gnupg", ".git"].includes(part)) || /^(?:\.npmrc|\.netrc|\.pypirc|\.git-credentials|\.envrc|\.env|\.dev\.vars)(?:\.|$)/.test(name) || /^(?:id_(?:rsa|dsa|ecdsa|ed25519)(?:_sk)?)(?:$|\.(?!pub$))/.test(name) || /\.(?:env|pem|key|p8|p12|pfx|jks|keystore|ppk|kdbx)$/.test(name) || /^(?:.*[-_.])?service[-_]?account(?:[-_.].*)?\.json$/.test(name) || /secret|credential/.test(name) && !/\.([cm]?[jt]sx?|vue|svelte|css|html)$/.test(name);
}
var signatures = [
  ["secret-aws-key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}/],
  ["secret-private-key", /-----BEGIN (?:(?:RSA|DSA|EC|OPENSSH|ENCRYPTED|PGP) )?PRIVATE KEY(?: BLOCK)?-----/],
  ["secret-openai-key", /\bsk-[A-Za-z0-9_-]{20}/],
  ["secret-github-token", /\b(?:gh[pousr]_[A-Za-z0-9]{30}|github_pat_[A-Za-z0-9_]{40})/],
  ["secret-slack-token", /\bxox[abpr]-[A-Za-z0-9-]{10}/],
  ["secret-stripe-key", /\b[rs]k_(?:live|test)_[A-Za-z0-9]{16}/],
  ["secret-npm-token", /\bnpm_[A-Za-z0-9]{30}/],
  ["secret-google-key", /\bAIza[0-9A-Za-z_-]{35}/]
];
function placeholder(value) {
  return /^(?:\$|<|process\.env\.|Bun\.env\.|(?:YOUR|EXAMPLE|PLACEHOLDER|REPLACE|CHANGEME|DUMMY|REDACTED)(?:[_ .-]|$)|x+$|\*+$)/i.test(value);
}
function scanCredentialText(text, filename = "") {
  const codes = signatures.filter(([, pattern]) => pattern.test(text)).map(([code]) => code);
  if (/(?:^|\/)bunfig\.toml$/i.test(filename)) {
    for (const line of text.split(/\r?\n/)) {
      if (line.trimStart().startsWith("#"))
        continue;
      const literals = line.matchAll(/\b(?:token|password|_authToken|_auth)["']?\s*=\s*["']([^"'\r\n]{1,512})["']/gi);
      const urls = line.matchAll(/https?:\/\/(?:[^:/@\s"']{0,128}:)?([^/@\s"']{1,512})@/gi);
      if ([...literals, ...urls].some((match) => match[1] && !placeholder(match[1]))) {
        codes.push("secret-registry-auth");
        break;
      }
    }
  }
  for (const match of text.matchAll(/\b(?:api[_-]?key|access[_-]?token|auth[_-]?token|client[_-]?secret|private[_-]?key|password|secret[_-]?key)["']?\s{0,32}[:=]\s{0,32}["']([A-Za-z0-9+/_=.-]{20,512})["']/gi)) {
    const value = match[1];
    if (value && !placeholder(value) && /\d/.test(value) && /[a-z]/i.test(value) && new Set(value).size >= 10) {
      codes.push("secret-literal");
      break;
    }
  }
  return codes;
}
function scanFile(path, found) {
  if (isCredentialPath(path))
    found.add("secret-file");
  for (const code of scanCredentialText(path))
    found.add(code);
  let tail = "";
  const decoder = new TextDecoder;
  return (bytes) => {
    for (let i = 0;i < bytes.length; i += 32768) {
      const text = tail + decoder.decode(bytes.subarray(i, i + 32768)).replace(/\0/g, "");
      for (const code of scanCredentialText(text, path))
        found.add(code);
      tail = text.slice(-1024);
    }
  };
}
var archiveSafetyMessage = "Remove credential files and embedded keys or tokens from the archive. Rotate any exposed credentials and rebuild.";

// shared/validation/zip.ts
var invalid = (_status, _code, message) => {
  throw new Error(message);
};
var EOCD_SIGNATURE = 101010256;
var CENTRAL_SIGNATURE = 33639248;
var LOCAL_SIGNATURE = 67324752;
var MAX_COMMENT = 65535;

class ByteReader {
  view;
  offset = 0;
  constructor(view) {
    this.view = view;
  }
  get position() {
    return this.offset;
  }
  seek(offset) {
    this.offset = offset;
  }
  skip(bytes) {
    this.offset += bytes;
  }
  u16() {
    const value = this.view.getUint16(this.offset, true);
    this.offset += 2;
    return value;
  }
  u32() {
    const value = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return value;
  }
}
function findEndOfCentralDirectory(bytes, view) {
  const minimum = Math.max(0, bytes.byteLength - (MAX_COMMENT + 22));
  for (let offset = bytes.byteLength - 22;offset >= minimum; offset -= 1) {
    if (view.getUint32(offset, true) === EOCD_SIGNATURE)
      return offset;
  }
  return -1;
}
function readDirectory(bytes, view, fail2 = invalid) {
  const eocd = findEndOfCentralDirectory(bytes, view);
  if (eocd < 0) {
    fail2(422, "package-not-a-zip", "The uploaded package is not a readable ZIP archive.", {
      action: "repack-package"
    });
  }
  const reader = new ByteReader(view);
  reader.seek(eocd + 10);
  const count = reader.u16();
  const directorySize = reader.u32();
  const directoryOffset = reader.u32();
  if (count > UPLOAD_LIMITS.maxExtractedFiles) {
    fail2(422, "package-too-many-files", "The package contains too many files.", {
      action: "repack-package"
    });
  }
  if (directoryOffset + directorySize > eocd) {
    fail2(422, "package-directory-invalid", "The package directory is out of bounds.", {
      action: "repack-package"
    });
  }
  const entries = [];
  reader.seek(directoryOffset);
  for (let index = 0;index < count; index += 1) {
    if (reader.position + 46 > bytes.byteLength) {
      fail2(422, "package-directory-truncated", "The package directory is truncated.", {
        action: "repack-package"
      });
    }
    if (reader.u32() !== CENTRAL_SIGNATURE) {
      fail2(422, "package-directory-invalid", "The package directory is malformed.", {
        action: "repack-package"
      });
    }
    reader.skip(6);
    const method = reader.u16();
    reader.skip(8);
    const compressedSize = reader.u32();
    const uncompressedSize = reader.u32();
    const nameLength = reader.u16();
    const extraLength = reader.u16();
    const commentLength = reader.u16();
    reader.skip(8);
    const localOffset = reader.u32();
    if (reader.position + nameLength + extraLength + commentLength > directoryOffset + directorySize) {
      fail2(422, "package-directory-truncated", "The package directory is truncated.", { action: "repack-package" });
    }
    const nameBytes = bytes.subarray(reader.position, reader.position + nameLength);
    const name = new TextDecoder().decode(nameBytes);
    reader.skip(nameLength + extraLength + commentLength);
    if (localOffset + 30 > directoryOffset || view.getUint32(localOffset, true) !== LOCAL_SIGNATURE) {
      fail2(422, "package-entry-invalid", "A package entry has a malformed local header.", { action: "repack-package" });
    }
    const localNameLength = view.getUint16(localOffset + 26, true);
    const localExtraLength = view.getUint16(localOffset + 28, true);
    const localName = bytes.subarray(localOffset + 30, localOffset + 30 + localNameLength);
    if (localNameLength !== nameLength || !nameBytes.every((byte, index2) => localName[index2] === byte) || view.getUint16(localOffset + 8, true) !== method || localOffset + 30 + localNameLength + localExtraLength + compressedSize > directoryOffset) {
      fail2(422, "package-entry-invalid", "A package entry disagrees with its directory.", { action: "repack-package" });
    }
    entries.push({ name, method, compressedSize, uncompressedSize, localOffset });
  }
  if (reader.position !== directoryOffset + directorySize) {
    fail2(422, "package-directory-invalid", "The package directory does not match its declared size.", { action: "repack-package" });
  }
  return entries;
}
function isNormalizedPath(name) {
  if (!name || name.startsWith("/") || name.includes("\\") || name.includes("\x00"))
    return false;
  if (/^[a-zA-Z]:/.test(name))
    return false;
  const segments = (name.endsWith("/") ? name.slice(0, -1) : name).split("/");
  return segments.every((segment) => segment !== "" && segment !== "." && segment !== "..");
}
async function countExpanded(data, ceiling, format, fail2, output, visit) {
  const stream = new Blob([data]).stream().pipeThrough(new DecompressionStream(format));
  const reader = stream.getReader();
  let total = 0;
  try {
    for (;; ) {
      const { done, value } = await reader.read();
      if (done)
        break;
      if (!value)
        continue;
      if (total + value.byteLength > ceiling) {
        await reader.cancel().catch(() => {
          return;
        });
        fail2(422, "package-entry-too-large", "A package entry expands beyond the extraction limit.", {
          action: "repack-package"
        });
      }
      output?.set(value, total);
      visit?.(value);
      total += value.byteLength;
    }
  } catch (error) {
    await reader.cancel().catch(() => {
      return;
    });
    throw error;
  } finally {
    reader.releaseLock?.();
  }
  return total;
}
async function inflateBounded(data, ceiling, format, fail2 = invalid) {
  const output = new Uint8Array(ceiling);
  const total = await countExpanded(data, ceiling, format, fail2, output);
  return output.subarray(0, total);
}
function entryData(bytes, view, entry, fail2) {
  const reader = new ByteReader(view);
  reader.seek(entry.localOffset);
  if (reader.u32() !== LOCAL_SIGNATURE) {
    fail2(422, "package-entry-invalid", "A package entry has a malformed local header.", {
      action: "repack-package"
    });
  }
  reader.skip(22);
  const nameLength = reader.u16();
  const extraLength = reader.u16();
  const dataStart = reader.position + nameLength + extraLength;
  return bytes.subarray(dataStart, dataStart + entry.compressedSize);
}
function isReadablePath(name) {
  return name.length <= 4096 && !/[\u0000-\u001f\u007f\u202a-\u202e\u2066-\u2069]/.test(name);
}
async function verifyEntrySizes(bytes, view, entries, inspect) {
  for (const entry of entries) {
    if (!isReadablePath(entry.name)) {
      throw new Error("Choose an archive with readable file paths.");
    }
    const data = entryData(bytes, view, entry, invalid);
    if (entry.method !== 0 && entry.method !== 8)
      throw new Error("Use stored or deflated ZIP files.");
    const flags = view.getUint16(entry.localOffset + 6, true);
    if (flags & 1)
      throw new Error("Remove ZIP encryption before uploading.");
    if (!(flags & 8) && (view.getUint32(entry.localOffset + 18, true) !== entry.compressedSize || view.getUint32(entry.localOffset + 22, true) !== entry.uncompressedSize)) {
      throw new Error("ZIP file sizes disagree with the directory.");
    }
    const visit = entry.name.endsWith("/") ? undefined : inspect?.(entry.name);
    const actual = entry.method === 0 ? data.byteLength : await countExpanded(data, entry.uncompressedSize, "deflate-raw", invalid, undefined, visit);
    if (actual !== entry.uncompressedSize)
      throw new Error("ZIP file size does not match its directory.");
    if (entry.method === 0)
      visit?.(data);
  }
}
async function readEntry(bytes, view, entry, ceiling, fail2 = invalid) {
  const data = entryData(bytes, view, entry, fail2);
  if (entry.method === 0) {
    if (data.byteLength !== entry.uncompressedSize) {
      fail2(422, "package-entry-size-mismatch", "A package entry does not match its declared size.", {
        action: "repack-package"
      });
    }
    if (data.byteLength > ceiling) {
      fail2(422, "package-entry-too-large", "A package entry exceeds the extraction limit.", {
        action: "repack-package"
      });
    }
    return data;
  }
  if (entry.method !== 8) {
    fail2(422, "package-compression-unsupported", "The package uses an unsupported compression method.", {
      action: "repack-package"
    });
  }
  const entryCeiling = Math.min(ceiling, entry.uncompressedSize);
  const inflated = await inflateBounded(data, entryCeiling, "deflate-raw", fail2);
  if (inflated.byteLength !== entry.uncompressedSize) {
    fail2(422, "package-entry-size-mismatch", "A package entry does not match its declared size.", {
      action: "repack-package"
    });
  }
  return inflated;
}
function validateDirectory(entries, bytes, fail2 = invalid) {
  let totalDeclared = 0;
  const seen = new Set;
  for (const entry of entries) {
    if (!isNormalizedPath(entry.name)) {
      fail2(422, "package-path-invalid", "The package contains a non-normalized path.", {
        action: "repack-package"
      });
    }
    const path = entry.name.replace(/\/$/, "");
    if (seen.has(path)) {
      fail2(422, "package-path-duplicate", "The package contains a duplicate path.", { action: "repack-package" });
    }
    seen.add(path);
    if (entry.name.endsWith("/") && entry.uncompressedSize !== 0) {
      fail2(422, "package-path-invalid", "A package directory entry contains file data.", {
        action: "repack-package"
      });
    }
    totalDeclared += entry.uncompressedSize;
    if (entry.uncompressedSize > UPLOAD_LIMITS.maxExtractedBytes) {
      fail2(422, "package-entry-too-large", "A package entry exceeds the extraction limit.", {
        action: "repack-package"
      });
    }
  }
  if (totalDeclared > UPLOAD_LIMITS.maxExtractedBytes) {
    fail2(422, "package-expansion-limit", "The package expands beyond the allowed size.", {
      action: "repack-package"
    });
  }
  if (bytes.byteLength > 0 && totalDeclared / bytes.byteLength > UPLOAD_LIMITS.maxExpansionRatio) {
    fail2(422, "package-expansion-ratio", "The package expands far more than its compressed size allows.", {
      action: "repack-package"
    });
  }
  return totalDeclared;
}

// shared/validation/source-tar.ts
async function sourceTar(bytes, inspect) {
  const ceiling = Math.min(UPLOAD_LIMITS.sourceBytes, bytes.length * UPLOAD_LIMITS.maxExpansionRatio);
  const tar = await inflateBounded(bytes, ceiling, "gzip");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const paths = new Set;
  const files = [];
  const invalid2 = () => new Error("Cannot safely list this TAR. Repack regular files as a ZIP or USTAR archive.");
  if (tar.length % 512 !== 0)
    throw invalid2();
  let count = 0;
  for (let offset = 0;offset + 512 <= tar.length; ) {
    const block = tar.subarray(offset, offset + 512);
    if (block.every((byte) => !byte)) {
      if (tar.subarray(offset).some(Boolean))
        throw invalid2();
      return files;
    }
    if (++count > UPLOAD_LIMITS.maxExtractedFiles)
      throw invalid2();
    const field = (start2, length) => decoder.decode(block.subarray(start2, start2 + length)).split("\x00")[0] ?? "";
    const size = field(124, 12).trim();
    const sum = block.reduce((total, byte, i) => total + (i >= 148 && i < 156 ? 32 : byte), 0);
    const checksum = field(148, 8).trim();
    if (!/^[0-7]+$/.test(checksum) || parseInt(checksum, 8) !== sum || !/^[0-7]+$/.test(size))
      throw invalid2();
    const uncompressedSize = parseInt(size, 8);
    const type = field(156, 1);
    offset += 512;
    const start = offset;
    offset += Math.ceil(uncompressedSize / 512) * 512;
    if (offset > tar.length)
      throw invalid2();
    if (type === "g" && uncompressedSize < 256 && /^\d+ comment=[0-9a-f]+\n$/.test(decoder.decode(tar.subarray(start, start + uncompressedSize))))
      continue;
    if (!["", "0", "5"].includes(type))
      throw invalid2();
    const prefix = field(345, 155);
    const name = (prefix ? prefix + "/" : "") + field(0, 100);
    if (type === "5" && (name === "./" || name === ".") && !uncompressedSize)
      continue;
    const path = name.replace(/^\.\//, "").replace(/\/$/, "");
    if (!isNormalizedPath(path) || !isReadablePath(path) || paths.has(path))
      throw invalid2();
    paths.add(path);
    if (type === "5") {
      if (uncompressedSize)
        throw invalid2();
    } else {
      if (name.endsWith("/"))
        throw invalid2();
      inspect?.(path)(tar.subarray(start, start + uncompressedSize));
      files.push({ name: path, uncompressedSize });
    }
  }
  throw invalid2();
}

// shared/validation/submission-files.ts
async function digest(bytes) {
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  return "sha256-" + Array.from(new Uint8Array(hash), (byte) => byte.toString(16).padStart(2, "0")).join("");
}
async function inspectArchive(file) {
  if (!file.size || file.size > UPLOAD_LIMITS.packageBytes)
    throw new Error("Choose a nonempty archive up to 32 MiB.");
  const buffer = await file.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const identity = { file, digest: await digest(buffer) };
  const inspect = (name) => {
    const findings = new Set;
    const check = scanFile(name, findings);
    function assertSafe() {
      if (!findings.size)
        return;
      const safeName = /^[a-zA-Z0-9_./ -]{1,160}$/.test(name) && !scanCredentialText(name).length;
      throw new Error(archiveSafetyMessage + (safeName ? " Check " + name + "." : ""));
    }
    assertSafe();
    return (chunk) => {
      check(chunk);
      assertSafe();
    };
  };
  if (bytes[0] === 31 && bytes[1] === 139) {
    const entries2 = await sourceTar(bytes, inspect);
    return { ...identity, format: "tar", entries: entries2, expanded: entries2.reduce((n, entry) => n + entry.uncompressedSize, 0), problems: [] };
  }
  const view = new DataView(buffer);
  const directory = readDirectory(bytes, view);
  const expanded = validateDirectory(directory, bytes);
  await verifyEntrySizes(bytes, view, directory, inspect);
  const entries = directory.filter((entry) => !entry.name.endsWith("/"));
  const problems = [];
  const archive = { ...identity, format: "zip", entries, expanded, problems };
  const descriptor = entries.find((entry) => entry.name === MANIFEST_FILES.manifest);
  if (!descriptor) {
    problems.push("Build the package with or3.manifest.json at its root.");
    return archive;
  }
  try {
    const raw = await readEntry(bytes, view, descriptor, 256 * 1024);
    const result = parseManifestV2(JSON.parse(new TextDecoder().decode(raw)));
    if (!result.ok) {
      problems.push(...result.issues.map((issue2) => issue2.path + ": " + issue2.message));
      return archive;
    }
    archive.manifest = result.value;
    const required = [MANIFEST_FILES.license, MANIFEST_FILES.notices];
    if (!result.value.license)
      problems.push("Declare your SPDX license in the manifest.");
    if (result.value.profile === "or3-portable-client-v1")
      required.push(MANIFEST_FILES.policy, MANIFEST_FILES.setup);
    else if (result.value.profile !== "or3-trusted-host-v2")
      problems.push("Declare a portable or trusted-host profile.");
    for (const path of required) {
      if (!entries.some((entry) => entry.name === path && entry.uncompressedSize))
        problems.push("Include " + path + " in the package.");
    }
  } catch {
    problems.push("Rebuild with a readable or3.manifest.json up to 256 KiB.");
  }
  return archive;
}
var ambiguous = "Cannot distinguish these files. Choose the package and source separately below.";
async function selectFiles(current, files, slot) {
  if (!files.length || files.length > (slot ? 1 : 4))
    throw new Error("Choose one file per type, up to four files.");
  const next = { ...current };
  const assigned = new Set;
  const archives = [];
  function claim(kind) {
    if (slot && kind !== slot)
      throw new Error("Choose a matching file for " + slot + ".");
    if (assigned.has(kind))
      throw new Error("Choose only one " + kind + " file.");
    assigned.add(kind);
  }
  for (const file of files) {
    const prefix = await file.slice(0, 64).text();
    if (!prefix.trimStart().startsWith("{") && !file.name.toLowerCase().endsWith(".json")) {
      if (archives.length === 2)
        throw new Error(ambiguous);
      archives.push(await inspectArchive(file));
      continue;
    }
    if (file.size > CANDIDATE_ATTACH_MAX_BYTES)
      throw new Error("Receipts must fit in 64 KiB.");
    const raw = JSON.parse(await file.text());
    if (raw?.candidateReceiptSha256 !== undefined) {
      claim("verification");
      next.verification = { file, value: parseDeveloperVerificationReceipt(raw) };
    } else {
      claim("receipt");
      const value = parseCandidateReceipt(raw);
      next.receipt = { file, value, digest: await digest(new TextEncoder().encode(canonicalReceiptJson(value)).buffer) };
    }
  }
  const receipt = next.receipt?.value;
  const unresolved = [];
  for (const archive of archives) {
    const name = archive.file.name.toLowerCase();
    let kind;
    if (slot === "package" || slot === "source")
      kind = slot;
    else if (archive.digest === receipt?.archiveSha256)
      kind = "package";
    else if (archive.digest === receipt?.sourceArchiveSha256 || archive.format === "tar")
      kind = "source";
    else if (/\.or3pkg$|^package\.zip$/.test(name))
      kind = "package";
    else if (/(^|[.-])source\.zip$/.test(name) || !archive.entries.some((entry) => entry.name === MANIFEST_FILES.manifest))
      kind = "source";
    if (!kind) {
      unresolved.push(archive);
      continue;
    }
    claim(kind);
    next[kind] = archive;
  }
  if (unresolved.length > 1)
    throw new Error(ambiguous);
  if (unresolved[0]) {
    if (!assigned.has("source") && !assigned.has("package") && current.package)
      throw new Error(ambiguous);
    const kind = assigned.has("package") ? "source" : "package";
    claim(kind);
    next[kind] = unresolved[0];
  }
  return next;
}
function selectionProblems(files) {
  const { package: pkg, source, receipt, verification } = files;
  const problems = [...pkg?.problems ?? []];
  if (pkg?.format === "tar")
    problems.push("Choose a ZIP or .or3pkg for the built package.");
  if (source && !source.entries.length)
    problems.push("The source archive contains no files.");
  if (source && source.expanded > UPLOAD_LIMITS.sourceBytes)
    problems.push("Reduce the expanded source to 32 MiB.");
  if (source && source.digest === pkg?.digest)
    problems.push("Choose separate package and source archives.");
  if (verification && verification.value.candidateReceiptSha256 !== receipt?.digest)
    problems.push("Select the matching candidate receipt for this verification.");
  if (receipt) {
    const combined = JSON.stringify({ receipt: receipt.value, verification: verification?.value ?? null });
    if (new TextEncoder().encode(combined).length > CANDIDATE_ATTACH_MAX_BYTES)
      problems.push("Keep the combined receipt and verification under 64 KiB.");
    if (!receipt.value.sourceArchiveSha256)
      problems.push("Regenerate the candidate with the current SDK to include its source digest.");
    if (source && (source.format !== "zip" || source.digest !== receipt.value.sourceArchiveSha256))
      problems.push("Choose the exact source.zip from this candidate.");
    if (pkg && (pkg.digest !== receipt.value.archiveSha256 || pkg.manifest?.id !== receipt.value.pluginId || pkg.manifest.version !== receipt.value.version))
      problems.push("Choose the exact package from this candidate.");
  }
  return problems;
}
// shared/validation/github-package.ts
var githubMetadataBytes = 128 * 1024;
function safeGitHubPath(path) {
  return path.length <= 512 && isNormalizedPath(path) && !path.endsWith("/") && !/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069:]/.test(path) && !path.split("/").some((part) => /^(?:\.git|git~1)[ .]*$/i.test(part.replace(/[\u200b-\u200f\ufeff]/g, "")));
}
function portableSdk(value, files) {
  if (isSemverVersion(value))
    return value;
  if (typeof value !== "string" || !value.startsWith("file:"))
    return null;
  const path = value.slice(5).replace(/^\.\//, "");
  return safeGitHubPath(path) && /\.(tgz|tar\.gz)$/i.test(path) && files.get(path)?.bytes ? value : null;
}
function checkGitHubPackage(pkg, files) {
  const issues = [];
  const issue2 = (code, message, file = "package.json") => {
    if (!issues.some((item) => item.code === code))
      issues.push({ code, file, message });
  };
  let sdk = null;
  const bytes = files.get("package.json")?.bytes;
  if (!isPlainObject(pkg) || !bytes || bytes > githubMetadataBytes) {
    issue2("github-package-invalid", "Commit a valid package.json up to 128 KiB in the same directory as the manifest.");
  } else {
    if (pkg.workspaces || pkg.overrides || pkg.resolutions || pkg.patchedDependencies) {
      issue2("github-workspace", "Use a standalone package with its own Bun lockfile. Remove workspaces, overrides, resolutions and patchedDependencies or upload from the CLI.");
    }
    const pinSdk = () => issue2("github-sdk-pin", "Pin one SDK version exactly in @or3/plugin-sdk or run or3-plugin vendor-sdk and commit the SDK archive inside the package.");
    for (const section of ["devDependencies", "dependencies", "optionalDependencies", "peerDependencies"]) {
      const dependencies = pkg[section];
      if (!isPlainObject(dependencies))
        continue;
      for (const [name, value] of Object.entries(dependencies)) {
        if (name === "@or3/plugin-sdk" && ["devDependencies", "dependencies"].includes(section)) {
          const pinned = portableSdk(value, files);
          if (!pinned || sdk && sdk !== pinned)
            pinSdk();
          else
            sdk = pinned;
        } else if (typeof value !== "string" || /[:/\\@]|\.\./.test(value)) {
          issue2("github-dependency", "Use a standalone package with registry versions. Replace aliases, workspace links and file or Git URLs, or upload from the CLI.");
        }
      }
    }
    if (!sdk)
      pinSdk();
    const runtime = isPlainObject(pkg.dependencies) ? pkg.dependencies["@or3/plugin-sdk"] : undefined;
    const peer = isPlainObject(pkg.peerDependencies) ? pkg.peerDependencies["@or3/plugin-sdk"] : undefined;
    if (sdk && !isSemverVersion(runtime) && (runtime !== undefined || typeof peer !== "string" || !peer.trim())) {
      issue2("github-sdk-compatibility", "Keep the SDK archive or exact build version in devDependencies and declare a supported @or3/plugin-sdk range in peerDependencies.");
    }
    const scripts = pkg.scripts;
    if (isPlainObject(scripts) && (["preinstall", "install", "postinstall", "prepare", "prebuild", "postbuild"].some((name) => scripts[name]) || scripts.build && scripts.build !== "or3-plugin build .")) {
      issue2("github-build-scripts", "Remove custom install, prepare and build scripts or use the CLI. GitHub uses the standard or3-plugin build . command.");
    }
  }
  if (files.has("bun.lock") && files.has("bun.lockb")) {
    issue2("github-lockfiles", "Keep only one Bun lockfile in this package.", "bun.lock");
  }
  const lockfile = ["bun.lock", "bun.lockb"].find((path) => files.get(path)?.bytes) ?? null;
  if (!lockfile)
    issue2("lockfile-missing", "Run bun install inside this package and commit its Bun lockfile.", "bun.lock");
  return { sdk, lockfile, issues };
}
export {
  selectionProblems,
  selectFiles,
  scanCredentialText,
  safeGitHubPath,
  parseManifestV2,
  parseListingMetadata,
  parseDraftListingMetadata,
  isSemverVersion,
  isPluginId,
  githubMetadataBytes,
  checkGitHubPackage,
  CATALOG_TAGS,
  CATALOG_LIMITS,
  CATALOG_CATEGORIES
};
