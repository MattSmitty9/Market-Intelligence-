// api/market-intel.js
// Vercel serverless function for the Helios Outreach "Market Intel" module.
// Runs the search-backed briefing pull SERVER-SIDE so the API key never
// touches the browser. Vite-on-Vercel auto-detects files under /api.
//
// Setup:
//   1. Drop this file at  api/market-intel.js  in the repo root.
//   2. Vercel dashboard → Project → Settings → Environment Variables:
//        ANTHROPIC_API_KEY = sk-ant-...      (do NOT commit this)
//        MODEL             = claude-sonnet-5 (optional; set to a model your key supports)
//   3. In HeliosMarketIntel.jsx set:  const ENDPOINT = "/api/market-intel";
//
// Node 18+ on Vercel has a global fetch, so there are no dependencies to install.

const SECTOR_DEFAULT = "all nonresidential sectors";

// Recover usable JSON from a token-truncated model response.
function salvageJson(text) {
  const start = text.indexOf("{");
  if (start < 0) return null;
  let inStr = false, esc = false;
  const stack = [];
  let out = "";
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    out += ch;
    if (inStr) { if (esc) esc = false; else if (ch === "\\") esc = true; else if (ch === '"') inStr = false; continue; }
    if (ch === '"') inStr = true;
    else if (ch === "{") stack.push("}");
    else if (ch === "[") stack.push("]");
    else if (ch === "}" || ch === "]") { stack.pop(); if (stack.length === 0) { try { return JSON.parse(out); } catch {} } }
  }
  let repaired = out;
  if (inStr) repaired += '"';
  repaired = repaired.replace(/[,\s]+$/, "");
  if (/:\s*$/.test(repaired)) repaired += "null";
  while (stack.length) repaired += stack.pop();
  try { return JSON.parse(repaired); } catch { return null; }
}

// Prompt is built server-side from validated inputs — the client cannot inject
// arbitrary instructions into the model call.
function buildPrompt(region, sectors) {
  const sectorList = Array.isArray(sectors) && sectors.length ? sectors.join(", ") : SECTOR_DEFAULT;
  const today = new Date().toISOString().slice(0, 10);
  return `You are a market intelligence analyst for an MEP design consulting firm. Produce a COORDINATED design-build market briefing for the AEC / design-build industry.

Focus region: ${region}
Sectors of interest: ${sectorList}
Today's date: ${today}

Search the web for the most recent (last ~60 days) signals: the latest AIA/Deltek Architecture Billings Index reading and commentary; notable design-build project awards / RFPs / groundbreakings; sector demand shifts; firm-level moves; and current financing/funding/loan conditions affecting construction (project financing, municipal bonds, SBA/commercial lending, interest-rate & credit conditions). Prioritize named projects, dollar figures, and dates. Cite real outlets.

Respond with ONLY valid JSON — no markdown, no code fences, no preamble. Use this exact schema:
{
  "asOf": "Month YYYY",
  "temperature": { "read": "Warming" | "Flat" | "Cooling", "abiSignal": "one short line on the latest ABI reading + trend", "summary": "1-2 sentence overall read of the market for this region" },
  "hotSectors": [ { "sector": "", "note": "why it's hot / cooling", "source": "outlet name" } ],
  "hotGeographies": [ { "area": "metro or region", "note": "what's driving activity", "source": "outlet name" } ],
  "notableMoves": [ { "headline": "", "detail": "project / firm move, with $ and date if known", "source": "outlet name" } ],
  "capitalFunding": [ { "headline": "", "detail": "financing / funding / loan / rate signal, with $ and date if known", "source": "outlet name" } ],
  "heliosActions": [ "specific BD action tied to the above", "another action" ]
}
Aim for 3 items in hotSectors, 2-3 in hotGeographies, 3-5 in notableMoves, 2-3 in capitalFunding, 2-3 heliosActions.`;
}

export default async function handler(req, res) {
  if (req.method !== "POST") {
    res.status(405).json({ error: "Method not allowed" });
    return;
  }

  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) {
    res.status(500).json({ error: "ANTHROPIC_API_KEY is not set on the server." });
    return;
  }

  const parsedBody = typeof req.body === "string" ? (() => { try { return JSON.parse(req.body); } catch { return {}; } })() : (req.body || {});
  const { region = "California", sectors = [] } = parsedBody;

  try {
    const apiRes = await fetch("https://api.anthropic.com/v1/messages", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-api-key": key,
        "anthropic-version": "2023-06-01",
      },
      body: JSON.stringify({
        model: process.env.MODEL || "claude-sonnet-5",
        max_tokens: 3000,
        messages: [{ role: "user", content: buildPrompt(region, sectors) }],
        // Verify the current web_search tool version in the docs if this errors:
        // https://docs.claude.com/en/docs/agents-and-tools/tool-use/web-search-tool
        tools: [{ type: "web_search_20250305", name: "web_search", max_uses: 6 }],
      }),
    });

    const raw = await apiRes.text();
    if (!apiRes.ok) {
      res.status(apiRes.status).json({ error: `Anthropic API ${apiRes.status}`, detail: raw.slice(0, 500) });
      return;
    }

    const data = JSON.parse(raw);
    const text = (data.content || [])
      .map((b) => (b.type === "text" ? b.text : ""))
      .filter(Boolean)
      .join("\n")
      .trim();

    const clean = text.replace(/```json/gi, "").replace(/```/g, "").trim();
    const s = clean.indexOf("{");
    const e = clean.lastIndexOf("}");
    const jsonStr = s >= 0 && e > s ? clean.slice(s, e + 1) : clean;

    let briefing;
    try {
      briefing = JSON.parse(jsonStr);
    } catch {
      briefing = salvageJson(clean);
    }
    if (!briefing) {
      res.status(502).json({ error: "Model did not return valid JSON", detail: text.slice(0, 500) });
      return;
    }

    // Optional: capture the citation URLs the search tool returned, so the UI
    // can link sources instead of just naming them.
    const citations = [];
    for (const block of data.content || []) {
      if (block.type === "web_search_tool_result" && Array.isArray(block.content)) {
        for (const r of block.content) {
          if (r.url) citations.push({ title: r.title || r.url, url: r.url });
        }
      }
    }

    res.status(200).json({ ...briefing, _citations: citations });
  } catch (err) {
    res.status(500).json({ error: "Pull failed", detail: err?.message || String(err) });
  }
}
