/**
 * JMS Subscription Converter with Traffic Usage Display (Cloudflare Workers)
 *
 * Solves the missing traffic usage / reset date problem for Just My Socks (JMS)
 * subscriptions in Clash / Mihomo, Shadowrocket, v2rayN, and other proxy clients.
 *
 * Features:
 * 1. Multi-client auto-detection via a single URL:
 *    - Mihomo / Clash Meta clients (FlClash, Clash Verge Rev, Mihomo Party, ClashMeta for Android):
 *      Full Clash YAML with Fallback/Auto/AI/Download-Direct groups & proxied `.mrs` rule-sets.
 *    - Base64 clients (Shadowrocket, v2rayN, v2rayNG, NekoBox/NekoRay, Karing, Hiddify, V2Box, etc.):
 *      Native JMS Base64 node list.
 *    - Stash / legacy Clash (`Stash` UA or `&target=clash-raw`):
 *      Native JMS Clash YAML pass-through without `.mrs` rule-providers.
 *    - Explicit override: `&target=clash`, `&target=base64` (or `sr`/`v2ray`), `&target=clash-raw`.
 * 2. Live bandwidth & next monthly reset timestamp in `Subscription-Userinfo` header
 *    (calculated accurately in America/Los_Angeles timezone with DST support).
 * 3. Graceful degradation: if `getbwcounter.php` times out, nodes still update normally.
 * 4. Upstream mirror fallback (`justmysocks.net` -> `justmysocks6.com` -> `justmysocks5.net`)
 *    to avoid Cloudflare egress IP rate limits (HTTP 429) on `jmssub.net`.
 * 5. Proxies & edge-caches 9 whitelisted MetaCubeX `.mrs` binary rule-sets on your Worker domain
 *    (auto-routes via `DIRECT` on custom domains or via `JMS` on `*.workers.dev`).
 * 6. Built-in `/status?token=...` JSON health & traffic preview endpoint.
 *
 * Required Environment Variables (Settings -> Variables and Secrets):
 * - JMS_SERVICE    : Your numeric JMS service ID (from your JMS subscription URL `service=...`)
 * - JMS_ID         : Your JMS subscription UUID (from your JMS subscription URL `id=...`)
 * - ACCESS_TOKEN   : A strong random token you invent to protect this Worker
 *
 * Optional Environment Variables:
 * - JMS_SUB_HOST   : Preferred subscription mirror host (default auto-tries justmysocks.net -> justmysocks6.com -> justmysocks5.net -> jmssub.net)
 * - JMS_BW_HOST    : Preferred bandwidth API host (default auto-tries justmysocks.net -> justmysocks6.com -> justmysocks5.net)
 * - PROFILE_NAME   : Subscription display name (default: JMS)
 * - CUSTOM_DIRECT  : Extra comma-separated domain suffixes to route DIRECT (e.g. `ts.net,example.cn`)
 * - CUSTOM_PROXY   : Extra comma-separated domain suffixes to route via JMS (e.g. `trycloudflare.com`)
 * - DISABLE_EXPIRE : Set to `true` to omit the `expire` (next reset date) field from `Subscription-Userinfo`
 */

const DEFAULT_SUB_HOSTS = [
  "justmysocks.net",
  "justmysocks6.com",
  "justmysocks5.net",
  "jmssub.net",
];
const DEFAULT_BW_HOSTS = [
  "justmysocks.net",
  "justmysocks6.com",
  "justmysocks5.net",
];
const RULE_CACHE_TTL_SECONDS = 43200; // 12 hours edge cache

const RULE_SOURCES = {
  "private-domain": {
    behavior: "domain",
    path: "geo/geosite/private.mrs",
  },
  "private-ip": {
    behavior: "ipcidr",
    path: "geo/geoip/private.mrs",
  },
  "ai-domain": {
    behavior: "domain",
    path: "geo/geosite/category-ai-!cn.mrs",
  },
  "apple-cn": {
    behavior: "domain",
    path: "geo/geosite/apple-cn.mrs",
  },
  "microsoft-cn": {
    behavior: "domain",
    path: "geo/geosite/microsoft@cn.mrs",
  },
  "steam-cn": {
    behavior: "domain",
    path: "geo/geosite/steam@cn.mrs",
  },
  "cn-domain": {
    behavior: "domain",
    path: "geo/geosite/cn.mrs",
  },
  "geolocation-not-cn": {
    behavior: "domain",
    path: "geo/geosite/geolocation-!cn.mrs",
  },
  "cn-ip": {
    behavior: "ipcidr",
    path: "geo/geoip/cn.mrs",
  },
};

export default {
  async fetch(request, env, ctx) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const url = new URL(request.url);
    const pathname = url.pathname.replace(/\/+$/, "") || "/";

    const expectedToken = (env.ACCESS_TOKEN || "").trim();
    if (!expectedToken) {
      return new Response("Worker misconfigured: missing ACCESS_TOKEN", {
        status: 500,
        headers: { "Content-Type": "text/plain; charset=utf-8" },
      });
    }

    const providedToken = (url.searchParams.get("token") || "").trim();
    if (!constantTimeEqual(providedToken, expectedToken)) {
      return new Response("Not Found", { status: 404 });
    }

    // Route 1: Proxied & edge-cached MetaCubeX `.mrs` rule-sets
    const ruleMatch = pathname.match(/^\/rules\/([a-z0-9-]+)\.mrs$/);
    if (ruleMatch) {
      return handleRuleRequest(request, ctx, url, ruleMatch[1]);
    }

    const jmsService = (env.JMS_SERVICE || "").trim();
    const jmsId = (env.JMS_ID || "").trim();
    if (!jmsService || !jmsId) {
      return new Response(
        "Worker misconfigured: missing JMS_SERVICE or JMS_ID",
        {
          status: 500,
          headers: { "Content-Type": "text/plain; charset=utf-8" },
        }
      );
    }

    // Route 2: Health & traffic JSON preview
    if (pathname === "/status") {
      return handleStatusRequest(env, jmsService, jmsId);
    }

    // Route 3: Subscription endpoint (`/sub` or `/`)
    if (pathname === "/sub" || pathname === "/") {
      return handleSubRequest(request, env, url, jmsService, jmsId, expectedToken);
    }

    return new Response("Not Found", { status: 404 });
  },
};

/**
 * Handles `/sub` requests across Mihomo/Clash, Stash/legacy Clash, and Base64 clients.
 */
async function handleSubRequest(request, env, url, jmsService, jmsId, token) {
  const target = resolveTarget(
    url.searchParams.get("target"),
    request.headers.get("User-Agent") || ""
  );
  const profileName = sanitizeProfileName(env.PROFILE_NAME || "JMS");
  const upstreamFormat = target === "base64" ? "base64" : "clash";

  const [subResult, bwResult] = await Promise.all([
    fetchJmsSubscription(env, jmsService, jmsId, upstreamFormat),
    fetchBandwidthInfo(env, jmsService, jmsId),
  ]);

  if (!subResult.ok) {
    return new Response(`Upstream JMS subscription error: ${subResult.error}`, {
      status: 502,
      headers: {
        "Content-Type": "text/plain; charset=utf-8",
        "Cache-Control": "no-store",
      },
    });
  }

  let body;
  let contentType;
  let fileExt;

  if (target === "base64") {
    body = subResult.body;
    contentType = "text/plain; charset=utf-8";
    fileExt = "txt";
  } else if (target === "clash-raw") {
    body = subResult.body;
    contentType = "text/yaml; charset=utf-8";
    fileExt = "yaml";
  } else {
    body = buildClashConfig(subResult.body, url, token, env);
    contentType = "text/yaml; charset=utf-8";
    fileExt = "yaml";
  }

  const headers = new Headers({
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "Profile-Update-Interval": "12",
    "Profile-Title": `base64:${toBase64Utf8(profileName)}`,
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(
      `${profileName}.${fileExt}`
    )}`,
  });

  if (bwResult.ok && bwResult.headerValue) {
    headers.set("Subscription-Userinfo", bwResult.headerValue);
  }

  return new Response(request.method === "HEAD" ? null : body, {
    status: 200,
    headers,
  });
}

/**
 * Handles `/status?token=...` to inspect bandwidth, reset date, and parsed nodes.
 */
async function handleStatusRequest(env, jmsService, jmsId) {
  const [subResult, bwResult] = await Promise.all([
    fetchJmsSubscription(env, jmsService, jmsId, "clash"),
    fetchBandwidthInfo(env, jmsService, jmsId),
  ]);

  const parsed = subResult.ok ? extractProxiesSection(subResult.body) : null;
  const nowSec = Math.floor(Date.now() / 1000);

  const report = {
    ok: subResult.ok && bwResult.ok,
    checked_at_utc: new Date().toISOString(),
    subscription: subResult.ok
      ? {
          ok: true,
          host: subResult.host,
          node_count: parsed ? parsed.proxies.length : 0,
          nodes: parsed
            ? parsed.proxies.map((p) => ({ name: p.name, type: p.type }))
            : [],
        }
      : { ok: false, error: subResult.error },
    bandwidth: bwResult.ok
      ? {
          ok: true,
          host: bwResult.host,
          used_gb: round2(bwResult.used / 1e9),
          remaining_gb: round2(Math.max(0, bwResult.total - bwResult.used) / 1e9),
          total_gb: round2(bwResult.total / 1e9),
          used_percent: round2((bwResult.used / bwResult.total) * 100),
          reset_day_la: bwResult.resetDay,
          next_reset_utc: bwResult.expire
            ? new Date(bwResult.expire * 1000).toISOString()
            : null,
          next_reset_beijing: bwResult.expire
            ? formatInTimeZone(new Date(bwResult.expire * 1000), "Asia/Shanghai")
            : null,
          days_until_reset: bwResult.expire
            ? round2((bwResult.expire - nowSec) / 86400)
            : null,
          subscription_userinfo_header: bwResult.headerValue,
        }
      : { ok: false, error: bwResult.error },
  };

  return new Response(JSON.stringify(report, null, 2), {
    status: 200,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

/**
 * Proxies strictly whitelisted MetaCubeX `.mrs` binary rule-sets with Cloudflare edge cache.
 */
async function handleRuleRequest(request, ctx, url, ruleKey) {
  if (!Object.prototype.hasOwnProperty.call(RULE_SOURCES, ruleKey)) {
    return new Response("Not Found", { status: 404 });
  }

  const ruleSpec = RULE_SOURCES[ruleKey];
  const cache = caches.default;
  const cacheKey = new Request(`${url.origin}/rules/${ruleKey}.mrs`, {
    method: "GET",
  });

  try {
    const cached = await cache.match(cacheKey);
    if (cached) {
      if (request.method === "HEAD") {
        return new Response(null, { status: cached.status, headers: cached.headers });
      }
      return cached;
    }
  } catch {
    // Ignore cache lookup failures in restricted preview runtimes
  }

  const upstreamUrls = [
    `https://raw.githubusercontent.com/MetaCubeX/meta-rules-dat/meta/${ruleSpec.path}`,
    `https://cdn.jsdelivr.net/gh/MetaCubeX/meta-rules-dat@meta/${ruleSpec.path}`,
  ];

  let lastError = "Unknown error";
  for (const upstreamUrl of upstreamUrls) {
    try {
      const resp = await fetchWithTimeout(
        upstreamUrl,
        {
          headers: { "User-Agent": "mihomo/1.19" },
          cf: { cacheTtl: RULE_CACHE_TTL_SECONDS, cacheEverything: true },
        },
        8000
      );
      if (!resp.ok) {
        lastError = `HTTP ${resp.status} from ${upstreamUrl}`;
        continue;
      }
      const bytes = await resp.arrayBuffer();
      if (bytes.byteLength === 0) {
        lastError = `Empty response from ${upstreamUrl}`;
        continue;
      }

      const headers = new Headers({
        "Content-Type": "application/octet-stream",
        "Cache-Control": `public, max-age=${RULE_CACHE_TTL_SECONDS}`,
        "X-Rule-Source": ruleSpec.path,
      });

      const responseToCache = new Response(bytes, { status: 200, headers });
      if (ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(cache.put(cacheKey, responseToCache.clone()).catch(() => {}));
      }

      if (request.method === "HEAD") {
        return new Response(null, { status: 200, headers });
      }
      return responseToCache;
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
    }
  }

  return new Response(`Failed to fetch rule-set ${ruleKey}: ${lastError}`, {
    status: 502,
    headers: { "Content-Type": "text/plain; charset=utf-8" },
  });
}

/**
 * Fetches JMS upstream subscription with mirror fallback.
 */
async function fetchJmsSubscription(env, jmsService, jmsId, upstreamFormat) {
  const hosts = buildHostList(env.JMS_SUB_HOST, DEFAULT_SUB_HOSTS);
  const params = new URLSearchParams({
    service: jmsService,
    id: jmsId,
  });
  if (upstreamFormat === "clash") {
    params.set("format", "clash");
  }

  let lastError = "No subscription host succeeded";
  for (const host of hosts) {
    const upstreamUrl = `https://${host}/members/getsub.php?${params.toString()}`;
    try {
      const resp = await fetchWithTimeout(
        upstreamUrl,
        {
          headers: {
            "User-Agent":
              upstreamFormat === "base64"
                ? "Shadowrocket/2456 CFNetwork/1498.700.2 Darwin/23.6.0"
                : "clash-verge/v2.0.0 mihomo",
          },
        },
        8000
      );
      if (!resp.ok) {
        lastError = `HTTP ${resp.status} from ${host}`;
        continue;
      }
      const text = await resp.text();
      if (!text || !text.trim()) {
        lastError = `Empty response from ${host}`;
        continue;
      }
      return { ok: true, host, body: text };
    } catch (err) {
      lastError = `${host}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  return { ok: false, error: lastError };
}

/**
 * Fetches JMS bandwidth usage from `getbwcounter.php` with mirror fallback & timeout.
 */
async function fetchBandwidthInfo(env, jmsService, jmsId) {
  const hosts = buildHostList(env.JMS_BW_HOST, DEFAULT_BW_HOSTS);
  const disableExpire = String(env.DISABLE_EXPIRE || "").trim().toLowerCase() === "true";

  const params = new URLSearchParams({
    service: jmsService,
    id: jmsId,
  });

  let lastError = "No bandwidth host succeeded";
  for (const host of hosts) {
    const bwUrl = `https://${host}/members/getbwcounter.php?${params.toString()}`;
    try {
      const resp = await fetchWithTimeout(
        bwUrl,
        { headers: { Accept: "application/json" } },
        4500
      );
      if (!resp.ok) {
        lastError = `HTTP ${resp.status} from ${host}`;
        continue;
      }
      const data = await resp.json();
      const total = Number(data?.monthly_bw_limit_b);
      const used = Number(data?.bw_counter_b);
      const resetDay = Number(data?.bw_reset_day_of_month);

      if (!Number.isFinite(total) || total <= 0 || !Number.isFinite(used) || used < 0) {
        lastError = `Unexpected payload from ${host}`;
        continue;
      }

      const safeUsed = Math.round(used);
      const safeTotal = Math.round(total);
      const expire = disableExpire ? null : computeNextResetUnix(resetDay, new Date());

      const parts = [
        `upload=0`,
        `download=${safeUsed}`,
        `total=${safeTotal}`,
      ];
      if (expire !== null) {
        parts.push(`expire=${expire}`);
      }

      return {
        ok: true,
        host,
        used: safeUsed,
        total: safeTotal,
        resetDay: Number.isInteger(resetDay) ? resetDay : null,
        expire,
        headerValue: parts.join("; "),
      };
    } catch (err) {
      lastError = `${host}: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  return { ok: false, error: lastError };
}

/**
 * Rebuilds JMS native Clash YAML with clean proxy-groups, proxied `.mrs` rule-providers,
 * and split routing rules while keeping DNS/TUN omitted so client local settings stay intact.
 */
function buildClashConfig(rawYaml, requestUrl, token, env) {
  const extracted = extractProxiesSection(rawYaml);
  if (!extracted || extracted.proxies.length === 0) {
    return rawYaml;
  }

  // Prioritize VLESS nodes (e.g. VLESS Reality) first for Fallback & AI fixed lock
  const vlessNames = extracted.proxies
    .filter((p) => p.type === "vless")
    .map((p) => p.name);
  const otherNames = extracted.proxies
    .filter((p) => p.type !== "vless")
    .map((p) => p.name);
  const orderedNames = [...vlessNames, ...otherNames];

  const encodedToken = encodeURIComponent(token);
  const origin = requestUrl.origin;
  const hostname = requestUrl.hostname;
  const isCustomDomain =
    hostname &&
    !hostname.endsWith(".workers.dev") &&
    hostname !== "localhost" &&
    hostname !== "127.0.0.1";

  const customDirectDomains = parseDomainList(env.CUSTOM_DIRECT);
  const customProxyDomains = parseDomainList(env.CUSTOM_PROXY);

  const lines = [];

  lines.push("# Generated by jms-sub-converter (Cloudflare Workers)");
  lines.push("mixed-port: 7890");
  lines.push("allow-lan: false");
  lines.push("mode: rule");
  lines.push("log-level: info");
  lines.push("ipv6: false");
  lines.push("unified-delay: true");
  lines.push("tcp-concurrent: true");
  lines.push("");

  // Preserve upstream `proxies:` block verbatim for forward protocol compatibility
  lines.push(extracted.rawBlock);
  lines.push("");

  // Proxy Groups
  lines.push("proxy-groups:");
  lines.push('  - name: "JMS"');
  lines.push("    type: select");
  lines.push("    proxies:");
  lines.push('      - "JMS Fallback"');
  lines.push('      - "JMS Auto"');
  for (const name of orderedNames) {
    lines.push(`      - ${yamlQuote(name)}`);
  }
  lines.push('      - "DIRECT"');
  lines.push("");

  lines.push('  - name: "AI 专用"');
  lines.push("    type: select");
  lines.push("    proxies:");
  for (const name of orderedNames) {
    lines.push(`      - ${yamlQuote(name)}`);
  }
  lines.push('      - "JMS"');
  lines.push("");

  lines.push('  - name: "下载直连"');
  lines.push("    type: select");
  lines.push("    proxies:");
  lines.push('      - "DIRECT"');
  lines.push('      - "JMS"');
  for (const name of orderedNames) {
    lines.push(`      - ${yamlQuote(name)}`);
  }
  lines.push("");

  lines.push('  - name: "JMS Fallback"');
  lines.push("    type: fallback");
  lines.push("    proxies:");
  for (const name of orderedNames) {
    lines.push(`      - ${yamlQuote(name)}`);
  }
  lines.push('    url: "https://www.gstatic.com/generate_204"');
  lines.push("    interval: 180");
  lines.push("    timeout: 5000");
  lines.push("    lazy: true");
  lines.push("");

  lines.push('  - name: "JMS Auto"');
  lines.push("    type: url-test");
  lines.push("    proxies:");
  for (const name of orderedNames) {
    lines.push(`      - ${yamlQuote(name)}`);
  }
  lines.push('    url: "https://www.gstatic.com/generate_204"');
  lines.push("    interval: 300");
  lines.push("    tolerance: 50");
  lines.push("    lazy: true");
  lines.push("");

  // Rule Providers (proxied via this Worker + Cloudflare edge cache)
  // Custom domain -> DIRECT (zero proxy traffic); *.workers.dev -> via JMS
  lines.push("rule-providers:");
  for (const [key, spec] of Object.entries(RULE_SOURCES)) {
    lines.push(`  ${key}:`);
    lines.push("    type: http");
    lines.push(`    behavior: ${spec.behavior}`);
    lines.push("    format: mrs");
    lines.push(`    proxy: ${isCustomDomain ? "DIRECT" : '"JMS"'}`);
    lines.push(`    url: ${yamlQuote(`${origin}/rules/${key}.mrs?token=${encodedToken}`)}`);
    lines.push(`    path: ./rules/${key}.mrs`);
    lines.push("    interval: 86400");
  }
  lines.push("");

  // Routing Rules
  lines.push("rules:");
  if (isCustomDomain) {
    lines.push(`  - ${yamlQuote(`DOMAIN,${hostname},DIRECT`)}`);
  }

  // Private / LAN addresses
  lines.push('  - "RULE-SET,private-domain,DIRECT"');
  lines.push('  - "RULE-SET,private-ip,DIRECT,no-resolve"');

  // Optional user-defined custom rules via env vars
  for (const domain of customDirectDomains) {
    lines.push(`  - ${yamlQuote(`DOMAIN-SUFFIX,${domain},DIRECT`)}`);
  }
  for (const domain of customProxyDomains) {
    lines.push(`  - ${yamlQuote(`DOMAIN-SUFFIX,${domain},JMS`)}`);
  }

  // AI services -> AI 专用 (locked single node by default to prevent IP-hop risk control)
  lines.push('  - "DOMAIN-SUFFIX,gemini.google.com,AI 专用"');
  lines.push('  - "DOMAIN-SUFFIX,aistudio.google.com,AI 专用"');
  lines.push('  - "DOMAIN-SUFFIX,generativelanguage.googleapis.com,AI 专用"');
  lines.push('  - "DOMAIN-SUFFIX,aisandbox-pa.googleapis.com,AI 专用"');
  lines.push('  - "DOMAIN-SUFFIX,openai.com,AI 专用"');
  lines.push('  - "DOMAIN-SUFFIX,chatgpt.com,AI 专用"');
  lines.push('  - "DOMAIN-SUFFIX,claude.ai,AI 专用"');
  lines.push('  - "DOMAIN-SUFFIX,anthropic.com,AI 专用"');
  lines.push('  - "RULE-SET,ai-domain,AI 专用"');

  // Apple / Microsoft / Steam CN download CDNs -> 下载直连 (DIRECT by default)
  lines.push('  - "RULE-SET,apple-cn,下载直连"');
  lines.push('  - "RULE-SET,microsoft-cn,下载直连"');
  lines.push('  - "RULE-SET,steam-cn,下载直连"');

  // Domestic domains -> DIRECT
  lines.push('  - "RULE-SET,cn-domain,DIRECT"');

  // Known non-CN domains -> JMS (avoids unnecessary local DNS lookups at cn-ip)
  lines.push('  - "RULE-SET,geolocation-not-cn,JMS"');

  // Unlisted domestic IPs -> DIRECT (intentionally without no-resolve)
  lines.push('  - "RULE-SET,cn-ip,DIRECT"');

  // Catch-all -> JMS
  lines.push('  - "MATCH,JMS"');
  lines.push("");

  return lines.join("\n");
}

/**
 * Extracts the raw `proxies:` YAML block and parses each proxy's `name` and `type`.
 */
export function extractProxiesSection(rawYaml) {
  const normalized = rawYaml.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const allLines = normalized.split("\n");

  const startIdx = allLines.findIndex((line) => /^proxies:\s*(?:#.*)?$/.test(line));
  if (startIdx === -1) return null;

  let endIdx = allLines.length;
  for (let i = startIdx + 1; i < allLines.length; i++) {
    if (/^[A-Za-z0-9_-]+\s*:/.test(allLines[i])) {
      endIdx = i;
      break;
    }
  }

  const blockLines = allLines.slice(startIdx, endIdx);
  while (blockLines.length > 1 && blockLines[blockLines.length - 1].trim() === "") {
    blockLines.pop();
  }

  const itemLines = blockLines.slice(1);
  let baseIndent = null;
  const chunks = [];
  let current = null;

  for (const line of itemLines) {
    if (line.trim() === "" || line.trim().startsWith("#")) {
      if (current) current.push(line);
      continue;
    }
    const dashMatch = line.match(/^(\s*)-\s+/);
    if (dashMatch) {
      const indent = dashMatch[1].length;
      if (baseIndent === null) {
        baseIndent = indent;
      }
      if (indent === baseIndent) {
        if (current) chunks.push(current);
        current = [line];
        continue;
      }
    }
    if (current) current.push(line);
  }
  if (current) chunks.push(current);

  const proxies = [];
  for (const chunk of chunks) {
    let name = null;
    let type = "";

    const firstLine = chunk[0].trim();
    if (/^-\s*\{/.test(firstLine)) {
      const nameMatch = firstLine.match(/\bname\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^,}]+)/);
      const typeMatch = firstLine.match(/\btype\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^,}\s]+)/);
      if (nameMatch) name = unquoteYamlScalar(nameMatch[1]);
      if (typeMatch) type = unquoteYamlScalar(typeMatch[1]).toLowerCase();
    } else {
      const dashPrefix = chunk[0].match(/^(\s*-\s+)/);
      const keyIndent = dashPrefix ? dashPrefix[1].length : 2;
      for (let i = 0; i < chunk.length; i++) {
        const line = chunk[i];
        let kvPart = null;
        if (i === 0 && dashPrefix) {
          kvPart = line.slice(dashPrefix[1].length);
        } else {
          const leading = line.match(/^(\s*)/)[1].length;
          if (leading === keyIndent) {
            kvPart = line.slice(keyIndent);
          }
        }
        if (kvPart === null) continue;

        const nameMatch = kvPart.match(/^name\s*:\s*(.+)$/);
        if (nameMatch && name === null) {
          name = unquoteYamlScalar(nameMatch[1]);
        }
        const typeMatch = kvPart.match(/^type\s*:\s*(.+)$/);
        if (typeMatch && !type) {
          type = unquoteYamlScalar(typeMatch[1]).toLowerCase();
        }
      }
    }

    if (name) {
      proxies.push({ name, type: type || "unknown" });
    }
  }

  return {
    rawBlock: blockLines.join("\n"),
    proxies,
  };
}

/**
 * Computes the next monthly reset Unix timestamp (seconds) in America/Los_Angeles timezone.
 */
export function computeNextResetUnix(resetDay, now = new Date()) {
  if (!Number.isInteger(resetDay) || resetDay < 1 || resetDay > 31) {
    return null;
  }

  const laNow = getTimeZoneParts(now, "America/Los_Angeles");
  const thisMonthMaxDay = daysInMonth(laNow.year, laNow.month);
  const thisMonthResetDay = Math.min(resetDay, thisMonthMaxDay);

  let targetYear = laNow.year;
  let targetMonth = laNow.month;
  let targetDay = thisMonthResetDay;

  if (laNow.day >= thisMonthResetDay) {
    if (targetMonth === 12) {
      targetYear += 1;
      targetMonth = 1;
    } else {
      targetMonth += 1;
    }
    targetDay = Math.min(resetDay, daysInMonth(targetYear, targetMonth));
  }

  const naiveUtcMs = Date.UTC(targetYear, targetMonth - 1, targetDay, 0, 0, 0);
  let utcMs = naiveUtcMs + 8 * 3600 * 1000;

  for (let i = 0; i < 2; i++) {
    const p = getTimeZoneParts(new Date(utcMs), "America/Los_Angeles");
    const observedAsUtcMs = Date.UTC(
      p.year,
      p.month - 1,
      p.day,
      p.hour,
      p.minute,
      p.second
    );
    const offsetMs = utcMs - observedAsUtcMs;
    utcMs = naiveUtcMs + offsetMs;
  }

  return Math.floor(utcMs / 1000);
}

/**
 * Determines output format from explicit `?target=` parameter or User-Agent header.
 * Returns `"clash"`, `"clash-raw"`, or `"base64"`.
 */
export function resolveTarget(targetParam, userAgent) {
  const explicit = (targetParam || "").trim().toLowerCase();
  if (["base64", "raw", "sr", "shadowrocket", "v2ray", "v2rayn", "v2rayng"].includes(explicit)) {
    return "base64";
  }
  if (["clash-raw", "stash", "clash-lite"].includes(explicit)) {
    return "clash-raw";
  }
  if (["clash", "mihomo", "flclash", "meta", "verge"].includes(explicit)) {
    return "clash";
  }

  const ua = userAgent || "";
  if (/shadowrocket|v2rayn|v2rayng|nekobox|nekoray|hiddify|karing|v2box|streisand|foxray|shadowsocks|ssr/i.test(ua)) {
    return "base64";
  }
  if (/stash/i.test(ua)) {
    return "clash-raw";
  }
  return "clash";
}

function buildHostList(preferredRaw, defaults) {
  const hosts = [];
  const preferred = normalizeHost(preferredRaw);
  if (preferred) hosts.push(preferred);
  for (const h of defaults) {
    if (!hosts.includes(h)) hosts.push(h);
  }
  return hosts;
}

function parseDomainList(raw) {
  if (!raw) return [];
  return String(raw)
    .split(/[,;\s]+/)
    .map((s) => s.trim().replace(/^\.+/, ""))
    .filter((s) => s && /^[a-zA-Z0-9.-]+$/.test(s));
}

function getTimeZoneParts(date, timeZone) {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  });
  const map = {};
  for (const part of formatter.formatToParts(date)) {
    if (part.type !== "literal") {
      map[part.type] = Number(part.value);
    }
  }
  return {
    year: map.year,
    month: map.month,
    day: map.day,
    hour: map.hour === 24 ? 0 : map.hour,
    minute: map.minute,
    second: map.second,
  };
}

function formatInTimeZone(date, timeZone) {
  const p = getTimeZoneParts(date, timeZone);
  const pad = (n) => String(n).padStart(2, "0");
  return `${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}:${pad(p.second)}`;
}

function daysInMonth(year, month) {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    const inner = trimmed.slice(1, -1);
    return trimmed.startsWith('"')
      ? inner.replace(/\\"/g, '"').replace(/\\\\/g, "\\")
      : inner.replace(/''/g, "'");
  }
  return trimmed.replace(/\s+#.*$/, "").trim();
}

function yamlQuote(str) {
  return JSON.stringify(String(str));
}

function normalizeHost(raw) {
  if (!raw) return "";
  return String(raw)
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/.*$/, "")
    .trim();
}

function sanitizeProfileName(raw) {
  const cleaned = String(raw || "JMS").replace(/[\r\n"\\/]/g, "").trim();
  return cleaned || "JMS";
}

function toBase64Utf8(str) {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  for (const b of bytes) {
    binary += String.fromCharCode(b);
  }
  return btoa(binary);
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function constantTimeEqual(a, b) {
  const enc = new TextEncoder();
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);
  const maxLen = Math.max(aBytes.length, bBytes.length);
  let diff = aBytes.length ^ bBytes.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (aBytes[i] || 0) ^ (bBytes[i] || 0);
  }
  return diff === 0;
}

async function fetchWithTimeout(resource, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(resource, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}
