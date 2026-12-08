import { brokerModel } from "../models/brokerModel.js";
import { DOMAIN_RECHECK_INTERVAL_MS } from "../config/billing.js";
import {
  getCustomDomain,
  unwrapCustomDomain,
  verifyCustomDomain,
} from "./renderClient.js";
import {
  attachDomainOnRender,
  isRenderDomainReady,
  wwwHostname,
} from "./domainProvisioning.js";
import { externalHttpSignal, isHttpTimeoutError } from "../utils/httpTimeout.js";

/**
 * GET https://{domain}/api/health. A JSON `{ status: "ok" }` proves DNS
 * reaches this app and a valid certificate is served for the name — fetch
 * rejects on a missing or mismatched certificate.
 *
 * @param {string} domain
 * @returns {Promise<{ ok: boolean, error: string|null }>}
 */
export async function checkDomainHttps(domain) {
  const url = `https://${domain}/api/health`;
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json" },
      redirect: "manual",
      signal: externalHttpSignal(),
    });
    if (!res.ok) {
      return { ok: false, error: `${url} answered ${res.status}` };
    }
    const body = await res.json().catch(() => null);
    if (body?.status !== "ok") {
      return { ok: false, error: `${url} did not answer as this app` };
    }
    return { ok: true, error: null };
  } catch (err) {
    const reason = isHttpTimeoutError(err)
      ? "timed out"
      : err?.cause?.code || err?.message || String(err);
    return { ok: false, error: `${url} unreachable over HTTPS (${reason})` };
  }
}

/**
 * Render's view of one hostname on our service. 404 = not attached.
 *
 * @returns {Promise<{ attached: boolean, ready: boolean, id: string|null }>}
 */
async function readRenderHost(idOrName) {
  try {
    const payload = await getCustomDomain(idOrName);
    const id = unwrapCustomDomain(payload)?.id ?? null;
    return { attached: true, ready: isRenderDomainReady(payload), id };
  } catch (err) {
    if (err?.status === 404) return { attached: false, ready: false, id: null };
    throw err;
  }
}

/** By hostname, not render_domain_id: a domain re-added by hand gets a new id. */
async function readRenderStatus(domain) {
  const [apex, www] = await Promise.all([
    readRenderHost(domain),
    readRenderHost(wwwHostname(domain)),
  ]);
  return { apex, www };
}

/**
 * Re-check one broker's custom domain and mark it active when:
 *   - Render reports apex AND www verified, and
 *   - https://{domain}/api/health answers as this app.
 *
 * Writes only on success (domain_status → active), so a needs_review row
 * keeps its original error for the admin. Never touches name.com.
 *
 * @param {object} broker  needs id, custom_domain, domain_status, render_domain_id
 * @param {{ attachIfMissing?: boolean }} [options]
 *   attachIfMissing: attach apex + www on Render when either is missing
 *   (already-added counts as success). Admin re-check only.
 * @returns {Promise<{ broker: object, active: boolean, reason: string|null, renderVerified: boolean }>}
 */
export async function recheckBrokerDomain(
  broker,
  { attachIfMissing = false } = {},
) {
  const domain = String(broker?.custom_domain ?? "")
    .trim()
    .toLowerCase();
  if (!domain) {
    return {
      broker,
      active: false,
      reason: "Broker has no custom domain",
      renderVerified: false,
    };
  }

  let render = await readRenderStatus(domain);
  if (attachIfMissing && (!render.apex.attached || !render.www.attached)) {
    await attachDomainOnRender(
      broker.id,
      domain,
      `[domain-recheck] broker=${broker.id} domain=${domain}`,
    );
    render = await readRenderStatus(domain);
  }

  const problems = [];
  for (const [host, state] of [
    [domain, render.apex],
    [wwwHostname(domain), render.www],
  ]) {
    if (!state.attached) problems.push(`${host} is not attached on Render`);
    else if (!state.ready) problems.push(`${host} is not verified on Render`);
  }

  const renderVerified = render.apex.ready && render.www.ready;

  if (render.apex.ready) {
    const https = await checkDomainHttps(domain);
    if (!https.ok) problems.push(https.error);
  }

  if (problems.length === 0) {
    const updated = await brokerModel.update(broker.id, {
      domain_status: "active",
      domain_last_error: null,
      domain_dns_attempts: 0,
      domain_verify_attempts: 0,
      ...(broker.domain_provisioned_at
        ? {}
        : { domain_provisioned_at: new Date().toISOString() }),
      ...(render.apex.id && String(render.apex.id) !== broker.render_domain_id
        ? { render_domain_id: String(render.apex.id) }
        : {}),
    });
    console.log(
      `[domain-recheck] broker=${broker.id} domain=${domain} verified on Render + HTTPS → active`,
    );
    return { broker: updated, active: true, reason: null, renderVerified };
  }

  // Nudge Render while we wait; DNS may have just been fixed.
  for (const [target, state] of [
    [render.apex.id || domain, render.apex],
    [render.www.id || wwwHostname(domain), render.www],
  ]) {
    if (!state.attached || state.ready) continue;
    try {
      await verifyCustomDomain(target);
    } catch {
      /* best-effort — next re-check reads the result */
    }
  }

  return {
    broker,
    active: false,
    reason: problems.join("; "),
    renderVerified,
  };
}

/**
 * Sweep brokers parked on needs_review / failed and promote any whose domain
 * now works end to end. Leaves the rest untouched for an admin.
 *
 * @returns {{ activated: number, stillFailing: number }}
 */
export async function runDomainRecheck() {
  const candidates = await brokerModel.findForDomainRecheck();
  let activated = 0;
  let stillFailing = 0;

  for (const broker of candidates) {
    try {
      const result = await recheckBrokerDomain(broker);
      if (result.active) activated += 1;
      else stillFailing += 1;
    } catch (err) {
      stillFailing += 1;
      console.error(
        `[domain-recheck] broker=${broker.id} domain=${broker.custom_domain} re-check failed:`,
        err,
      );
    }
  }

  if (activated > 0) {
    console.log(
      `[domain-recheck] activated=${activated} stillFailing=${stillFailing}`,
    );
  }

  return { activated, stillFailing };
}

/** Start the periodic sweep. Runs once immediately, then on the configured interval. */
export function startDomainRecheck() {
  const tick = () => {
    runDomainRecheck().catch((err) => {
      console.error("[domain-recheck] sweep failed:", err);
    });
  };

  tick();
  const handle = setInterval(tick, DOMAIN_RECHECK_INTERVAL_MS);
  // Don't keep the process alive solely for the monitor during tests / short runs.
  if (typeof handle.unref === "function") handle.unref();
  return handle;
}
