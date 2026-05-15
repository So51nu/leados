const express = require("express");
const cors = require("cors");
const fs = require("fs");
const path = require("path");
const { execFileSync, execSync } = require("child_process");
const { chromium } = require("playwright");

const app = express();
app.use(cors());
app.use(express.json({ limit: "10mb" }));

const PORT = process.env.PORT || 3000;
const API_KEY = process.env.LEADOS_API_KEY || "";
const APP_API_URL = process.env.APP_API_URL || "";
const MAX_RESULTS = Number(process.env.MAX_RESULTS_PER_QUERY || 50);
const HEADLESS = String(process.env.HEADLESS || "true").toLowerCase() !== "false";

let browserInstallChecked = false;

function runPlaywrightInstall() {
  const cliJs = path.join(__dirname, "node_modules", "playwright", "cli.js");
  const coreCliJs = path.join(__dirname, "node_modules", "playwright-core", "cli.js");
  const bin = process.platform === "win32" ? "playwright.cmd" : "playwright";
  const localBin = path.join(__dirname, "node_modules", ".bin", bin);

  if (fs.existsSync(cliJs)) {
    console.log("[LeadOS] Installing Chromium using node cli.js:", cliJs);
    execFileSync(process.execPath, [cliJs, "install", "chromium"], {
      stdio: "inherit",
      env: { ...process.env }
    });
    return;
  }

  if (fs.existsSync(coreCliJs)) {
    console.log("[LeadOS] Installing Chromium using node playwright-core cli.js:", coreCliJs);
    execFileSync(process.execPath, [coreCliJs, "install", "chromium"], {
      stdio: "inherit",
      env: { ...process.env }
    });
    return;
  }

  if (fs.existsSync(localBin)) {
    try {
      fs.chmodSync(localBin, 0o755);
      console.log("[LeadOS] Fixed chmod for Playwright binary.");
    } catch (e) {
      console.log("[LeadOS] chmod skipped:", e.message);
    }
    console.log("[LeadOS] Installing Chromium using local binary:", localBin);
    execFileSync(localBin, ["install", "chromium"], {
      stdio: "inherit",
      env: { ...process.env }
    });
    return;
  }

  console.log("[LeadOS] Installing Chromium using npx fallback...");
  execSync("npx playwright install chromium", {
    stdio: "inherit",
    env: { ...process.env }
  });
}

function ensureChromiumInstalled() {
  if (browserInstallChecked) return;
  browserInstallChecked = true;

  const executablePath = chromium.executablePath();
  if (fs.existsSync(executablePath)) {
    console.log("[LeadOS] Playwright Chromium found:", executablePath);
    return;
  }

  console.log("[LeadOS] Playwright Chromium missing. Installing now...");
  runPlaywrightInstall();

  const executablePathAfter = chromium.executablePath();
  if (!fs.existsSync(executablePathAfter)) {
    throw new Error("Chromium install completed but executable still missing: " + executablePathAfter);
  }

  console.log("[LeadOS] Playwright Chromium install completed:", executablePathAfter);
}

function auth(req, res, next) {
  const key = req.headers["x-api-key"] || req.query.api_key;
  if (!API_KEY || key !== API_KEY) {
    return res.status(401).json({ ok: false, error: "Unauthorized" });
  }
  next();
}

async function callPhp(action, payload = {}) {
  if (!APP_API_URL) throw new Error("APP_API_URL is missing");

  const response = await fetch(APP_API_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "x-api-key": API_KEY
    },
    body: JSON.stringify({ action, ...payload })
  });

  const text = await response.text();
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error("PHP API returned non-JSON: " + text.slice(0, 250));
  }

  if (!response.ok || !data.ok) {
    throw new Error(data.detail || data.error || "PHP API failed");
  }

  return data;
}

function getJobField(job, keys, fallback = "") {
  for (const key of keys) {
    if (job && job[key] !== undefined && job[key] !== null && String(job[key]).trim() !== "") {
      return String(job[key]).trim();
    }
  }
  return fallback;
}

function expandLocations(area) {
  const clean = String(area || "").trim();
  const lower = clean.toLowerCase();

  if (lower.includes("andheri") && lower.includes("borivali")) {
    return ["Andheri", "Jogeshwari", "Goregaon", "Malad", "Kandivali", "Borivali"];
  }
  if (lower.includes("borivali") && lower.includes("kandivali")) {
    return ["Borivali", "Kandivali"];
  }
  if (lower.includes("andheri") && lower.includes("kandivali")) {
    return ["Andheri", "Jogeshwari", "Goregaon", "Malad", "Kandivali"];
  }
  return clean ? [clean] : ["Mumbai"];
}

function cleanPhone(text) {
  const match = String(text || "").match(/(?:\+91[\s-]?)?[6-9]\d{9}/);
  return match ? match[0].replace(/\s+/g, " ").trim() : "";
}

async function extractMaps(job) {
  ensureChromiumInstalled();

  const category = getJobField(job, ["category", "keyword", "search_category"], "business");
  const area = getJobField(job, ["area", "location", "search_area"], "Mumbai");
  const locations = expandLocations(area);
  const leads = [];
  const seen = new Set();

  const browser = await chromium.launch({
    headless: HEADLESS,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
      "--disable-gpu",
      "--disable-web-security",
      "--disable-software-rasterizer"
    ]
  });

  try {
    const page = await browser.newPage({
      viewport: { width: 1366, height: 768 },
      userAgent: "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122 Safari/537.36"
    });

    for (const loc of locations) {
      if (leads.length >= MAX_RESULTS) break;

      const query = `${category} in ${loc} Mumbai`;
      console.log("[LeadOS] Extracting:", query);

      await page.goto("https://www.google.com/maps/search/" + encodeURIComponent(query), {
        waitUntil: "domcontentloaded",
        timeout: 60000
      });

      await page.waitForTimeout(4000);

      for (let i = 0; i < 8; i++) {
        await page.mouse.wheel(0, 2200);
        await page.waitForTimeout(1200);
      }

      const cards = await page.locator('a[href*="/maps/place/"]').evaluateAll((els) => {
        const out = [];
        for (const el of els) {
          const href = el.href || "";
          const label = el.getAttribute("aria-label") || el.textContent || "";
          const name = String(label).trim().split("\n")[0].trim();
          if (href && name && !out.find(x => x.href === href)) out.push({ name, href });
        }
        return out.slice(0, 30);
      }).catch(() => []);

      for (const card of cards) {
        if (leads.length >= MAX_RESULTS) break;
        if (!card.name || seen.has(card.href)) continue;
        seen.add(card.href);

        try {
          await page.goto(card.href, { waitUntil: "domcontentloaded", timeout: 45000 });
          await page.waitForTimeout(2500);

          const bodyText = await page.locator("body").innerText({ timeout: 10000 }).catch(() => "");
          const website = await page.locator('a[data-item-id="authority"], a[aria-label*="Website"]').first().getAttribute("href", { timeout: 3000 }).catch(() => "");
          const phone = cleanPhone(bodyText);
          const address = await page.locator('[data-item-id="address"], button[data-item-id="address"]').first().innerText({ timeout: 3000 }).catch(() => "");
          const ratingText = await page.locator('[role="img"][aria-label*="stars"]').first().getAttribute("aria-label", { timeout: 3000 }).catch(() => "");
          const rating = ratingText ? (ratingText.match(/[0-9.]+/) || [""])[0] : "";
          const reviewText = await page.locator('button[jsaction*="reviews"], button[aria-label*="reviews"]').first().innerText({ timeout: 3000 }).catch(() => "");
          const reviews = reviewText ? (reviewText.match(/[0-9,]+/) || [""])[0].replace(/,/g, "") : "";

          leads.push({
            business_name: card.name,
            phone,
            address: String(address || "").replace(/\n/g, " ").trim(),
            website: website || "",
            rating,
            reviews,
            category,
            area: loc
          });

          console.log("[LeadOS] Lead:", card.name);
        } catch (e) {
          console.log("[LeadOS] Card skipped:", e.message);
        }
      }
    }
  } finally {
    await browser.close().catch(() => {});
  }

  return leads;
}

async function runJob(jobId) {
  console.log("[LeadOS] Starting job", jobId);

  await callPhp("update_job", { job_id: jobId, status: "running", progress: 10 });

  const jobRes = await callPhp("get_job", { job_id: jobId });
  const job = jobRes.job;

  await callPhp("update_job", { job_id: jobId, status: "running", progress: 25 });

  const leads = await extractMaps(job);

  await callPhp("update_job", { job_id: jobId, status: "running", progress: 80 });

  const saveRes = await callPhp("save_leads", { job_id: jobId, leads });

  await callPhp("update_job", {
    job_id: jobId,
    status: "completed",
    progress: 100,
    saved: saveRes.saved || leads.length || 0
  });

  console.log("[LeadOS] Job completed", jobId, "saved:", saveRes.saved || leads.length || 0);
}

app.get("/", (req, res) => {
  res.json({ ok: true, worker: "LeadOS Google Maps Worker EACCES Fixed", routes: ["/health", "POST /run-job"] });
});

app.get("/health", (req, res) => {
  res.json({
    ok: true,
    worker: "LeadOS Google Maps Worker EACCES Fixed",
    app_api_url: APP_API_URL ? "configured" : "missing",
    playwright: true
  });
});

app.post("/run-job", auth, (req, res) => {
  const jobId = Number(req.body && req.body.job_id ? req.body.job_id : 0);
  if (!jobId) return res.status(400).json({ ok: false, error: "job_id required" });

  res.json({ status: "accepted", job_id: jobId, mode: "google-maps-worker-eacces-fixed" });

  runJob(jobId).catch(async (error) => {
    console.error("[LeadOS] Job failed:", error && error.stack ? error.stack : error.message);
    try {
      await callPhp("update_job", { job_id: jobId, status: "failed", progress: 0 });
    } catch (e) {
      console.error("[LeadOS] Failed status update error:", e.message);
    }
  });
});

app.use((req, res) => res.status(404).json({ ok: false, error: "Route not found" }));

app.listen(PORT, "0.0.0.0", () => {
  console.log("LeadOS Google Maps Worker EACCES Fixed running on " + PORT);
});
