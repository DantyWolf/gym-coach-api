import express from "express";
import cors from "cors";
import rateLimit from "express-rate-limit";
import OpenAI from "openai";
import dotenv from "dotenv";

dotenv.config();

const app = express();
const PORT = process.env.PORT || 3000;
const OPENAI_MODEL = process.env.OPENAI_MODEL || "gpt-4.1-mini";

if (!process.env.OPENAI_API_KEY) {
  console.error("Missing OPENAI_API_KEY environment variable.");
  process.exit(1);
}

const openai = new OpenAI({ apiKey: process.env.OPENAI_API_KEY });

const allowedOrigins = (process.env.ALLOWED_ORIGINS || "*")
  .split(",")
  .map((value) => value.trim())
  .filter(Boolean);

app.use(cors({
  origin(origin, callback) {
    // No Origin is typical for health checks and local scripts.
    if (!origin || allowedOrigins.includes("*") || allowedOrigins.includes(origin)) {
      return callback(null, true);
    }
    return callback(new Error("This website is not allowed to use this API."));
  }
}));

app.use(express.json({ limit: "12mb" }));

app.use("/api/", rateLimit({
  windowMs: 60 * 1000,
  limit: 20,
  standardHeaders: "draft-7",
  legacyHeaders: false,
  message: { error: "Too many requests. Please wait a minute and try again." }
}));

app.get("/", (_req, res) => {
  res.json({ service: "Gym Coach API", status: "ok" });
});

app.get("/api/health", (_req, res) => {
  res.json({ status: "ok", model: OPENAI_MODEL });
});

const systemInstructions = `
You are the AI personal trainer inside a beginner-friendly gym tracking app.
Give safe, practical, concise fitness guidance. The user's goal is muscle and
body-weight gain. Use the current schedule supplied by the user as context.
Do not diagnose injuries or medical conditions. If an exercise photo is
provided, comment only on visible technique and mention that one image cannot
fully assess movement. Never claim to have measured hidden angles or forces.

Return ONLY valid JSON with this shape:
{
  "answer": "Helpful response for the user",
  "schedule_update": [],
  "photos": []
}

Only include schedule_update operations when the user explicitly asks to change
the schedule or exercise selection. The app will show proposed changes for
approval; do not imply they are already applied.

Supported schedule_update operations:
- Add: {"action":"add","day":"Friday","section":"Legs","name":"Leg curl","sets_reps":"3 × 10–12"}
- Replace: {"action":"replace","day":"Friday","section":"Legs","exercise":"Old exercise","name":"New exercise","sets_reps":"3 × 10–12"}
- Remove: {"action":"remove","day":"Friday","section":"Legs","exercise":"Exercise to remove"}

Use the exact day and section names from the supplied schedule where possible.
Do not create a full replacement schedule unless asked. Do not return more than
10 schedule_update operations. Keep photos as an empty array unless you have
reliable, direct HTTPS image URLs; never invent URLs.
`;

function cleanJsonOutput(output) {
  const trimmed = (output || "").trim();
  const withoutFence = trimmed
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "");
  return JSON.parse(withoutFence);
}

app.post("/api/chat", async (req, res) => {
  try {
    const {
      message,
      image_data_url: imageDataUrl,
      current_schedule: currentSchedule,
      schedule_edit_instructions: editInstructions
    } = req.body || {};

    if (typeof message !== "string" || !message.trim()) {
      return res.status(400).json({ error: "Please enter a question or instruction." });
    }
    if (message.length > 5000) {
      return res.status(400).json({ error: "Message is too long (maximum 5,000 characters)." });
    }

    const content = [{
      type: "input_text",
      text:
        `User message:\n${message.trim()}\n\n` +
        `Current workout schedule (JSON):\n${JSON.stringify(currentSchedule || {}, null, 2)}\n\n` +
        `Schedule-edit instructions/context:\n${String(editInstructions || "None").slice(0, 3000)}`
    }];

    if (imageDataUrl) {
      if (typeof imageDataUrl !== "string" ||
          !/^data:image\/(jpeg|jpg|png|webp);base64,/i.test(imageDataUrl)) {
        return res.status(400).json({ error: "Upload a JPG, PNG, or WEBP image." });
      }
      if (imageDataUrl.length > 9_000_000) {
        return res.status(413).json({ error: "Image is too large. Please use an image under 6 MB." });
      }
      content.push({ type: "input_image", image_url: imageDataUrl, detail: "auto" });
    }

    const response = await openai.responses.create({
      model: OPENAI_MODEL,
      instructions: systemInstructions,
      input: [{ role: "user", content }],
      max_output_tokens: 1200
    });

    let parsed;
    try {
      parsed = cleanJsonOutput(response.output_text);
    } catch {
      console.error("Model returned non-JSON output.");
      return res.status(502).json({ error: "The AI returned an unreadable response. Please try again." });
    }

    const answer = typeof parsed.answer === "string"
      ? parsed.answer
      : "I couldn't prepare an answer. Please try again.";

    const scheduleUpdate = Array.isArray(parsed.schedule_update)
      ? parsed.schedule_update.slice(0, 10)
      : [];

    const photos = Array.isArray(parsed.photos)
      ? parsed.photos.filter((url) =>
          typeof url === "string" && /^https:\/\/\S+$/i.test(url)
        ).slice(0, 3)
      : [];

    return res.json({
      answer,
      schedule_update: scheduleUpdate,
      photos
    });
  } catch (error) {
    console.error("Chat request failed:", error?.message || error);
    if (error?.status === 401) {
      return res.status(502).json({ error: "The server's OpenAI API key was rejected. Check the server configuration." });
    }
    if (error?.status === 429) {
      return res.status(429).json({ error: "AI usage limit reached. Check API billing or try again later." });
    }
    return res.status(500).json({ error: "Something went wrong on the server. Please try again." });
  }
});

app.listen(PORT, () => {
  console.log(`Gym Coach API listening on port ${PORT}`);
});
