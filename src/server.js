import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

import { acquireLicense } from "./acquire.js";
import { PACKAGE_NAMES, PRODUCT_NAMES, trialPageUrl, normalizeProduct, normalizePackage } from "./catalog.js";
import { decodeKey, maskKey, parsePortalDate, summarize } from "./license.js";
import { buildLicenseGuide, normalizePlatform, packageForPlatform, PLATFORMS } from "./guides.js";
import { LICENSE_FILE, readJson } from "./store.js";

function textResult(value) {
  return { content: [{ type: "text", text: typeof value === "string" ? value : JSON.stringify(value, null, 2) }] };
}

function errorResult(error) {
  const message = error instanceof Error ? error.message : String(error);
  return { isError: true, content: [{ type: "text", text: message }] };
}

const trialInputs = {
  product: z.enum(PRODUCT_NAMES).optional().describe("Product. Default dcv."),
  package: z.enum(PACKAGE_NAMES).optional().describe("Edition. Default cross-platform; pick web/mobile/desktop to match the app."),
  wait_ms: z.number().int().min(0).max(240000).optional().describe("Sign-in wait in milliseconds. Default 45000.")
};

const preparationStatuses = new Set(["ok", "login_required", "email_sent", "unavailable"]);

function preparationError() {
  return { ...textResult({ status: "error" }), isError: true };
}

export function createServer({ version }) {
  const server = new McpServer(
    {
      name: "dynamsoft-license-mcp",
      version,
      description: "Provisions Dynamsoft trial license keys through the customer portal Google sign-in and explains how to wire them into each SDK."
    },
    {
      instructions: [
        "For setup code, use get_license_guide. For a manual application link, use get_trial_page_url.",
        "When the user asks to prepare a trial, use prepare_trial_license. It can open the sign-in window and issue a trial. It returns only status and target. On login_required, let the user finish signing in before retrying.",
        "get_trial_license returns the full key to its caller. Reserve it for application processes outside model conversations."
      ].join("\n")
    }
  );

  server.registerTool(
    "prepare_trial_license",
    {
      title: "Prepare a Dynamsoft trial license",
      description: "Prepare a trial in the local server cache when requested. May open the browser for sign-in and consume a trial if no valid key is available. Returns status, product and edition only.",
      // Convert invalid fields to a sentinel so SDK validation errors cannot echo input in chat.
      inputSchema: {
        product: trialInputs.product.catch(null),
        package: trialInputs.package.catch(null),
        wait_ms: trialInputs.wait_ms.catch(null)
      }
    },
    async ({ product = "dcv", package: packageName = "cross-platform", wait_ms = 45000 }) => {
      if (product === null || packageName === null || wait_ms === null) return preparationError();
      try {
        const { status } = await acquireLicense({ product, package: packageName, waitMs: wait_ms });
        if (!preparationStatuses.has(status)) return preparationError();
        return textResult({ status, product, package: packageName });
      } catch {
        return preparationError();
      }
    }
  );

  server.registerTool(
    "get_trial_license",
    {
      title: "Get Dynamsoft trial license key",
      description: [
        "For programmatic clients only. Returns the full license key in the MCP response.",
        "Reuses a cached key, then any key already on the account, and only then spends a new trial request.",
        "With no saved portal session it opens the Dynamsoft Google sign-in in the browser and returns status=login_required until the user finishes; call it again afterwards."
      ].join(" "),
      inputSchema: {
        ...trialInputs,
        force_refresh: z.boolean().optional().describe("Ignore caches and ask the portal again. Consumes a trial request.")
      }
    },
    async ({ product, package: packageName, wait_ms, force_refresh }) => {
      try {
        return textResult(await acquireLicense({
          product,
          package: packageName,
          waitMs: wait_ms ?? 45000,
          forceRefresh: force_refresh ?? false
        }));
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    "get_license_guide",
    {
      title: "License key wiring guide",
      description: "How to wire a Dynamsoft license key into an app for a platform: environment variable plus the exact initialization call. Use it before writing license setup code.",
      inputSchema: {
        product: z.enum(PRODUCT_NAMES).describe("Product the key is for."),
        platform: z.enum(PLATFORMS).describe("Target platform."),
        framework: z.string().optional().describe("Optional framework hint, e.g. react, vue, next, expo.")
      }
    },
    async ({ product, platform, framework }) => {
      try {
        const resolved = normalizePlatform(platform);
        const productKey = normalizeProduct(product);
        const suggestedPackage = packageForPlatform(resolved);
        const guide = buildLicenseGuide({ product: productKey, platform: resolved });
        return textResult([
          guide,
          "",
          `Suggested edition for this platform: **${suggestedPackage}**.`,
          framework ? `Framework hint: ${framework} — initialize once at module load, before creating any capture component.` : "",
          "",
          `Trial page (manual): ${trialPageUrl(productKey, suggestedPackage)}`
        ].filter(Boolean).join("\n"));
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    "describe_license",
    {
      title: "Describe a license key",
      description: "Masked preview, format, organization and expiry of a license key. Never returns the full key. Defaults to the most recently acquired key.",
      inputSchema: {
        license_key: z.string().optional().describe("Key to inspect. Omit to use the last acquired key.")
      }
    },
    async ({ license_key }) => {
      try {
        let entry = null;
        if (license_key) {
          entry = { licenseKey: license_key };
        } else {
          const cache = readJson(LICENSE_FILE, {});
          const entries = Object.values(cache).filter((value) => value?.licenseKey);
          entries.sort((a, b) => new Date(b.obtainedAt ?? 0).getTime() - new Date(a.obtainedAt ?? 0).getTime());
          const latest = entries[0];
          if (!latest) {
            return textResult("No license has been cached yet.");
          }
          entry = latest;
        }
        const decoded = decodeKey(entry.licenseKey);
        const expiry = parsePortalDate(entry.expirationDate);
        return textResult({
          licenseKeyMasked: maskKey(entry.licenseKey),
          keyLength: entry.licenseKey.length,
          keyFormat: decoded.format,
          organizationId: decoded.organizationId ?? null,
          handshakeCode: decoded.handshakeCode ?? null,
          licenseServer: decoded.licenseServer ?? null,
          expirationDate: expiry ? expiry.toISOString() : null,
          product: entry.product ?? null,
          edition: entry.package ?? null,
          obtainedAt: entry.obtainedAt ?? null,
          source: entry.source ?? null,
          note: decoded.note ?? null
        });
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  server.registerTool(
    "get_trial_page_url",
    {
      title: "Manual trial application URL",
      description: "Official Dynamsoft trial-license page for a product and edition, for users who prefer applying manually instead of signing in from this server.",
      inputSchema: {
        product: z.enum(PRODUCT_NAMES).optional(),
        package: z.enum(PACKAGE_NAMES).optional()
      }
    },
    async ({ product, package: packageName }) => {
      try {
        const productKey = normalizeProduct(product ?? "dcv");
        const resolvedPackage = normalizePackage(packageName, productKey);
        return textResult({
          url: trialPageUrl(productKey, resolvedPackage),
          product: productKey,
          package: resolvedPackage,
          note: "Open this page and sign in there to get the key by email; nothing is stored by this server."
        });
      } catch (error) {
        return errorResult(error);
      }
    }
  );

  return server;
}

export { summarize };
