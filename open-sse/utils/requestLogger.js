import { THINKING_LIMITS } from "../config/runtimeConfig.js";
import {
  CHAT_SIGNATURE, CLAUDE_SIGNATURE_FIELDS, DETAIL_SIGNATURE_FIELDS, PRIVATE_REASONING_FIELDS,
} from "../translator/schema/index.js";

export function redactReasoning(key, value) {
  if (PRIVATE_REASONING_FIELDS.has(key)) return "[redacted]";
  if (key && (CLAUDE_SIGNATURE_FIELDS.get(this?.type) === key || DETAIL_SIGNATURE_FIELDS.get(this?.type) === key)) return "[redacted]";
  if (typeof value === "string" && (key === "id" || key === "tool_call_id" || key === "call_id") && value.includes(CHAT_SIGNATURE.idDelimiter)) return "[redacted]";
  return value;
}

// Raw network chunks can split even the field name. Only log complete, parseable SSE lines.
function createReasoningLogFilter() {
  const maxLineChars = THINKING_LIMITS.frameChars;
  let pending = "";
  let skipping = false;
  return chunk => {
    const lines = (pending + chunk).split("\n");
    pending = lines.pop();
    let result = "";
    for (const line of lines) {
      if (!skipping && line.length <= maxLineChars) {
        const text = line.trim();
        if (!text || /^event: *[\w.-]+$/.test(text) || text === "data: [DONE]") result += line + "\n";
        else if (text.startsWith("data:")) {
          try {
            result += "data: " + JSON.stringify(JSON.parse(text.slice(5)), redactReasoning) + "\n";
          } catch {
            result += "data: [omitted]\n";
          }
        }
      }
      skipping = false;
    }
    if (pending.length > maxLineChars) skipping = true;
    if (skipping) pending = "";
    return result;
  };
}

// Check if running in Node.js environment (has fs module)
const isNode = typeof process !== "undefined" && process.versions?.node && typeof window === "undefined";

// Check if logging is enabled via environment variable (default: false)
const LOGGING_ENABLED = typeof process !== "undefined" && process.env?.ENABLE_REQUEST_LOGS === 'true';

// ponytail: capped at REQUEST_LOG_MAX_SESSIONS sessions (default 500). Bump when debugging needs deeper history; remove the cap only if logs live on a volume with its own rotation.
const MAX_SESSIONS = Math.max(10, parseInt(process.env?.REQUEST_LOG_MAX_SESSIONS, 10) || 500);

let fs = null;
let path = null;
let LOGS_DIR = null;

// Lazy load Node.js modules (avoid top-level await)
async function ensureNodeModules() {
  if (!isNode || !LOGGING_ENABLED || fs) return;
  try {
    fs = await import("fs");
    path = await import("path");
    LOGS_DIR = path.join(typeof process !== "undefined" && process.cwd ? process.cwd() : ".", "logs");
  } catch {
    // Running in non-Node environment (Worker, Browser, etc.)
  }
}

// Format timestamp for folder name: 20251228_143045_123
function formatTimestamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, "0");
  const y = date.getFullYear();
  const m = pad(date.getMonth() + 1);
  const d = pad(date.getDate());
  const h = pad(date.getHours());
  const min = pad(date.getMinutes());
  const s = pad(date.getSeconds());
  const ms = String(date.getMilliseconds()).padStart(3, "0");
  return `${y}${m}${d}_${h}${min}${s}_${ms}`;
}

// Create log session folder: {sourceFormat}_{targetFormat}_{model}_{timestamp}
async function createLogSession(sourceFormat, targetFormat, model) {
  await ensureNodeModules();
  if (!fs || !LOGS_DIR) return null;
  
  try {
    if (!fs.existsSync(LOGS_DIR)) {
      fs.mkdirSync(LOGS_DIR, { recursive: true });
    }
    
    const timestamp = formatTimestamp();
    const safeModel = (model || "unknown").replace(/[/:]/g, "-");
    const folderName = `${sourceFormat}_${targetFormat}_${safeModel}_${timestamp}`;
    const sessionPath = path.join(LOGS_DIR, folderName);
    
    fs.mkdirSync(sessionPath, { recursive: true });
    pruneOldSessions();
    
    return sessionPath;
  } catch (err) {
    console.log("[LOG] Failed to create log session:", err.message);
    return null;
  }
}

// Write JSON file
function writeJsonFile(sessionPath, filename, data) {
  if (!fs || !sessionPath) return;
  
  try {
    const filePath = path.join(sessionPath, filename);
    fs.writeFileSync(filePath, JSON.stringify(data, redactReasoning, 2));
  } catch (err) {
    console.log(`[LOG] Failed to write ${filename}:`, err.message);
  }
}

// Fail-open rotation: drop oldest session dirs when count exceeds MAX_SESSIONS.
// Any error returns null and leaves the folder untouched — never throws.
function pruneOldSessions() {
  if (!fs || !LOGS_DIR) return;
  try {
    const entries = fs.readdirSync(LOGS_DIR, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => {
        let mtime = 0;
        try { mtime = fs.statSync(path.join(LOGS_DIR, e.name)).mtimeMs; } catch {}
        return { name: e.name, mtime };
      })
      .sort((a, b) => a.mtime - b.mtime);
    const excess = entries.length - MAX_SESSIONS;
    for (let i = 0; i < excess; i++) {
      fs.rmSync(path.join(LOGS_DIR, entries[i].name), { recursive: true, force: true });
    }
  } catch {
    // Rotation is best-effort; never block request logging.
  }
}

// Mask credentials in headers. Request logs are written to disk unredacted
// otherwise, so an enabled ENABLE_REQUEST_LOGS persists provider OAuth tokens
// and client API keys in plaintext for as long as the log folder survives.
function maskSensitiveHeaders(headers) {
  if (!headers) return {};
  const masked = { ...headers };
  const sensitiveKeys = ["authorization", "x-api-key", "api-key", "cookie", "token", "secret"];

  for (const key of Object.keys(masked)) {
    const lowerKey = key.toLowerCase();
    if (!sensitiveKeys.some(sk => lowerKey.includes(sk))) continue;
    const value = masked[key];
    if (typeof value !== "string" || !value) continue;

    // Keep the auth scheme so logs still show which auth path ran, plus the last
    // 4 chars to tell two credentials apart — never the secret itself. Short
    // values are masked too: a 12-char key is no less sensitive than a 40-char one.
    const parts = value.match(/^(\S+)\s+(.*)$/);
    const scheme = parts && /^(bearer|basic|token)$/i.test(parts[1]) ? `${parts[1]} ` : "";
    const secret = scheme ? parts[2] : value;
    masked[key] = `${scheme}***${secret.length > 4 ? secret.slice(-4) : ""}`;
  }

  return masked;
}

// No-op logger when logging is disabled
function createNoOpLogger() {
  return {
    sessionPath: null,
    logClientRawRequest() {},
    logRawRequest() {},
    logOpenAIRequest() {},
    logTargetRequest() {},
    logProviderResponse() {},
    appendProviderChunk() {},
    appendOpenAIChunk() {},
    logConvertedResponse() {},
    appendConvertedChunk() {},
    logError() {}
  };
}

/**
 * Create a new log session and return logger functions
 * @param {string} sourceFormat - Source format from client (claude, openai, etc.)
 * @param {string} targetFormat - Target format to provider (antigravity, gemini-cli, etc.)
 * @param {string} model - Model name
 * @returns {Promise<object>} Promise that resolves to logger object with methods to log each stage
 */
export async function createRequestLogger(sourceFormat, targetFormat, model) {
  // Return no-op logger if logging is disabled
  if (!LOGGING_ENABLED) {
    return createNoOpLogger();
  }
  
  // Wait for session to be created before returning logger
  const sessionPath = await createLogSession(sourceFormat, targetFormat, model);
  const providerFilter = createReasoningLogFilter();
  const clientFilter = createReasoningLogFilter();
  const intermediateFilter = createReasoningLogFilter();
  
  return {
    get sessionPath() { return sessionPath; },
    
    // 1. Log client raw request (before any conversion)
    logClientRawRequest(endpoint, body, headers = {}) {
      writeJsonFile(sessionPath, "1_req_client.json", {
        timestamp: new Date().toISOString(),
        endpoint,
        headers: maskSensitiveHeaders(headers),
        body
      });
    },
    
    // 2. Log raw request from client (after initial conversion like responsesApi)
    logRawRequest(body, headers = {}) {
      writeJsonFile(sessionPath, "2_req_source.json", {
        timestamp: new Date().toISOString(),
        headers: maskSensitiveHeaders(headers),
        body
      });
    },
    
    // 3. Log OpenAI intermediate format (source → openai)
    logOpenAIRequest(body) {
      writeJsonFile(sessionPath, "3_req_openai.json", {
        timestamp: new Date().toISOString(),
        body
      });
    },
    
    // 4. Log target format request (openai → target)
    logTargetRequest(url, headers, body) {
      writeJsonFile(sessionPath, "4_req_target.json", {
        timestamp: new Date().toISOString(),
        url,
        headers: maskSensitiveHeaders(headers),
        body
      });
    },
    
    // 5. Log provider response (for non-streaming or error)
    logProviderResponse(status, statusText, headers, body) {
      const filename = "5_res_provider.json";
      writeJsonFile(sessionPath, filename, {
        timestamp: new Date().toISOString(),
        status,
        statusText,
        headers: maskSensitiveHeaders(headers ? (typeof headers.entries === "function" ? Object.fromEntries(headers.entries()) : headers) : {}),
        body
      });
    },
    
    // 5. Append streaming chunk to provider response
    appendProviderChunk(chunk) {
      if (!fs || !sessionPath) return;
      try {
        const filePath = path.join(sessionPath, "5_res_provider.txt");
        const safeChunk = providerFilter(chunk);
        if (safeChunk) fs.appendFileSync(filePath, safeChunk);
      } catch (err) {
        // Ignore append errors
      }
    },
    
    // 6. Append OpenAI intermediate chunks (target → openai)
    appendOpenAIChunk(chunk) {
      if (!fs || !sessionPath) return;
      try {
        const filePath = path.join(sessionPath, "6_res_openai.txt");
        const safeChunk = intermediateFilter(chunk);
        if (safeChunk) fs.appendFileSync(filePath, safeChunk);
      } catch (err) {
        // Ignore append errors
      }
    },
    
    // 7. Log converted response to client (for non-streaming)
    logConvertedResponse(body) {
      writeJsonFile(sessionPath, "7_res_client.json", {
        timestamp: new Date().toISOString(),
        body
      });
    },
    
    // 7. Append streaming chunk to converted response
    appendConvertedChunk(chunk) {
      if (!fs || !sessionPath) return;
      try {
        const filePath = path.join(sessionPath, "7_res_client.txt");
        const safeChunk = clientFilter(chunk);
        if (safeChunk) fs.appendFileSync(filePath, safeChunk);
      } catch (err) {
        // Ignore append errors
      }
    },
    
    // 6. Log error
    logError(error, requestBody = null) {
      writeJsonFile(sessionPath, "6_error.json", {
        timestamp: new Date().toISOString(),
        error: error?.message || String(error),
        stack: error?.stack,
        requestBody
      });
    }
  };
}

// Legacy functions for backward compatibility
export function logRequest() {}
export function logResponse() {}
export function logError(provider, { error, url, model, requestBody }) {
  if (!fs || !LOGS_DIR) return;
  
  try {
    if (!fs.existsSync(LOGS_DIR)) {
      fs.mkdirSync(LOGS_DIR, { recursive: true });
    }
    
    const date = new Date().toISOString().split("T")[0];
    const logPath = path.join(LOGS_DIR, `${provider}-${date}.log`);
    
    const logEntry = {
      timestamp: new Date().toISOString(),
      type: "error",
      provider,
      model,
      url,
      error: error?.message || String(error),
      stack: error?.stack,
      requestBody
    };
    
    fs.appendFileSync(logPath, JSON.stringify(logEntry, redactReasoning) + "\n");
  } catch (err) {
    console.log("[LOG] Failed to write error log:", err.message);
  }
}
