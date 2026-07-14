const JSON_HEADERS = {
  "Content-Type": "application/json; charset=utf-8",
  "Cache-Control": "no-store",
  "X-Content-Type-Options": "nosniff",
};

const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const DEFAULT_MODEL = "gemini-3.5-flash";

// Illustrative avoided-emissions factors, not a carbon-credit methodology.
// Production use should replace these with region- and facility-specific LCA data.
const CARBON_FACTORS = {
  aluminum: 9.0,
  steel: 1.5,
  plastic_pet: 1.5,
  plastic_hdpe: 1.0,
  mixed_plastic: 0.7,
  glass: 0.3,
  paper: 0.9,
  cardboard: 0.7,
  electronics: 2.0,
  organic: 0.15,
  other: 0,
};

const RESPONSE_SCHEMA = {
  type: "OBJECT",
  properties: {
    item: { type: "STRING" },
    material: { type: "STRING" },
    subMaterial: { type: "STRING" },
    materialCategory: {
      type: "STRING",
      enum: Object.keys(CARBON_FACTORS),
    },
    estimatedWeightGrams: { type: "NUMBER" },
    weightConfidence: {
      type: "STRING",
      enum: ["low", "medium", "high"],
    },
    analysisConfidence: {
      type: "STRING",
      enum: ["low", "medium", "high"],
    },
    recyclable: {
      type: "STRING",
      enum: ["Yes", "No", "Partially", "Unknown"],
    },
    binLabel: { type: "STRING" },
    binInstruction: { type: "STRING" },
    preparation: { type: "ARRAY", items: { type: "STRING" } },
    localTip: { type: "STRING" },
    alternativeProgram: { type: "STRING" },
    planetImpact: { type: "STRING" },
    reward: { type: "STRING" },
    caveats: { type: "ARRAY", items: { type: "STRING" } },
  },
  required: [
    "item",
    "material",
    "subMaterial",
    "materialCategory",
    "estimatedWeightGrams",
    "weightConfidence",
    "analysisConfidence",
    "recyclable",
    "binLabel",
    "binInstruction",
    "preparation",
    "localTip",
    "alternativeProgram",
    "planetImpact",
    "reward",
    "caveats",
  ],
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: JSON_HEADERS });
}

function cleanText(value, maxLength = 500) {
  return typeof value === "string" ? value.trim().slice(0, maxLength) : "";
}

function cleanList(value, maxItems = 5) {
  if (!Array.isArray(value)) return [];
  return value.slice(0, maxItems).map((item) => cleanText(item, 240)).filter(Boolean);
}

function parseImage(dataUrl) {
  if (typeof dataUrl !== "string") return null;
  const match = dataUrl.match(/^data:(image\/(?:jpeg|png|webp));base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) return null;

  const base64 = match[2].replace(/\s/g, "");
  const padding = base64.endsWith("==") ? 2 : base64.endsWith("=") ? 1 : 0;
  const byteLength = Math.floor((base64.length * 3) / 4) - padding;
  if (byteLength <= 0 || byteLength > MAX_IMAGE_BYTES) return null;

  return { mimeType: match[1], base64, byteLength };
}

function buildPrompt(location) {
  const place = [cleanText(location?.city, 80), cleanText(location?.country, 80)]
    .filter(Boolean)
    .join(", ");

  return `Analyze the main waste or recyclable object visible in this image.
Return only the requested structured JSON. Be conservative: if the object, resin code, coating, contamination, or local acceptance is unclear, say so in caveats and lower the confidence. Estimate the object's total mass in grams from its apparent type and size; do not estimate carbon emissions yourself.

Recycling guidance rules:
- Distinguish technical recyclability from acceptance in a curbside program.
- Never invent a local facility, URL, law, deposit value, or collection program.
- Keep preparation steps short and practical.
- If location is missing, make localTip say that rules vary and the user must check their local authority.
- If location is provided, still qualify local advice because an image alone cannot verify municipal rules.
- Use materialCategory only from the schema enum.

User location (may be blank or imprecise): ${place || "not provided"}.`;
}

function sanitizeAnalysis(raw) {
  const allowedCategories = new Set(Object.keys(CARBON_FACTORS));
  const allowedConfidence = new Set(["low", "medium", "high"]);
  const allowedRecyclable = new Set(["Yes", "No", "Partially", "Unknown"]);

  const materialCategory = allowedCategories.has(raw?.materialCategory)
    ? raw.materialCategory
    : "other";
  const estimatedWeightGrams = Math.min(
    100000,
    Math.max(1, Number(raw?.estimatedWeightGrams) || 1),
  );
  const weightConfidence = allowedConfidence.has(raw?.weightConfidence)
    ? raw.weightConfidence
    : "low";
  const analysisConfidence = allowedConfidence.has(raw?.analysisConfidence)
    ? raw.analysisConfidence
    : "low";
  const recyclable = allowedRecyclable.has(raw?.recyclable)
    ? raw.recyclable
    : "Unknown";

  return {
    item: cleanText(raw?.item, 120) || "Unknown item",
    material: cleanText(raw?.material, 120) || "Unknown material",
    subMaterial: cleanText(raw?.subMaterial, 120),
    materialCategory,
    estimatedWeightGrams,
    weightConfidence,
    analysisConfidence,
    recyclable,
    binLabel: cleanText(raw?.binLabel, 80) || "Check locally",
    binInstruction: cleanText(raw?.binInstruction, 400),
    preparation: cleanList(raw?.preparation),
    localTip: cleanText(raw?.localTip, 500),
    alternativeProgram: cleanText(raw?.alternativeProgram, 400),
    planetImpact: cleanText(raw?.planetImpact, 400),
    reward: cleanText(raw?.reward, 240),
    caveats: cleanList(raw?.caveats),
  };
}

function addCarbonEstimate(analysis) {
  const factor = CARBON_FACTORS[analysis.materialCategory] || 0;
  const acceptanceMultiplier =
    analysis.recyclable === "Yes" ? 1 : analysis.recyclable === "Partially" ? 0.5 : 0;
  const saved = (analysis.estimatedWeightGrams / 1000) * factor * acceptanceMultiplier;
  const uncertainty =
    analysis.weightConfidence === "high" ? 0.2 : analysis.weightConfidence === "medium" ? 0.35 : 0.5;
  const low = Math.max(0, saved * (1 - uncertainty));
  const high = saved * (1 + uncertainty);
  const roundedWeight = Math.round(analysis.estimatedWeightGrams);

  return {
    ...analysis,
    carbonFootprintItem: `${roundedWeight} g estimated mass`,
    carbonSavedRecycling: Number(saved.toFixed(3)),
    carbonEstimateLow: Number(low.toFixed(3)),
    carbonEstimateHigh: Number(high.toFixed(3)),
    carbonUnit: "kg CO₂e",
    carbonFactor: factor,
    carbonContext: factor > 0
      ? `Illustrative avoided-emissions estimate: ${roundedWeight} g × ${factor} kg CO₂e/kg, adjusted for recyclability. Range ${low.toFixed(3)}–${high.toFixed(3)} kg CO₂e. This is not a verified carbon credit.`
      : "No avoided-emissions factor was applied. This is not a verified carbon credit.",
    creditEligible: false,
    methodology: "Illustrative material-and-weight estimate; not certified MRV",
  };
}

export async function onRequestPost({ request, env }) {
  if (!env.GEMINI_API_KEY) {
    return json({ error: "Image analysis is not configured." }, 503);
  }

  const contentLength = Number(request.headers.get("content-length")) || 0;
  if (contentLength > MAX_IMAGE_BYTES * 1.5) {
    return json({ error: "Image is too large. Use an image under 4 MB." }, 413);
  }

  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "Request body must be valid JSON." }, 400);
  }

  const image = parseImage(body?.image);
  if (!image) {
    return json({ error: "Provide a JPEG, PNG, or WebP image under 4 MB." }, 400);
  }

  const model = cleanText(env.GEMINI_MODEL, 80) || DEFAULT_MODEL;
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  let geminiResponse;
  try {
    geminiResponse = await fetch(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": env.GEMINI_API_KEY,
      },
      body: JSON.stringify({
        contents: [{
          parts: [
            { text: buildPrompt(body?.location) },
            { inline_data: { mime_type: image.mimeType, data: image.base64 } },
          ],
        }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: "application/json",
          responseSchema: RESPONSE_SCHEMA,
        },
      }),
    });
  } catch (error) {
    console.error("Gemini request failed", error);
    return json({ error: "The image-analysis service is temporarily unavailable." }, 502);
  }

  const payload = await geminiResponse.json().catch(() => null);
  if (!geminiResponse.ok) {
    console.error("Gemini API error", geminiResponse.status, payload?.error?.message || payload);
    const status = geminiResponse.status === 429 ? 429 : 502;
    const message = status === 429
      ? "The image-analysis quota is temporarily exhausted. Please try again later."
      : "Gemini could not analyze this image.";
    return json({ error: message }, status);
  }

  const text = payload?.candidates?.[0]?.content?.parts?.map((part) => part.text || "").join("").trim();
  if (!text) {
    return json({ error: "Gemini returned no usable analysis." }, 502);
  }

  try {
    const raw = JSON.parse(text.replace(/^```json\s*|\s*```$/g, ""));
    return json(addCarbonEstimate(sanitizeAnalysis(raw)));
  } catch (error) {
    console.error("Invalid Gemini JSON", error, text.slice(0, 500));
    return json({ error: "Gemini returned an invalid analysis." }, 502);
  }
}

export function onRequestOptions() {
  return new Response(null, {
    status: 204,
    headers: {
      "Allow": "POST, OPTIONS",
      "Cache-Control": "no-store",
    },
  });
}
