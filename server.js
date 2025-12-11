const express = require("express");
const cors = require("cors");
const dotenv = require("dotenv");

dotenv.config();

const app = express();
app.use(cors());
app.use(express.json());

const PORT = process.env.PORT || 4000;

// ------------------------
// Load FM_CONFIGS from .env
// ------------------------
const rawConfigs = process.env.FM_CONFIGS || "[]";

let FM_CONFIGS;
try {
  FM_CONFIGS = JSON.parse(rawConfigs);
} catch (e) {
  console.error("Invalid FM_CONFIGS JSON in .env:", e);
  process.exit(1);
}

if (!Array.isArray(FM_CONFIGS) || FM_CONFIGS.length === 0) {
  console.error("FM_CONFIGS must be a non-empty JSON array");
  console.error("Example:");
  console.error(
    '[{"label":"NYC","baseUrl":"https://nyc.peerxc.com","database":["PXC"],"layout":["OFFICE Cases Master"],"user":"DAPIUSER","password":"SECRET"}]'
  );
  process.exit(1);
}

// Build lookup by label (e.g. "NYC")
const configsByLabel = {};
FM_CONFIGS.forEach((c) => {
  if (c.label) {
    configsByLabel[c.label.toUpperCase()] = c;
  }
});

const DEFAULT_CONFIG = FM_CONFIGS[0];

const ENABLED_LAYOUTS = [
  "OFFICE Cases Master",
  // "Another Layout",
  // "Something Else",
];

// ------------------------
// Per-server, per-user default DB/layout prefs
// ------------------------

// Keys: FM_CONFIGS labels (NYC, LAS42, etc.)
const DEFAULT_LAYOUT_PREFS = {
  LAS42: {
    defaultDatabase: "PXC",
    layoutsByUser: {
      RomTheGreat: "OFFICE Cases Master",
    },
    fallbackLayout: "OFFICE Cases Master",
  },
  
  NYC: {
    defaultDatabase: "PXC",
    layoutsByUser: {
      // keys are usernames as typed on the login screen
      rquidilig: "OFFICE Cases Master",
      RomTheGreat: "OFFICE Cases Master",
    },
    fallbackLayout: "OFFICE Cases Master",
  },
  ATLNEW: {
    defaultDatabase: "XPXC",
    layoutsByUser: {
      RomTheGreat: "OFFICE Cases Master",
    },
    fallbackLayout: "OFFICE Cases Master",
  },
};

function getDefaultDatabaseFor(serverLabel, databases) {
  if (!databases || !databases.length) return "";

  const key = (serverLabel || "").toUpperCase();
  const prefs = DEFAULT_LAYOUT_PREFS[key] || {};
  const preferred = (prefs.defaultDatabase || "").trim();

  if (preferred && databases.includes(preferred)) {
    return preferred;
  }

  // fallback: first in list
  return databases[0] || "";
}

function getDefaultLayoutFor(serverLabel, username, layouts) {
  if (!layouts || !layouts.length) return "";

  const key = (serverLabel || "").toUpperCase();
  const prefs = DEFAULT_LAYOUT_PREFS[key] || {};

  const layoutsByUser = prefs.layoutsByUser || {};
  const userKey = (username || "").toLowerCase();

  // 1) user-specific preferred layout
  const userLayout = layoutsByUser[userKey];
  if (userLayout && layouts.includes(userLayout)) {
    return userLayout;
  }

  // 2) server-level fallback layout
  const fallback = prefs.fallbackLayout;
  if (fallback && layouts.includes(fallback)) {
    return fallback;
  }

  // 3) otherwise first layout in the list
  return layouts[0] || "";
}

function getConfigForLabel(label) {
  if (!label) return DEFAULT_CONFIG;
  const key = label.toUpperCase();
  return configsByLabel[key] || DEFAULT_CONFIG;
}

function resolveDatabase(config, overrideDb) {
  if (overrideDb) return overrideDb;
  if (Array.isArray(config.database)) return config.database[0];
  return config.database;
}

function resolveLayout(config, overrideLayout) {
  if (overrideLayout) return overrideLayout;
  if (Array.isArray(config.layout)) return config.layout[0];
  return config.layout;
}

// simple token cache per config
const tokenCache = new Map();

function tokenKey(config) {
  const { baseUrl, user } = config;
  const database = resolveDatabase(config);
  return `${baseUrl}|${database}|${user}`;
}

// Maps frontend update fields to FileMaker field names
const UPDATE_FIELD_MAP = {
  narrative: "NewSchoolReviews::RAT DYN",
  internalComm: "INTCOM",
};

// Shared page size for list + find
const PAGE_SIZE = 100;

// Default layout + field for the clients dropdown
const CLIENTS_LAYOUT_DEFAULT = "CLIENTS";   // layout based on CLIENTS table
const CLIENT_FIELD_NAME = "Client";         // field name in that table

// Build FileMaker _find body from our generic "criteria" object
function buildFmFindBody(criteria = {}, page = 1, pageSize = PAGE_SIZE) {
  const offset = (page - 1) * pageSize + 1;

  const baseCriteria = {};

  // status (optional, supports “status + other fields”)
  if (criteria.status) {
    baseCriteria["Status"] = `==${criteria.status}`;
  }

  // simple exact / contains mappings
  if (criteria.caseId) {
    baseCriteria["CaseID"] = `==${criteria.caseId}`;
  }

  if (criteria.dob) {
    // adjust format if needed (e.g. MM/DD/YYYY)
    baseCriteria["DOB"] = `==${criteria.dob}`;
  }

  if (criteria.client) {
    // "contains" search
    baseCriteria["Client"] = `*${criteria.client}*`;
  }

  if (criteria.referral) {
    baseCriteria["Referral Number"] = `==${criteria.referral}`;
  }

  if (criteria.id) {
    baseCriteria["ID"] = `==${criteria.id}`;
  }

  const queries = [];
  const name = (criteria.name || "").trim();
  const hasBase = Object.keys(baseCriteria).length > 0;

  // "Any part of name" → OR on first / last (still AND-ed with any other fields)
  if (name) {
    const pattern = `*${name}*`;

    if (hasBase) {
      queries.push({ ...baseCriteria, "Patient Last Name": pattern });
      queries.push({ ...baseCriteria, "Patient First Name": pattern });
    } else {
      queries.push({ "Patient Last Name": pattern });
      queries.push({ "Patient First Name": pattern });
    }
  } else if (hasBase) {
    // no name, but other criteria
    queries.push(baseCriteria);
  }

  if (!queries.length) {
    throw new Error("At least one search field is required for FIND CASES.");
  }

  return {
    query: queries,
    limit: pageSize,
    offset,
  };
}

// ------------------------
// FM login / token helpers (service account)
// ------------------------
async function loginToFileMaker(config) {
  const { baseUrl, user, password } = config;
  const database = resolveDatabase(config);

  const authString = Buffer.from(`${user}:${password}`).toString("base64");
  const url = `${baseUrl}/fmi/data/vLatest/databases/${encodeURIComponent(
    database
  )}/sessions`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Basic ${authString}`,
    },
    body: "{}",
  });

  const json = await res.json().catch(() => ({}));
  const msg = json.messages && json.messages[0];

  if (!res.ok || !msg || msg.code !== "0") {
    console.error("FM login error:", JSON.stringify(json, null, 2));
    throw new Error(
      `FileMaker login failed (HTTP ${res.status}, code ${msg && msg.code})`
    );
  }

  const token = json.response.token;
  console.log("Got new FM token for", tokenKey(config));

  tokenCache.set(tokenKey(config), {
    token,
    expiresAt: Date.now() + 10 * 60 * 1000, // ~10 mins
  });

  return token;
}

async function getFmToken(config) {
  const key = tokenKey(config);
  const cached = tokenCache.get(key);
  if (cached && Date.now() < cached.expiresAt) {
    return cached.token;
  }
  return loginToFileMaker(config);
}

// ------------------------
// Core FM Data API (list/find)
// ------------------------
async function callFileMaker({
  token,
  status,
  page,
  pageSize,
  config,
  db,
  layout,
}) {
  const { baseUrl } = config;
  const database = db || resolveDatabase(config);
  const layoutName = layout || resolveLayout(config);

  // FileMaker Data API uses 1-based offset
  const offset = (page - 1) * pageSize + 1;
  let url;
  let options;

  if (status) {
    // Use _find when we filter by Status
    url = `${baseUrl}/fmi/data/vLatest/databases/${encodeURIComponent(
      database
    )}/layouts/${encodeURIComponent(layoutName)}/_find`;

    const body = {
      query: [{ Status: `==${status}` }],
      limit: pageSize,
      offset,
    };

    options = {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    };
  } else {
    // No filter: use /records
    url = `${baseUrl}/fmi/data/vLatest/databases/${encodeURIComponent(
      database
    )}/layouts/${encodeURIComponent(
      layoutName
    )}/records?_limit=${pageSize}&_offset=${offset}`;

    options = {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    };
  }

  const fmResponse = await fetch(url, options);
  const json = await fmResponse.json().catch(() => ({}));
  const msg = json.messages && json.messages[0];

  return { fmResponse, json, msg };
}

// ------------------------
// Script helper
// ------------------------
// Call a FileMaker script using the Data API.
// Returns parsed JSON response from FileMaker.
async function runFmScript(
  scriptName,
  scriptParam,
  config,
  dbOverride,
  layoutOverride
) {
  const { baseUrl } = config;
  const database = resolveDatabase(config, dbOverride);
  const layoutName = resolveLayout(config, layoutOverride);

  let token = await getFmToken(config);

  const buildUrl = () => {
    const encodedDb = encodeURIComponent(database);
    const encodedLayout = encodeURIComponent(layoutName);
    const encodedScript = encodeURIComponent(scriptName);

    let url = `${baseUrl}/fmi/data/vLatest/databases/${encodedDb}/layouts/${encodedLayout}/script/${encodedScript}`;
    if (scriptParam != null && scriptParam !== "") {
      const param = encodeURIComponent(String(scriptParam));
      url += `?script.param=${param}`;
    }
    return url;
  };

  const doCall = async (bearer) => {
    const url = buildUrl();
    const r = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${bearer}`,
      },
    });
    const j = await r.json().catch(() => ({}));
    const msg = j.messages && j.messages[0];
    return { r, j, msg };
  };

  let { r, j, msg } = await doCall(token);

  if ((!r.ok && r.status === 401) || (msg && msg.code === "952")) {
    console.warn("FM token expired (runFmScript), refreshing…", tokenKey(config));
    tokenCache.delete(tokenKey(config));
    token = await loginToFileMaker(config);
    ({ r, j, msg } = await doCall(token));
  }

  if (!msg || msg.code !== "0") {
    console.error("runFmScript error:", JSON.stringify(j, null, 2));
    throw new Error(
      `FileMaker script error (HTTP ${r.status}, code ${msg && msg.code})`
    );
  }

  return j;
}

// ------------------------
// Record mapper
// ------------------------

function mapFmRecord(row) {
  const f = row.fieldData || {};
  const portal = row.portalData || {};

  const callsPortal = Array.isArray(portal.CALLZ) ? portal.CALLZ : [];
  const medicalsPortal = Array.isArray(portal["LIST"]) ? portal["LIST"] : [];

  return {
    recordId: row.recordId,

    // core case fields
    caseId: f["CaseID"],
    status: f["Status"], // IB / PREP / REL / etc.
    determination: f["Determination"], // CERT / CON / etc.

    client: f["Client"],
    patientLastName: f["Patient Last Name"],
    patientFirstName: f["Patient First Name"],
    received: f["Received"],
    dueDate: f["Due date"],
    jurisdiction: f["Jurisdiction"],
    requester: f["Requester"],
    sl: f["SL"],
    fl: f["FL"],
    dob: f["DOB"],
    age: f["AGE clean"],
    gender: f["SEX"],
    referralNumber: f["Referral Number"],
    claimNumber: f["CLAIMNUMBER"],
    reviewType: f["Appeal"],

    // Notes column in React = Alerts in FM
    notes: f["Alerts"],

    // Case Process column in React = PXC ProgressWord in FM
    caseProcess: f["PXC ProgressWord"],

    narrative: f["NewSchoolReviews::RAT DYN"],
    callNotes: f["CALLZ"],
    internalComm: f["INTCOM"],

    // container fields
    alertGraphic: f["ALERT::Graphic"],
    progressGraphic: f["Progress Graphics::ProgressGraphic"],
    callRequiredGraphic: f["CALL REQU::CALL GRAPHIC"],
    postedGraphic: f["POSTED SYMBOL::Posted graphic"],
    reviewerSignature: f["Reviewers::Signature"],

    // portals
    calls: callsPortal.map((p) => ({
      recordId: p.recordId,
      time: p["Calls::CallTime"],
      narrative: p["Calls::Narrative"],
      caller: p["Calls::Caller"],
      callbackFlag: p["Calls::CALLBACK FLAG"],
    })),
    medicals: medicalsPortal.map((m) => ({
      recordId: m.recordId,
      filename:
        m["Medicals::DOC NAME"] ||
        m["Medicals::FileName"] ||
        m["Medicals::File name"] ||
        "",
      pages: m["Medicals::Pages"] || "",
    })),
  };
}

// ------------------------
// Dynamic DB / Layout helpers
// ------------------------

// List databases the service account can see on this server
async function listDatabases(config) {
  const { baseUrl, user, password } = config;

  const url = `${baseUrl}/fmi/data/vLatest/databases`;

  // /databases expects HTTP Basic when "Filter Databases in Client Applications" is enabled
  const authString = Buffer.from(`${user}:${password}`).toString("base64");

  const res = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Basic ${authString}`,
    },
  });

  const j = await res.json().catch(() => ({}));
  const msg = j.messages && j.messages[0];

  if (!msg || msg.code !== "0") {
    console.error("listDatabases error:", JSON.stringify(j, null, 2));
    throw new Error(
      `FileMaker Data API error listing databases (code ${msg && msg.code})`
    );
  }

  const dbs = (j.response && j.response.databases) || [];
  return dbs
    .map((d) => d.name)
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
}

// List layouts for a given database
async function listLayouts(config, database) {
  const { baseUrl } = config;

  let token = await getFmToken(config);

  const url = `${baseUrl}/fmi/data/vLatest/databases/${encodeURIComponent(
    database
  )}/layouts`;

  const doFetch = async (bearer) => {
    const r = await fetch(url, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${bearer}`,
      },
    });
    const j = await r.json().catch(() => ({}));
    const msg = j.messages && j.messages[0];
    return { r, j, msg };
  };

  let { r, j, msg } = await doFetch(token);

  if ((!r.ok && r.status === 401) || (msg && msg.code === "952")) {
    console.warn("FM token expired (listLayouts), refreshing…", tokenKey(config));
    tokenCache.delete(tokenKey(config));
    token = await loginToFileMaker(config);
    ({ r, j, msg } = await doFetch(token));
  }

  if (!msg || msg.code !== "0") {
    console.error("listLayouts error:", JSON.stringify(j, null, 2));
    throw new Error("FileMaker Data API error listing layouts");
  }

  const layouts = (j.response && j.response.layouts) || [];
  return layouts
    .map((l) => l.name)
    .filter(Boolean)
    .sort((a, b) => a.localeCompare(b));
}

// ------------------------
// LOGIN ENDPOINT (FM auth)
// ------------------------
// POST /api/login
// Body: { username, password, server? }
app.post("/api/login", async (req, res) => {
  const { username, password, server } = req.body || {};

  if (!username || !password) {
    return res
      .status(400)
      .json({ ok: false, error: "username and password are required" });
  }

  const serverLabel = (server || "").trim() || DEFAULT_CONFIG.label;
  const config = getConfigForLabel(serverLabel);
  const { baseUrl } = config;

  // pick DB to authenticate against
  const prefs = DEFAULT_LAYOUT_PREFS[serverLabel.toUpperCase()] || {};
  const loginDatabase =
    (process.env.FM_LOGIN_DATABASE || "").trim() ||
    (prefs.defaultDatabase || "").trim() ||
    resolveDatabase(config) ||
    "PXC";

  const authString = Buffer.from(`${username}:${password}`).toString("base64");
  const url = `${baseUrl}/fmi/data/vLatest/databases/${encodeURIComponent(
    loginDatabase
  )}/sessions`;

  try {
    const fmRes = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Basic ${authString}`,
      },
      body: "{}",
    });

    const json = await fmRes.json().catch(() => ({}));
    const msg = json.messages && json.messages[0];

    if (!fmRes.ok || !msg || msg.code !== "0") {
      console.error("FM user login error:", JSON.stringify(json, null, 2));
      const errMsg =
        (msg && msg.message) ||
        `FileMaker login failed (HTTP ${fmRes.status})`;
      return res.status(401).json({
        ok: false,
        error: errMsg,
        code: msg && msg.code,
      });
    }

    return res.json({
      ok: true,
      username,
      server: serverLabel,
    });
  } catch (err) {
    console.error("Login API error:", err);
    return res.status(500).json({
      ok: false,
      error: "Server login error",
      details: err.message,
    });
  }
});

// ------------------------
// API endpoints
// ------------------------

// Public configs for dropdowns (no baseUrl/user/password to browser)
app.get("/api/configs", (req, res) => {
  const configs = FM_CONFIGS.map((c) => ({
    label: c.label,
  }));
  res.json({ configs });
});

// GET /api/layouts?server=NYC&database=PXC&user=ezzard
app.get("/api/layouts_all", async (req, res) => {
  const serverLabel = (req.query.server || "").trim() || DEFAULT_CONFIG.label;
  const database = (req.query.database || "").trim();
  const username = (req.query.user || "").trim(); // from frontend

  if (!database) {
    return res
      .status(400)
      .json({ error: "database query parameter is required" });
  }

  const config = getConfigForLabel(serverLabel);

  try {
    // Try live list from FileMaker
    const layouts = await listLayouts(config, database);
    const defaultLayout = getDefaultLayoutFor(serverLabel, username, layouts);

    return res.json({ layouts, defaultLayout });
  } catch (err) {
    console.error("Error in /api/layouts, using fallback:", err);

    // --- Fallback: use layouts from FM_CONFIGS / DEFAULT_LAYOUT_PREFS ---
    let fallbackLayouts = [];
    if (Array.isArray(config.layout)) {
      fallbackLayouts = config.layout;
    } else if (config.layout) {
      fallbackLayouts = [config.layout];
    }

    const defaultLayout = getDefaultLayoutFor(
      serverLabel,
      username,
      fallbackLayouts
    );

    return res.json({
      layouts: fallbackLayouts,
      defaultLayout,
      error: "Unable to list layouts from FileMaker; using config fallback",
    });
  }
});

// GET /api/layouts?server=NYC&database=PXC&user=ezzard
app.get("/api/layouts", async (req, res) => {
  const serverLabel = (req.query.server || "").trim() || DEFAULT_CONFIG.label;
  const database = (req.query.database || "").trim();
  const username = (req.query.user || "").trim(); // from frontend

  if (!database) {
    return res
      .status(400)
      .json({ error: "database query parameter is required" });
  }

  const config = getConfigForLabel(serverLabel);

  try {
    // Try live list from FileMaker
    const rawLayouts = await listLayouts(config, database);

    // 🔒 Filter to only enabled layouts
    const layouts = rawLayouts.filter((name) =>
      ENABLED_LAYOUTS.includes(name)
    );

    const defaultLayout = getDefaultLayoutFor(serverLabel, username, layouts);

    return res.json({ layouts, defaultLayout });
  } catch (err) {
    console.error("Error in /api/layouts, using fallback:", err);

    // --- Fallback: use layouts from FM_CONFIGS / DEFAULT_LAYOUT_PREFS ---
    let fallbackLayouts = [];
    if (Array.isArray(config.layout)) {
      fallbackLayouts = config.layout;
    } else if (config.layout) {
      fallbackLayouts = [config.layout];
    }

    // 🔒 Filter fallback layouts too
    const filteredFallback = fallbackLayouts.filter((name) =>
      ENABLED_LAYOUTS.includes(name)
    );

    const defaultLayout = getDefaultLayoutFor(
      serverLabel,
      username,
      filteredFallback
    );

    return res.json({
      layouts: filteredFallback,
      defaultLayout,
      error: "Unable to list layouts from FileMaker; using config fallback",
    });
  }
});


// GET /api/databases?server=NYC
app.get("/api/databases", async (req, res) => {
  const serverLabel = (req.query.server || "").trim() || DEFAULT_CONFIG.label;
  const config = getConfigForLabel(serverLabel);

  try {
    // Try live list from FileMaker
    const databases = await listDatabases(config);
    const defaultDatabase = getDefaultDatabaseFor(serverLabel, databases);

    return res.json({ databases, defaultDatabase });
  } catch (err) {
    console.error("Error in /api/databases, using fallback:", err);

    // --- Fallback: use databases from FM_CONFIGS so UI still works ---
    let fallbackDbs = [];
    if (Array.isArray(config.database)) {
      fallbackDbs = config.database;
    } else if (config.database) {
      fallbackDbs = [config.database];
    }

    const defaultDatabase = getDefaultDatabaseFor(serverLabel, fallbackDbs);

    return res.json({
      databases: fallbackDbs,
      defaultDatabase,
      error: "Unable to list databases from FileMaker; using config fallback",
    });
  }
});

// GET /api/clients?server=NYC&database=PXC&layout=CLIENTS
// Returns: { clients: ["Client A", "Client B", ...] }
app.get("/api/clients", async (req, res) => {
  const serverLabel = (req.query.server || "").trim() || DEFAULT_CONFIG.label;
  const databaseOverride = (req.query.database || "").trim();
  const layoutOverride = (req.query.layout || "").trim();

  const config = getConfigForLabel(serverLabel);
  const { baseUrl } = config;

  const dbName = resolveDatabase(config, databaseOverride);
  const layoutName = layoutOverride || CLIENTS_LAYOUT_DEFAULT;

  try {
    let token = await getFmToken(config);

    const buildUrl = () =>
      `${baseUrl}/fmi/data/vLatest/databases/${encodeURIComponent(
        dbName
      )}/layouts/${encodeURIComponent(layoutName)}/records?_limit=1000&_offset=1`;

    const doFetch = async (bearer) => {
      const r = await fetch(buildUrl(), {
        method: "GET",
        headers: {
          Authorization: `Bearer ${bearer}`,
        },
      });
      const j = await r.json().catch(() => ({}));
      const msg = j.messages && j.messages[0];
      return { r, j, msg };
    };

    let { r, j, msg } = await doFetch(token);

    // Handle expired / invalid token
    if ((!r.ok && r.status === 401) || (msg && msg.code === "952")) {
      console.warn("FM token expired (clients), refreshing…", tokenKey(config));
      tokenCache.delete(tokenKey(config));
      token = await loginToFileMaker(config);
      ({ r, j, msg } = await doFetch(token));
    }

    if (!msg || msg.code !== "0") {
      console.error("FM clients API error:", JSON.stringify(j, null, 2));
      return res
        .status(500)
        .json({ error: "FileMaker Data API error (clients)", fm: msg });
    }

    const data = (j.response && j.response.data) || [];
    const names = data
      .map((row) => (row.fieldData || {})[CLIENT_FIELD_NAME])
      .filter((v) => typeof v === "string" && v.trim().length > 0);

    // de-dupe + sort
    const unique = Array.from(new Set(names)).sort((a, b) =>
      a.localeCompare(b)
    );

    res.json({ clients: unique });
  } catch (err) {
    console.error("Server error (/api/clients):", err);
    res
      .status(500)
      .json({ error: "Server error (clients)", details: err.message });
  }
});


// GET /api/cases?status=REL&page=1&server=NYC&database=PXC&layout=OFFICE%20Cases%20Master
app.get("/api/cases", async (req, res) => {
  const status = (req.query.status || "").trim();
  const page = Math.max(parseInt(req.query.page || "1", 10) || 1, 1);
  const serverLabel = (req.query.server || "").trim() || DEFAULT_CONFIG.label;
  const databaseOverride = (req.query.database || "").trim();
  const layoutOverride = (req.query.layout || "").trim();

  const config = getConfigForLabel(serverLabel);

  try {
    let token = await getFmToken(config);

    let { fmResponse, json, msg } = await callFileMaker({
      token,
      status,
      page,
      pageSize: PAGE_SIZE,
      config,
      db: databaseOverride,
      layout: layoutOverride,
    });

    // If token expired / invalid, refresh and retry
    if (
      (!fmResponse.ok && fmResponse.status === 401) ||
      (msg && msg.code === "952")
    ) {
      console.warn(
        "FM token expired or invalid, refreshing…",
        tokenKey(config)
      );
      tokenCache.delete(tokenKey(config));
      token = await loginToFileMaker(config);

      ({ fmResponse, json, msg } = await callFileMaker({
        token,
        status,
        page,
        pageSize: PAGE_SIZE,
        config,
        db: databaseOverride,
        layout: layoutOverride,
      }));
    }

    if (!msg) {
      console.error("FM API: missing messages array:", json);
      return res
        .status(500)
        .json({ error: "FileMaker Data API error (no message)" });
    }

    // --- IMPORTANT: FM code 401 = "No records match the request" ---
    if (msg.code === "401") {
      console.log(
        `FM find returned no records (status='${status}', page=${page})`
      );
      return res.json({
        page,
        pageSize: PAGE_SIZE,
        total: 0,
        records: [],
      });
    }

    // Any other non-zero code is a real error
    if (msg.code !== "0") {
      console.error("FM API error:", JSON.stringify(json, null, 2));
      return res.status(500).json({
        error: "FileMaker Data API error",
        fm: msg,
      });
    }

    const dataInfo = json.response && json.response.dataInfo;
    const fmData = (json.response && json.response.data) || [];

    const records = fmData.map(mapFmRecord);

    const total =
      typeof dataInfo?.foundCount === "number"
        ? dataInfo.foundCount
        : dataInfo?.totalRecordCount || 0;

    res.json({
      page,
      pageSize: PAGE_SIZE,
      total,
      records,
    });
  } catch (err) {
    console.error("Server error:", err);
    res.status(500).json({ error: "Server error", details: err.message });
  }
});

// POST /api/cases/find  → multi-field FileMaker _find
// Body: { server, database, layout, page?, criteria: { name?, dob?, client?, caseId?, referral?, id?, status? } }
app.post("/api/cases/find", async (req, res) => {
  const { server, database, layout, page: rawPage, criteria } = req.body || {};

  if (!criteria || typeof criteria !== "object") {
    return res
      .status(400)
      .json({ error: "criteria object is required for FIND CASES" });
  }

  const page = Math.max(parseInt(rawPage || "1", 10) || 1, 1);

  const serverLabel = (server || "").trim() || DEFAULT_CONFIG.label;
  const config = getConfigForLabel(serverLabel);
  const dbName = resolveDatabase(config, (database || "").trim());
  const layoutName = resolveLayout(config, (layout || "").trim());
  const { baseUrl } = config;

  let findBody;
  try {
    findBody = buildFmFindBody(criteria, page, PAGE_SIZE);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  try {
    let token = await getFmToken(config);

    const doFind = async (bearer) => {
      const url = `${baseUrl}/fmi/data/vLatest/databases/${encodeURIComponent(
        dbName
      )}/layouts/${encodeURIComponent(layoutName)}/_find`;

      const r = await fetch(url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bearer}`,
        },
        body: JSON.stringify(findBody),
      });

      const j = await r.json().catch(() => ({}));
      const msg = j.messages && j.messages[0];
      return { r, j, msg };
    };

    let { r, j, msg } = await doFind(token);

    // token expired/invalid → refresh and retry
    if (
      (!r.ok && r.status === 401) ||
      (msg && msg.code === "952") // token invalid
    ) {
      console.warn(
        "FM token expired or invalid (find), refreshing…",
        tokenKey(config)
      );
      tokenCache.delete(tokenKey(config));
      token = await loginToFileMaker(config);
      ({ r, j, msg } = await doFind(token));
    }

    if (!msg) {
      console.error("FM find: missing messages array:", j);
      return res
        .status(500)
        .json({ error: "FileMaker Data API error (no message)" });
    }

    // FM code 401 = "No records match the request"
    if (msg.code === "401") {
      console.log("FM FIND CASES returned no records:", criteria);
      return res.json({
        page,
        pageSize: PAGE_SIZE,
        total: 0,
        records: [],
      });
    }

    if (msg.code !== "0") {
      console.error("FM FIND CASES error:", JSON.stringify(j, null, 2));
      return res.status(500).json({
        error: "FileMaker Data API error (find)",
        fm: msg,
      });
    }

    const dataInfo = j.response && j.response.dataInfo;
    const fmData = (j.response && j.response.data) || [];

    const records = fmData.map(mapFmRecord);
    const total =
      typeof dataInfo?.foundCount === "number"
        ? dataInfo.foundCount
        : dataInfo?.totalRecordCount || 0;

    res.json({
      page,
      pageSize: PAGE_SIZE,
      total,
      records,
    });
  } catch (err) {
    console.error("Server error (find):", err);
    res.status(500).json({ error: "Server error", details: err.message });
  }
});

// GET /api/cases/:recordId  (detail view)
app.get("/api/cases/:recordId", async (req, res) => {
  const { recordId } = req.params;

  if (!recordId) {
    return res.status(400).json({ error: "recordId is required" });
  }

  const serverLabel = (req.query.server || "").trim() || DEFAULT_CONFIG.label;
  const databaseOverride = (req.query.database || "").trim();
  const layoutOverride = (req.query.layout || "").trim();

  const config = getConfigForLabel(serverLabel);
  const { baseUrl } = config;
  const database = resolveDatabase(config, databaseOverride);
  const layoutName = resolveLayout(config, layoutOverride);

  try {
    let token = await getFmToken(config);

    const url = `${baseUrl}/fmi/data/vLatest/databases/${encodeURIComponent(
      database
    )}/layouts/${encodeURIComponent(layoutName)}/records/${recordId}`;

    const doFetch = async (bearer) => {
      const r = await fetch(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${bearer}`,
        },
      });
      const j = await r.json().catch(() => ({}));
      const msg = j.messages && j.messages[0];
      return { r, j, msg };
    };

    let { r, j, msg } = await doFetch(token);

    if (
      (!r.ok && r.status === 401) ||
      (msg && msg.code === "952") // token expired
    ) {
      console.warn("FM token expired (detail), refreshing…", tokenKey(config));
      tokenCache.delete(tokenKey(config));
      token = await loginToFileMaker(config);
      ({ r, j, msg } = await doFetch(token));
    }

    if (!msg || msg.code !== "0") {
      console.error("FM detail API error:", JSON.stringify(j, null, 2));
      return res.status(500).json({
        error: "FileMaker Data API error (detail)",
        fm: msg,
      });
    }

    const data = (j.response && j.response.data) || [];
    if (!data.length) {
      return res.status(404).json({ error: "Record not found" });
    }

    const detail = mapFmRecord(data[0]);
    res.json(detail);
  } catch (err) {
    console.error("Server error (detail):", err);
    res.status(500).json({ error: "Server error", details: err.message });
  }
});

// POST /api/cases/create  → runs FileMaker script "OFFICE NEW CASE"
app.post("/api/cases/create", async (req, res) => {
  const { server, database, layout, newCase } = req.body || {};
  const config = getConfigForLabel(server || DEFAULT_CONFIG.label);

  // Pass the frontend "newCase" object as JSON script parameter
  let scriptParam = "";
  if (newCase && typeof newCase === "object") {
    try {
      scriptParam = JSON.stringify(newCase);
    } catch (e) {
      console.warn("Unable to stringify newCase for script param:", e);
      scriptParam = "";
    }
  }

  try {
    const result = await runFmScript(
      "OFFICE NEW CASE",
      scriptParam,
      config,
      database,
      layout
    );

    const scriptError = result?.response?.scriptError || "0";
    const scriptResult = result?.response?.scriptResult || "{}";

    let payload = {};
    try {
      payload = JSON.parse(scriptResult);
    } catch (e) {
      console.warn("Could not parse scriptResult JSON:", scriptResult);
    }

    res.json({
      ok: scriptError === "0",
      scriptError,
      createdRecordId: payload.recordId || null,
      createdCaseId: payload.caseId || null,
    });
  } catch (err) {
    console.error("Script error:", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// PUT /api/cases/:recordId  -> update fields in FM
app.put("/api/cases/:recordId", async (req, res) => {
  const { recordId } = req.params;
  if (!recordId) {
    return res.status(400).json({ ok: false, error: "recordId is required" });
  }

  const { server, database, layout, updates } = req.body || {};
  if (!updates || typeof updates !== "object") {
    return res
      .status(400)
      .json({ ok: false, error: "updates object required" });
  }

  const serverLabel = (server || "").trim() || DEFAULT_CONFIG.label;
  const config = getConfigForLabel(serverLabel);

  const dbName = resolveDatabase(config, (database || "").trim());
  const layoutName = resolveLayout(config, (layout || "").trim());
  const { baseUrl } = config;

  // Build fieldData payload
  const fieldData = {};
  for (const [key, value] of Object.entries(updates)) {
    const fmFieldName = UPDATE_FIELD_MAP[key];
    if (fmFieldName) {
      fieldData[fmFieldName] = value;
    }
  }

  if (Object.keys(fieldData).length === 0) {
    return res
      .status(400)
      .json({ ok: false, error: "No valid fields to update" });
  }

  try {
    let token = await getFmToken(config);

    const url = `${baseUrl}/fmi/data/vLatest/databases/${encodeURIComponent(
      dbName
    )}/layouts/${encodeURIComponent(layoutName)}/records/${recordId}`;

    const doPatch = async (bearer) => {
      const r = await fetch(url, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${bearer}`,
        },
        body: JSON.stringify({ fieldData }),
      });
      const j = await r.json().catch(() => ({}));
      const msg = j.messages && j.messages[0];
      return { r, j, msg };
    };

    let { r, j, msg } = await doPatch(token);

    if (
      (!r.ok && r.status === 401) ||
      (msg && msg.code === "952") // token expired
    ) {
      console.warn("FM token expired (update), refreshing…", tokenKey(config));
      tokenCache.delete(tokenKey(config));
      token = await loginToFileMaker(config);
      ({ r, j, msg } = await doPatch(token));
    }

    if (!msg || msg.code !== "0") {
      console.error("FM update API error:", JSON.stringify(j, null, 2));
      return res.status(500).json({
        ok: false,
        error: "FileMaker Data API error (update)",
        fm: msg,
      });
    }

    return res.json({ ok: true });
  } catch (err) {
    console.error("Server error (update):", err);
    res.status(500).json({ ok: false, error: err.message });
  }
});

// Proxy for FM container/Streaming_SSL images using Data API token
app.get("/api/container", async (req, res) => {
  const url = req.query.url;
  if (!url) {
    return res.status(400).json({ error: "Missing url query param" });
  }

  const config = DEFAULT_CONFIG;

  try {
    const token = await getFmToken(config);

    async function fetchContainer(u) {
      return fetch(u, {
        headers: {
          Authorization: `Bearer ${token}`,
          "X-FMS-Data-Access-Token": token,
        },
      });
    }

    let targetUrl = url;
    let fmRes = await fetchContainer(targetUrl);

    // If unauthorized, retry with token in query string as well
    if (fmRes.status === 401) {
      const sep = targetUrl.includes("?") ? "&" : "?";
      targetUrl = `${targetUrl}${sep}token=${encodeURIComponent(token)}`;
      console.warn(
        "Container 401 with header, retrying with header + token param"
      );
      fmRes = await fetchContainer(targetUrl);
    }

    if (!fmRes.ok) {
      const text = await fmRes.text().catch(() => "");
      console.error(
        "FM container fetch error:",
        fmRes.status,
        text.slice(0, 200)
      );
      return res
        .status(fmRes.status)
        .send(`Error fetching container (HTTP ${fmRes.status})`);
    }

    const contentType =
      fmRes.headers.get("content-type") || "application/octet-stream";
    res.setHeader("Content-Type", contentType);

    const buffer = Buffer.from(await fmRes.arrayBuffer());
    res.send(buffer);
  } catch (err) {
    console.error("Container proxy error:", err);
    res
      .status(500)
      .json({ error: "Container proxy error", details: err.message });
  }
});

app.listen(PORT, "0.0.0.0", () => {
  console.log(`API server listening on http://0.0.0.0:${PORT}`);
});
