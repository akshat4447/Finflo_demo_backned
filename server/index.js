import "dotenv/config";
import express from "express";
import Anthropic from "@anthropic-ai/sdk";
import { registerF2fRoutes } from "./f2f.js";

const PORT = process.env.PORT || 8787;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const MODEL = "claude-sonnet-5";

// File type from the first bytes of the base64 data; null if Claude can't read it.
function sniffType(base64) {
  const b = Buffer.from(base64.slice(0, 24), "base64");
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return "image/jpeg";
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return "image/png";
  if (b.toString("ascii", 0, 3) === "GIF") return "image/gif";
  if (b.toString("ascii", 0, 4) === "RIFF" && b.toString("ascii", 8, 12) === "WEBP") return "image/webp";
  if (b.toString("ascii", 0, 4) === "%PDF") return "application/pdf";
  return null;
}

// One SDK client: retries rate-limit/overload errors twice, gives up after 3 minutes.
let client = null;
function getClient() {
  if (!client) client = new Anthropic({ apiKey: ANTHROPIC_API_KEY, timeout: 180_000, maxRetries: 2 });
  return client;
}

const DOC_TYPES = ["pan", "aadhaar", "bank_statement", "salary", "itr", "sale_agreement", "sale_deed", "property_tax_receipt", "property_other", "address_proof", "photo", "other"];

const EXTRACT_TOOL = {
  name: "extract_documents",
  description: "Classify each uploaded document and report the merged set of fields that could be read from them, for a Loan Against Property (LAP) application.",
  input_schema: {
    type: "object",
    properties: {
      documents: {
        type: "array",
        description: "One entry per uploaded document, in the order given.",
        items: {
          type: "object",
          properties: {
            name: { type: "string" },
            docType: { type: "string", enum: DOC_TYPES },
            holderName: { type: "string", description: "The person's full name as printed on THIS specific document — account holder, PAN/Aadhaar name, ITR assessee, or (for property_tax_receipt / property_other) whoever the document is issued to or lists as owner. Only if legible. Not used for sale_agreement/sale_deed — use buyerName/sellerName instead, since those documents name two different parties." },
            panOnDocument: { type: "string", description: "salary/itr only: the PAN number printed on THIS specific document, if legible (e.g. on a Form 16 or salary slip header). This is a stronger identity signal than the name, so report it whenever visible." },
            buyerName: { type: "string", description: "sale_agreement/sale_deed only: the buyer's/purchaser's full name as printed on the document." },
            sellerName: { type: "string", description: "sale_agreement/sale_deed only: the seller's/vendor's (current owner's) full name as printed on the document." },
            statementRecent: { type: "boolean", description: "Bank statements only: true if the statement's date range ends within roughly the last 6 months of today, false if it's older. Omit for non-bank-statement documents." },
          },
          required: ["name", "docType"],
        },
      },
      extracted: {
        type: "object",
        description: "Only include a field if it was actually legible in one of the documents. Never guess or fabricate a value.",
        properties: {
          identity: {
            type: "object",
            properties: {
              firstName: { type: "string" },
              middleName: { type: "string" },
              lastName: { type: "string" },
              fatherName: { type: "string" },
              gender: { type: "string" },
              dob: { type: "string", description: "DD/MM/YYYY" },
              panNumber: { type: "string" },
            },
          },
          banking: {
            type: "object",
            properties: {
              bankName: { type: "string" },
              accountNumber: { type: "string" },
              ifsc: { type: "string" },
              accountType: { type: "string" },
              availableBalance: { type: "string" },
              avgMonthlyBalance: { type: "string" },
              statementPeriod: { type: "string" },
            },
          },
          kyc: {
            type: "object",
            properties: {
              aadhaar: { type: "string" },
              addressLine1: { type: "string" },
              addressLine2: { type: "string" },
              pincode: { type: "string" },
              city: { type: "string" },
              state: { type: "string" },
            },
          },
          property: {
            type: "object",
            properties: {
              propertyType: { type: "string", description: "e.g. Apartment, Independent House, Plot, Commercial" },
              addressLine1: { type: "string" },
              addressLine2: { type: "string" },
              pincode: { type: "string" },
              city: { type: "string" },
              state: { type: "string" },
            },
          },
        },
      },
    },
    required: ["documents", "extracted"],
  },
};

function buildSystemPrompt() {
  const today = new Date().toISOString().slice(0, 10);
  return `You are a document-OCR assistant for a Loan Against Property (LAP) onboarding app used by a bank's loan officer. Today's date is ${today}. You will be shown one or more scanned documents: PAN card, Aadhaar card, bank statement, salary slip, Form16/ITR, sale_agreement, sale_deed, property_tax_receipt, property_other (e.g. an older title deed), an address proof like a utility bill, or a plain photo.

For each document, classify its docType, then read off whichever identity fields are legible on THAT specific document:
- pan / aadhaar / bank_statement / salary / itr / property_tax_receipt / property_other: read the name the document belongs to into "holderName".
- salary / itr: also read the PAN number printed on the document (if any) into "panOnDocument" — this is a stronger identity signal than the name, so report it whenever visible, even if you also report holderName.
- sale_agreement / sale_deed: these name TWO different parties — read the buyer's/purchaser's name into "buyerName" and the seller's/vendor's (current owner's) name into "sellerName". Do not use "holderName" for these two document types.
- bank_statement: also set "statementRecent" to true if the statement's date range ends within roughly the last 6 months of today (${today}), or false if it's older — judge by the actual printed dates, not assumptions.

Then extract whatever identity, banking, KYC/address, and property fields are actually legible across all the documents combined into "extracted". Only report a field if you can actually read it — leave it out rather than guessing. Always respond by calling the extract_documents tool.`;
}

// ALLOWED_ORIGIN: "*" (default) or a comma-separated list of frontend origins.
// Browsers send the origin without a trailing slash and compare it exactly, so
// entries are normalised — "https://app.vercel.app/" and "HTTPS://App.vercel.app"
// both match "https://app.vercel.app" instead of silently blocking every request.
const normaliseOrigin = o => String(o || "").trim().replace(/\/+$/, "").toLowerCase();
const ALLOWED_ORIGINS = (process.env.ALLOWED_ORIGIN || "*").split(",").map(normaliseOrigin).filter(Boolean);
const ALLOW_ANY = ALLOWED_ORIGINS.length === 0 || ALLOWED_ORIGINS.includes("*");
const warnedOrigins = new Set();

const app = express();
// Render (and most hosts) sit behind one proxy: trust it so req.ip is the caller's IP.
app.set("trust proxy", 1);
// CORS headers go on before body parsing, so even a rejected upload (too large,
// malformed JSON) reaches the browser as a readable error, not "Failed to fetch".
app.use((req, res, next) => {
  const origin = req.headers.origin;
  if (ALLOW_ANY) {
    res.header("Access-Control-Allow-Origin", "*");
  } else if (origin && ALLOWED_ORIGINS.includes(normaliseOrigin(origin))) {
    res.header("Access-Control-Allow-Origin", origin);
    res.header("Vary", "Origin");
  } else if (origin && !warnedOrigins.has(origin)) {
    warnedOrigins.add(origin);
    console.warn(`CORS: blocked request from ${origin}. Allowed: ${ALLOWED_ORIGINS.join(", ")} (set ALLOWED_ORIGIN to include it).`);
  }
  res.header("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.header("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
});
// Basic abuse guard: each /api call spends Claude credits on this server's key.
// Per-IP, in memory (resets on restart). Tune with RATE_LIMIT_PER_10MIN.
const RATE_LIMIT = Math.max(1, Number(process.env.RATE_LIMIT_PER_10MIN) || 60);
const RATE_WINDOW_MS = 10 * 60 * 1000;
const hits = new Map();
setInterval(() => { const now = Date.now(); for (const [ip, h] of hits) if (now - h.start > RATE_WINDOW_MS) hits.delete(ip); }, RATE_WINDOW_MS).unref();
app.use("/api", (req, res, next) => {
  const now = Date.now();
  const h = hits.get(req.ip);
  if (!h || now - h.start > RATE_WINDOW_MS) { hits.set(req.ip, { start: now, count: 1 }); next(); return; }
  if (++h.count > RATE_LIMIT) {
    res.status(429).json({ error: "Too many requests from this device. Wait a few minutes and try again." });
    return;
  }
  next();
});

// The Claude API accepts requests up to 32 MB; the uploads are already base64,
// so cap the body just below that and say so clearly instead of a vague API error.
app.use(express.json({ limit: "30mb" }));
app.use((err, req, res, next) => {
  if (err?.type === "entity.too.large") {
    res.status(413).json({ error: "Upload too large (max 30 MB per request). Upload fewer or smaller files at a time." });
    return;
  }
  if (err?.type === "entity.parse.failed") {
    res.status(400).json({ error: "Malformed request body." });
    return;
  }
  next(err);
});

app.get("/", (req, res) => {
  res.json({ status: "ok", service: "finflo-ocr-backend" });
});

app.post("/api/ocr", async (req, res) => {
  if (!ANTHROPIC_API_KEY) {
    res.status(500).json({ error: "ANTHROPIC_API_KEY is not set. Add it to .env (locally) or the Render environment, then restart." });
    return;
  }
  const documents = Array.isArray(req.body?.documents) ? req.body.documents : [];
  if (documents.length === 0) {
    res.status(400).json({ error: "No documents provided." });
    return;
  }

  // Trust the file's bytes, not its declared type: phones send empty or wrong
  // types, and one unreadable file (HEIC, Word…) would fail the whole batch.
  const readable = [];
  const skipped = [];
  for (const doc of documents) {
    const kind = typeof doc?.base64 === "string" && doc.base64.length > 0 ? sniffType(doc.base64) : null;
    if (kind) readable.push({ ...doc, kind });
    else skipped.push({ name: String(doc?.name || "file"), docType: "other", unreadable: true });
  }
  if (readable.length === 0) {
    res.status(415).json({ error: "These files can't be read. Upload a JPG, PNG or PDF." });
    return;
  }

  const content = readable.flatMap((doc) => [
    { type: "text", text: `Document: ${doc.name}` },
    doc.kind === "application/pdf"
      ? { type: "document", source: { type: "base64", media_type: "application/pdf", data: doc.base64 } }
      : { type: "image", source: { type: "base64", media_type: doc.kind, data: doc.base64 } },
  ]);

  try {
    const response = await getClient().messages.create({
      model: MODEL,
      // Room for many documents' worth of fields; a cut-off tool call would lose them all.
      max_tokens: 8192,
      system: buildSystemPrompt(),
      messages: [{ role: "user", content }],
      tools: [EXTRACT_TOOL],
      tool_choice: { type: "tool", name: "extract_documents" },
    });

    if (response.stop_reason === "refusal") {
      res.status(422).json({ error: "The model declined to read these documents." });
      return;
    }
    if (response.stop_reason === "max_tokens") {
      res.status(502).json({ error: "Too many documents to read at once. Upload fewer files at a time." });
      return;
    }
    const toolUse = response.content.find((block) => block.type === "tool_use");
    if (!toolUse) {
      res.status(502).json({ error: "Claude did not return structured extraction output." });
      return;
    }
    const result = toolUse.input || {};
    if (skipped.length) result.documents = [...(Array.isArray(result.documents) ? result.documents : []), ...skipped];
    res.json(result);
  } catch (err) {
    if (err instanceof Anthropic.RateLimitError) {
      res.status(429).json({ error: "Rate limited by Claude API — retry shortly." });
    } else if (err instanceof Anthropic.APIConnectionError) {
      res.status(504).json({ error: "Couldn't reach the Claude API. Try again." });
    } else if (err instanceof Anthropic.APIError) {
      res.status(err.status || 502).json({ error: err.error?.error?.message || err.message || "Claude API error." });
    } else {
      res.status(500).json({ error: err?.message || "OCR request failed." });
    }
  }
});

registerF2fRoutes(app, { apiKey: ANTHROPIC_API_KEY });

app.use((req, res) => res.status(404).json({ error: "Not found." }));
// Last-resort handler: always answer with JSON (and the CORS headers set above).
app.use((err, req, res, next) => {
  console.error(err);
  if (res.headersSent) { next(err); return; }
  res.status(500).json({ error: "Server error." });
});

// Locally, bind to loopback only — keeps the key-holding endpoint unreachable
// from other devices on the same network (e.g. shared Wi-Fi). On Render (and
// most other hosts), the service must accept traffic from outside the
// container, so bind to all interfaces there instead.
const HOST = process.env.HOST || (process.env.RENDER ? "0.0.0.0" : "127.0.0.1");
app.listen(PORT, HOST, () => {
  console.log(`FinFlo OCR server listening on http://${HOST}:${PORT}`);
  if (!ANTHROPIC_API_KEY) console.warn("Warning: ANTHROPIC_API_KEY not set — /api/ocr will return an error until it is.");
});
