"use client";

import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { authenticatedFetch } from "@/app/lib/auth/client";
import { useMessages } from "@/app/lib/i18n/context";
import type { Messages } from "@/app/lib/i18n/messages";
import { CheckIcon, CopyIcon, KeyResetIcon, LoadingIcon, TerminalIcon, TrashIcon } from "./ActionIcons";
import IconTooltip from "./IconTooltip";

type Server = {
  id: string;
  name: string;
  host: string;
  port: number;
  sshUser: string;
  publicKey: string | null;
  hostKey: string | null;
};
type Configuration = {
  serverId: string;
  appName: string;
  domain: string;
  version: number;
  environment: { name: string; value: string; source?: string }[];
};
type Variable = Configuration["environment"][number] & { id: number };
type ServerCheck =
  | { status: "host_unverified" | "host_changed"; fingerprint: string; trustedFingerprint?: string }
  | { status: "connected"; fingerprint: string; dokku: "ready" | "not_installed" | "unavailable" | "docker_unavailable" | "unknown" }
  | { status: "auth_failed" | "unreachable" | "unsafe_target" | "timeout" | "configuration_changed" };

const inputClass = "mt-1 w-full rounded-md border border-[#b6b8ac] bg-white px-3 py-2 text-sm text-[var(--brand-ink)] focus:border-[var(--brand-purple)] disabled:bg-neutral-100";
const buttonClass = "rounded-md border border-[#b6b8ac] bg-white px-3 py-2 text-sm font-medium hover:bg-[#eceee3] disabled:cursor-not-allowed disabled:opacity-50";
const iconButtonClass = "inline-flex h-11 w-11 items-center justify-center rounded-md border border-[#b6b8ac] bg-white text-[var(--brand-ink)] hover:bg-[#eceee3] disabled:cursor-not-allowed disabled:opacity-50";
const deleteIconButtonClass = "inline-flex h-11 w-11 items-center justify-center rounded-md border border-[#e8c9c5] bg-white text-[#a34a42] hover:bg-red-50 disabled:cursor-not-allowed disabled:opacity-50";
const serversUrl = "/api/v1/deployment/servers";

class RequestError extends Error {}

async function checkResponse(response: Response, d: Messages["deployment"]) {
  if (response.ok) return response;
  const body = await response.json().catch(() => null);
  const code: unknown = body?.error?.code;
  const errors: Record<string, string> = {
    INVALID_DEPLOYMENT_INPUT: response.status === 409 ? d.staleSettings : d.invalidInput,
    KEYPAIR_STALE: d.resetKeysConflict,
    KEYPAIR_INVALID: d.invalidKeys,
    KEYPAIR_RESET_UNAVAILABLE: d.resetUnavailable,
    SSH_CHECK_RATE_LIMITED: d.sshCheckRateLimit,
    SERVER_EXISTS: d.serverExists,
    SERVER_IN_USE: d.serverInUse,
    SERVER_NOT_FOUND: d.resourceNotFound,
    WORKSPACE_NOT_FOUND: d.resourceNotFound,
    DEPLOYMENT_CONFLICT: d.deploymentConflict,
    DEPLOYMENT_UNAVAILABLE: d.serviceUnavailable,
    UNAUTHENTICATED: d.authRequired,
    INVALID_ORIGIN: d.authRequired,
  };
  const message = (typeof code === "string" ? errors[code] : undefined) ?? (response.status === 429 ? d.serverLimit : undefined);
  throw new RequestError(message ?? d.requestFailed({ status: String(response.status) }));
}

function errorMessage(error: unknown, fallback: string) {
  return error instanceof RequestError && error.message ? error.message : fallback;
}

function Dialog({ title, busy, onClose, children }: { title: string; busy: boolean; onClose: () => void; children: ReactNode }) {
  const d = useMessages().deployment;
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    dialog?.showModal();
    return () => { dialog?.close(); };
  }, []);

  return (
    <dialog
      ref={ref}
      aria-labelledby={titleId}
      aria-modal="true"
      onCancel={(event) => { event.preventDefault(); if (!busy) onClose(); }}
      className="m-auto max-h-[calc(100dvh_-_2rem)] w-[calc(100%_-_2rem)] max-w-2xl overflow-y-auto rounded-xl border border-[var(--brand-ink)] bg-[var(--brand-paper)] p-0 text-[var(--brand-ink)] shadow-[7px_7px_0_#d4fa73] backdrop:bg-[#20211e]/50 backdrop:backdrop-blur-sm"
    >
      <div className="flex items-start justify-between gap-4 border-b border-[var(--brand-line)] bg-[#eff5d9] px-6 py-5">
        <h2 id={titleId} className="text-xl font-semibold">{title}</h2>
        <button type="button" aria-label={d.close} disabled={busy} onClick={onClose} className="rounded-lg px-2 text-2xl leading-none text-neutral-500 hover:bg-white disabled:opacity-40">×</button>
      </div>
      <div className="px-6 py-5">{children}</div>
    </dialog>
  );
}

function ErrorNotice({ error }: { error: string | null }) {
  return error ? <p role="alert" className="my-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">{error}</p> : null;
}

export function ServerSettings({ onClose }: { onClose: () => void }) {
  const d = useMessages().deployment;
  const messages = useRef(d);
  useEffect(() => { messages.current = d; }, [d]);
  const [servers, setServers] = useState<Server[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [host, setHost] = useState("");
  const [port, setPort] = useState("22");
  const [sshUser, setSshUser] = useState("");
  const [keyNotice, setKeyNotice] = useState<{ serverId: string; message: string } | null>(null);
  const [setupCommand, setSetupCommand] = useState<{ serverId: string; command: string } | null>(null);
  const [checks, setChecks] = useState<Record<string, ServerCheck>>({});
  const [checkingId, setCheckingId] = useState<string | null>(null);
  const checkController = useRef<AbortController | null>(null);
  const dirty = Boolean(name || host || sshUser || port !== "22");

  useEffect(() => () => {
    const controller = checkController.current;
    checkController.current = null;
    controller?.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const res = await checkResponse(await authenticatedFetch(serversUrl, { cache: "no-store", signal: controller.signal }), messages.current);
        const data = await res.json() as { servers: Server[] };
        if (!Array.isArray(data?.servers)) throw new RequestError(messages.current.invalidConfiguration);
        if (!controller.signal.aborted) { setServers(data.servers); setError(null); }
      } catch (err) {
        if (!controller.signal.aborted) setError(errorMessage(err, messages.current.networkFailed));
      }
    }
    void load();
    return () => controller.abort();
  }, [retry]);

  function requestClose() {
    if (!busy && (!dirty || window.confirm(d.discard))) onClose();
  }
  async function resetKeys(server: Server) {
    if (busy || !server.publicKey || !window.confirm(d.confirmResetKeys)) return;
    setBusy(true); setError(null); setKeyNotice(null);
    try {
      const response = await authenticatedFetch(`${serversUrl}/${encodeURIComponent(server.id)}/keypair/reset`, {
        method: "POST", cache: "no-store", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ expectedPublicKey: server.publicKey }),
      });
      const result = await (await checkResponse(response, d)).json() as { publicKey?: unknown };
      if (typeof result.publicKey !== "string" || !result.publicKey) throw new RequestError(d.keysUnavailable);
      setSetupCommand(null);
      setChecks((previous) => { const next = { ...previous }; delete next[server.id]; return next; });
      setKeyNotice({ serverId: server.id, message: d.resetComplete });
      setServers((previous) => previous?.map((item) => item.id === server.id ? { ...item, publicKey: result.publicKey as string } : item) ?? null);
    } catch (err) {
      setError(errorMessage(err, d.networkFailed));
    } finally { setBusy(false); }
  }
  async function generateSetupCommand(server: Server) {
    if (busy) return;
    setBusy(true); setError(null); setKeyNotice(null); setSetupCommand(null);
    try {
      const response = await checkResponse(await authenticatedFetch(`${serversUrl}/${encodeURIComponent(server.id)}/setup`, {
        method: "POST", cache: "no-store",
      }), d);
      const result = await response.json() as { command?: unknown };
      if (typeof result.command !== "string" || !result.command) throw new RequestError(d.keysUnavailable);
      setSetupCommand({ serverId: server.id, command: result.command });
    } catch (err) {
      setError(errorMessage(err, d.networkFailed));
    } finally { setBusy(false); }
  }
  async function checkServer(server: Server) {
    if (busy) return;
    const controller = new AbortController();
    checkController.current = controller;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 25_000);
    setBusy(true); setCheckingId(server.id); setError(null);
    setChecks((previous) => { const next = { ...previous }; delete next[server.id]; return next; });
    try {
      const response = await checkResponse(await authenticatedFetch(`${serversUrl}/${encodeURIComponent(server.id)}/connection`, {
        method: "POST", cache: "no-store", signal: controller.signal, headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      }), d);
      const body: unknown = await response.json();
      if (!body || typeof body !== "object" || !("status" in body)) throw new RequestError(d.networkFailed);
      const item = body as { status: unknown; fingerprint?: unknown; trustedFingerprint?: unknown; dokku?: unknown };
      let result: ServerCheck;
      if (item.status === "host_unverified" || item.status === "host_changed") {
        if (typeof item.fingerprint !== "string" || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(item.fingerprint) ||
            (item.status === "host_changed" && (typeof item.trustedFingerprint !== "string" || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(item.trustedFingerprint)))) {
          throw new RequestError(d.networkFailed);
        }
        result = { status: item.status, fingerprint: item.fingerprint, ...(typeof item.trustedFingerprint === "string" ? { trustedFingerprint: item.trustedFingerprint } : {}) };
      } else if (item.status === "connected") {
        if (typeof item.fingerprint !== "string" || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(item.fingerprint) ||
            (item.dokku !== "ready" && item.dokku !== "not_installed" && item.dokku !== "unavailable" && item.dokku !== "docker_unavailable" && item.dokku !== "unknown")) {
          throw new RequestError(d.networkFailed);
        }
        result = { status: item.status, fingerprint: item.fingerprint, dokku: item.dokku };
      } else if (item.status === "auth_failed" || item.status === "unreachable" || item.status === "unsafe_target" || item.status === "timeout" || item.status === "configuration_changed") {
        result = { status: item.status };
      } else throw new RequestError(d.networkFailed);
      if (!controller.signal.aborted) setChecks((previous) => ({ ...previous, [server.id]: result }));
    } catch (err) {
      if (timedOut && checkController.current === controller) {
        setChecks((previous) => ({ ...previous, [server.id]: { status: "timeout" } }));
      } else if (!controller.signal.aborted) setError(errorMessage(err, d.networkFailed));
    } finally {
      clearTimeout(timer);
      if (checkController.current === controller) {
        checkController.current = null;
        setCheckingId(null); setBusy(false);
      }
    }
  }
  async function copyKey(serverId: string, value: string) {
    try {
      if (!navigator.clipboard?.writeText) throw new Error();
      await navigator.clipboard.writeText(value);
      setKeyNotice({ serverId, message: d.copiedKey });
    } catch { setKeyNotice({ serverId, message: d.copyFailed }); }
  }
  async function createServer(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    setBusy(true); setCreating(true); setError(null); setKeyNotice(null);
    try {
      const res = await checkResponse(await authenticatedFetch(serversUrl, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: name.trim() || host.trim().slice(0, 191), host: host.trim(), port: Number(port), sshUser: sshUser.trim() }),
      }), d);
      const data = await res.json() as { server: Server };
      if (!data.server || typeof data.server.id !== "string") throw new RequestError(d.invalidConfiguration);
      setServers((previous) => [...(previous ?? []), data.server]);
      setName(""); setHost(""); setPort("22"); setSshUser("");
    } catch (err) {
      setError(errorMessage(err, d.networkFailed));
    } finally { setCreating(false); setBusy(false); }
  }
  async function deleteServer(server: Server) {
    if (busy || !window.confirm(d.confirmDeleteServer({ name: server.name }))) return;
    setBusy(true); setDeletingId(server.id); setError(null);
    try {
      await checkResponse(await authenticatedFetch(`${serversUrl}/${encodeURIComponent(server.id)}`, { method: "DELETE" }), d);
      setServers((previous) => previous?.filter((item) => item.id !== server.id) ?? null);
      setChecks((previous) => { const next = { ...previous }; delete next[server.id]; return next; });
      setKeyNotice(null);
      if (setupCommand?.serverId === server.id) setSetupCommand(null);
    } catch (err) {
      setError(errorMessage(err, d.networkFailed));
    } finally { setDeletingId(null); setBusy(false); }
  }

  return (
    <Dialog title={d.serversTitle} busy={busy} onClose={requestClose}>
      <p className="text-sm text-[var(--brand-muted)]">{d.serverSetupDescription}</p>
      <ErrorNotice error={error} />
      {servers === null ? (
        error ? <button type="button" className={buttonClass} onClick={() => { setError(null); setRetry((n) => n + 1); }}>{d.retry}</button> : <p className="mt-4 text-sm" role="status">{d.loading}</p>
      ) : (
        <>
          {servers.length === 0 ? <p className="mt-4 text-sm text-[var(--brand-muted)]">{d.emptyServers}</p> : (
            <ul className="mt-4 space-y-3">
              {servers.map((server) => {
                const command = setupCommand?.serverId === server.id ? setupCommand.command : null;
                const check = checks[server.id];
                const dokkuLabels = { ready: d.dokkuReady, not_installed: d.dokkuMissing, unavailable: d.dokkuUnavailable, docker_unavailable: d.dockerUnavailable, unknown: d.dokkuUnknown };
                const failureLabels = { auth_failed: d.sshAuthFailed, unreachable: d.sshUnreachable, unsafe_target: d.sshUnsafeTarget, timeout: d.sshCheckTimeout, configuration_changed: d.sshConfigChanged };
                return <li key={server.id} className="rounded-lg border border-[var(--brand-line)] bg-white p-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div className="min-w-0"><p className="break-words font-semibold">{server.name}</p><p className="break-all text-sm text-[var(--brand-muted)]">{server.sshUser}@{server.host.includes(":") ? `[${server.host}]` : server.host}:{server.port}</p></div>
                    <div className="flex items-center gap-2">
                      <IconTooltip label={d.checkServer} placement="top">
                        <button type="button" className={iconButtonClass} disabled={busy} onClick={() => void checkServer(server)} aria-label={`${checkingId === server.id ? d.checkingServer : d.checkServer}: ${server.name}`} aria-busy={checkingId === server.id}>{checkingId === server.id ? <LoadingIcon /> : <CheckIcon />}</button>
                      </IconTooltip>
                      <IconTooltip label={deletingId === server.id ? d.deleting : d.deleteServer} placement="top">
                        <button type="button" className={deleteIconButtonClass} disabled={busy} onClick={() => void deleteServer(server)} aria-label={deletingId === server.id ? d.deleting : d.deleteServerFor({ name: server.name })} aria-busy={deletingId === server.id}>
                          {deletingId === server.id ? <LoadingIcon /> : <TrashIcon />}
                        </button>
                      </IconTooltip>
                      {checkingId === server.id && <span role="status" className="sr-only">{d.checkingServer}</span>}
                      {deletingId === server.id && <span role="status" className="sr-only">{d.deleting}</span>}
                    </div>
                  </div>
                  <div className="mt-4 space-y-3 text-sm">
                    <p>{d.sshLoginHint({ user: server.sshUser })}</p>
                    <p className="rounded border border-amber-300 bg-amber-50 px-3 py-2 text-amber-900">{d.sshPermissionHint}</p>
                    <div className="flex flex-wrap gap-2">
                      <IconTooltip label={d.generateSetupCommand} align="left" placement="top">
                        <button type="button" className={iconButtonClass} disabled={busy} onClick={() => void generateSetupCommand(server)} aria-label={`${d.generateSetupCommand}: ${server.name}`}><TerminalIcon /></button>
                      </IconTooltip>
                      <IconTooltip label={d.resetKeys} align="left" placement="top">
                        <button type="button" className={iconButtonClass} disabled={busy || !server.publicKey} onClick={() => void resetKeys(server)} aria-label={`${d.resetKeys}: ${server.name}`}><KeyResetIcon /></button>
                      </IconTooltip>
                    </div>
                    <div role="status" aria-live="polite" className="rounded border border-[var(--brand-line)] bg-[#f7f9f1] px-3 py-2">
                      {!check ? d.serverUnchecked : <>
                        {check.status === "connected" ? <><p>{d.sshConnected}</p><p>{dokkuLabels[check.dokku]}</p></> :
                          check.status === "host_unverified" ? d.sshHostUnverified :
                          check.status === "host_changed" ? d.sshHostChanged : failureLabels[check.status]}
                      </>}
                    </div>
                    {command && <>
                      <label className="block font-medium">{d.setupCommand}
                        <textarea readOnly value={command} rows={3} spellCheck={false} className={`${inputClass} select-all font-mono text-xs`} />
                      </label>
                      <p className="text-xs text-[var(--brand-muted)]">{d.setupExpires}</p>
                      <IconTooltip label={d.copyCommand} align="left" placement="top">
                        <button type="button" className={iconButtonClass} disabled={busy} onClick={() => void copyKey(server.id, command)} aria-label={d.copyCommand}><CopyIcon /></button>
                      </IconTooltip>
                      <p className="font-medium">{d.dokkuRecheckHint}</p>
                    </>}
                  </div>
                  {keyNotice?.serverId === server.id && <p role="status" className="mt-2 text-sm text-[var(--brand-muted)]">{keyNotice.message}</p>}
                </li>;
              })}
            </ul>
          )}
          <form onSubmit={createServer} aria-busy={busy} className="mt-6 border-t border-[var(--brand-line)] pt-5">
            <h3 className="font-semibold">{d.addServer}</h3>
            <div className="mt-3 grid gap-3 sm:grid-cols-2">
              <label className="text-sm font-medium">{d.serverName}<input className={inputClass} value={name} maxLength={191} onChange={(e) => setName(e.target.value)} disabled={busy} /><span className="mt-1 block text-xs font-normal text-[var(--brand-muted)]">{d.serverNameHint}</span></label>
              <label className="text-sm font-medium">{d.serverHost}<input className={inputClass} value={host} onChange={(e) => setHost(e.target.value)} placeholder={d.hostPlaceholder} required disabled={busy} /><span className="mt-1 block text-xs font-normal text-[var(--brand-muted)]">{d.hostHint}</span></label>
              <label className="text-sm font-medium">{d.serverPort}<input className={inputClass} type="number" min="1" max="65535" step="1" value={port} onChange={(e) => setPort(e.target.value)} required disabled={busy} /></label>
              <label className="text-sm font-medium">{d.serverUser}<input className={inputClass} value={sshUser} onChange={(e) => setSshUser(e.target.value)} autoComplete="off" required disabled={busy} /></label>
            </div>
            <div className="mt-4 flex justify-end"><button type="submit" className="brand-button px-4 py-2 text-sm" disabled={busy || !host.trim() || !sshUser.trim()}>{creating ? d.creating : d.createServer}</button></div>
          </form>
        </>
      )}
    </Dialog>
  );
}

export default function DeploymentSettings({ workspaceId, workspaceName, onWorkspaceRenamed, onClose }: { workspaceId: string; workspaceName: string; onWorkspaceRenamed: (name: string) => void; onClose: () => void }) {
  const d = useMessages().deployment;
  const messages = useRef(d);
  useEffect(() => { messages.current = d; }, [d]);
  const [servers, setServers] = useState<Server[] | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [savingName, setSavingName] = useState(false);
  const [name, setName] = useState(workspaceName);
  const [nameSaved, setNameSaved] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [saved, setSaved] = useState(false);
  const [serverId, setServerId] = useState("");
  const [savedAppName, setSavedAppName] = useState<string | null>(null);
  const [domain, setDomain] = useState("");
  const [confirmAppChange, setConfirmAppChange] = useState(false);
  const [version, setVersion] = useState<number | null>(null);
  const [variables, setVariables] = useState<Variable[]>([]);
  const nextId = useRef(0);
  const workspaceUrl = `/api/v1/workspaces/${encodeURIComponent(workspaceId)}`;
  const url = `${workspaceUrl}/deployment/settings`;
  const appName = domain.trim().split(".")[0].toLowerCase();
  const validAppName = /^[a-z][a-z0-9-]{0,62}$/.test(appName) && !appName.endsWith("-");
  const appMismatch = savedAppName !== null && savedAppName !== appName;

  useEffect(() => {
    const controller = new AbortController();
    async function load() {
      try {
        const [serversRes, configRes] = await Promise.all([
          authenticatedFetch(serversUrl, { cache: "no-store", signal: controller.signal }).then((res) => checkResponse(res, messages.current)),
          authenticatedFetch(`${url}/read`, { method: "POST", cache: "no-store", signal: controller.signal }).then((res) => checkResponse(res, messages.current)),
        ]);
        const serverData = await serversRes.json() as { servers: Server[] };
        const configData = await configRes.json() as { configuration: Configuration | null };
        if (controller.signal.aborted) return;
        const config = configData?.configuration;
        if (!Array.isArray(serverData?.servers) || config === undefined || (config !== null && (
          typeof config.serverId !== "string" || typeof config.appName !== "string" || typeof config.domain !== "string" || !Number.isSafeInteger(config.version) || config.version < 1 ||
          !Array.isArray(config.environment) || !config.environment.every((variable) => variable && typeof variable.name === "string" && typeof variable.value === "string" && (variable.source === undefined || typeof variable.source === "string"))
        ))) throw new RequestError(messages.current.invalidConfiguration);
        setServers(serverData.servers);
        if (config) {
          setServerId(config.serverId); setSavedAppName(config.appName); setDomain(config.domain);
          setVersion(config.version);
          setVariables(config.environment.map((variable) => ({ ...variable, id: nextId.current++ })));
        }
        setError(null); setLoaded(true);
      } catch (err) {
        if (!controller.signal.aborted) setError(errorMessage(err, messages.current.networkFailed));
      }
    }
    void load();
    return () => controller.abort();
  }, [retry, url]);

  function requestClose() {
    if (!busy && !savingName && (!(dirty || name !== workspaceName) || window.confirm(d.discard))) onClose();
  }
  function changed() { setDirty(true); setSaved(false); }
  function updateVariable(id: number, patch: Partial<Variable>) {
    setVariables((previous) => previous.map((variable) => variable.id === id ? { ...variable, ...patch } : variable));
    changed();
  }
  function addVariable() {
    const id = nextId.current++;
    setVariables((previous) => [...previous, { id, name: "", value: "" }]);
    changed();
  }
  async function saveName(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (savingName || busy || !name.trim()) return;
    setSavingName(true); setNameError(null); setNameSaved(false);
    try {
      const response = await checkResponse(await authenticatedFetch(workspaceUrl, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ name: name.trim() }),
      }), d);
      const result = await response.json() as { workspace?: { id?: unknown; name?: unknown } };
      if (result.workspace?.id !== workspaceId || typeof result.workspace.name !== "string") throw new RequestError(d.nameSaveFailed);
      setName(result.workspace.name); onWorkspaceRenamed(result.workspace.name); setNameSaved(true);
    } catch (err) {
      setNameError(errorMessage(err, d.nameSaveFailed));
    } finally { setSavingName(false); }
  }
  async function save(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || savingName || !servers?.some((server) => server.id === serverId)) return;
    if (!validAppName) { setError(d.invalidAppName); return; }
    if (appMismatch && !confirmAppChange) { setError(d.appNameMismatch); return; }
    const names = variables.map((variable) => variable.name.trim());
    if (names.some((name) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name))) { setError(d.namePattern); return; }
    if (new Set(names.map((name) => name.toUpperCase())).size !== names.length) { setError(d.duplicateVariable); return; }
    setBusy(true); setError(null); setSaved(false);
    try {
      const response = await checkResponse(await authenticatedFetch(url, {
        method: "PUT", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          serverId, domain: domain.trim(), version,
          environment: variables.map(({ name, value, source }) => ({ name: name.trim(), value, ...(source === undefined ? {} : { source }) })),
        }),
      }), d);
      const result = await response.json() as { saved?: unknown; version?: unknown; appName?: unknown };
      if (result.saved !== true || typeof result.version !== "number" || !Number.isSafeInteger(result.version) || result.version < 1 || typeof result.appName !== "string") throw new RequestError(d.invalidConfiguration);
      setVersion(result.version); setSavedAppName(result.appName); setConfirmAppChange(false);
      setVariables((previous) => previous.map((variable) => {
        const name = variable.name.trim();
        const kind = variable.source?.startsWith("env:runtime:") ? "runtime" : "build";
        return { ...variable, name, source: `env:${kind}:${name}` };
      }));
      setDirty(false); setSaved(true);
    } catch (err) {
      setError(errorMessage(err, d.networkFailed));
    } finally { setBusy(false); }
  }

  return (
    <Dialog title={d.workspaceTitle({ name: workspaceName })} busy={busy || savingName} onClose={requestClose}>
      <form onSubmit={saveName} aria-busy={savingName} className="space-y-2">
        <label className="block text-sm font-medium">{d.workspaceName}<input className={inputClass} value={name} maxLength={255} onChange={(e) => { setName(e.target.value); setNameSaved(false); }} onKeyDown={(e) => { if (e.key === "Enter" && e.nativeEvent.isComposing) e.preventDefault(); }} required disabled={busy || savingName} /></label>
        <p className="text-xs text-[var(--brand-muted)]">{d.workspaceNameHint}</p>
        <ErrorNotice error={nameError} />
        {nameSaved && <p role="status" className="text-sm text-[#526a36]">{d.nameSaved}</p>}
        <button type="submit" className={buttonClass} disabled={busy || savingName || !name.trim() || name === workspaceName}>{savingName ? d.saving : d.saveName}</button>
      </form>
      <section className="mt-6 border-t border-[var(--brand-line)] pt-5">
        <h3 className="mb-3 font-semibold">{d.deploymentTitle}</h3>
        <p className="mb-4 text-sm text-[var(--brand-muted)]">{d.websiteSettingsOnly}</p>
        <ErrorNotice error={error} />
        {!loaded ? (
          error ? <button type="button" className={buttonClass} onClick={() => { setError(null); setRetry((n) => n + 1); }}>{d.retry}</button> : <p className="text-sm" role="status">{d.loading}</p>
        ) : (
          <form onSubmit={save} onChange={changed} aria-busy={busy}>
            <fieldset disabled={busy || savingName} className="space-y-5 disabled:opacity-70">
              <div className="grid gap-3 sm:grid-cols-2">
                <label className="text-sm font-medium">{d.serverLabel}
                  <select className={inputClass} value={serverId} onChange={(e) => setServerId(e.target.value)} required>
                    <option value="">{d.selectServer}</option>
                    {serverId && !servers?.some((server) => server.id === serverId) && <option value={serverId} disabled>{d.missingServer}</option>}
                    {servers?.map((server) => <option key={server.id} value={server.id}>{server.name} ({server.host.includes(":") ? `[${server.host}]` : server.host}:{server.port})</option>)}
                  </select>
                  {servers?.length === 0 && <span className="mt-1 block text-xs text-[var(--brand-muted)]">{d.noServersHint}</span>}
                </label>
                <label className="text-sm font-medium">{d.domain}<input className={inputClass} value={domain} onChange={(e) => { setDomain(e.target.value); setConfirmAppChange(false); }} placeholder="app.example.com" required />{appName && !validAppName && <span className="mt-1 block text-xs font-normal text-red-700">{d.invalidAppName}</span>}</label>
                {appMismatch && <div className="rounded border border-amber-300 bg-amber-50 p-3 text-sm text-amber-900 sm:col-span-2"><p>{d.appNameMismatch}</p><label className="mt-2 flex items-start gap-2"><input type="checkbox" checked={confirmAppChange} onChange={(e) => setConfirmAppChange(e.target.checked)} /><span>{d.confirmAppNameChange}</span></label></div>}
              </div>
              <section className="border-t border-[var(--brand-line)] pt-4">
                <h3 className="font-semibold">{d.environment}</h3>
                <p className="mt-1 text-sm text-[var(--brand-muted)]">{d.environmentHint}</p>
                {variables.length === 0 && <p className="mt-2 text-sm text-[var(--brand-muted)]">{d.noVariables}</p>}
                {variables.map((variable) => (
                  <div key={variable.id} className="mt-3 grid gap-2 rounded-lg border border-[var(--brand-line)] bg-white p-3 sm:grid-cols-2">
                    <label className="text-sm font-medium">{d.variableName}<input className={inputClass} value={variable.name} onChange={(e) => updateVariable(variable.id, { name: e.target.value })} required autoComplete="off" /></label>
                    <label className="text-sm font-medium">{d.variableValue}<input className={inputClass} value={variable.value} onChange={(e) => updateVariable(variable.id, { value: e.target.value })} autoComplete="off" /></label>
                    <div className="flex justify-end sm:col-span-2">
                      <IconTooltip label={d.removeVariable} placement="top">
                        <button type="button" className={deleteIconButtonClass} aria-label={variable.name ? d.removeVariableFor({ name: variable.name }) : d.removeVariable} onClick={() => { setVariables((previous) => previous.filter((item) => item.id !== variable.id)); changed(); }}><TrashIcon /></button>
                      </IconTooltip>
                    </div>
                  </div>
                ))}
                <button type="button" className={`${buttonClass} mt-3`} onClick={addVariable}>{d.addVariable}</button>
              </section>
            </fieldset>
            {saved && <p role="status" className="mt-4 text-sm text-[#526a36]">{d.saved}</p>}
            <div className="mt-5 flex justify-end gap-3 border-t border-[var(--brand-line)] pt-4">
              <button type="button" className={buttonClass} onClick={requestClose} disabled={busy || savingName}>{d.cancel}</button>
              <button type="submit" className="brand-button px-4 py-2 text-sm" disabled={busy || savingName || !servers?.some((server) => server.id === serverId)}>{busy ? d.saving : d.save}</button>
            </div>
          </form>
        )}
      </section>
    </Dialog>
  );
}
