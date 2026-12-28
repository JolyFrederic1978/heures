// © 2026 One Level UP – LevelDesk. Logiciel propriétaire, tous droits réservés. Copie, modification, redistribution et rétro-ingénierie interdites sans autorisation écrite (voir LICENCE.txt).
// Connexion Microsoft 365 (OAuth2 code + PKCE, sans bibliothèque) et accès OneDrive via Microsoft Graph.
const OneDrive = (() => {
  const TK = 'heures.tokens', PK = 'heures.pkce', AK = 'heures.apitk', CK = 'heures.caltk';
  const SCOPE = 'openid profile offline_access Files.ReadWrite';
  const CAL_SCOPE = 'https://graph.microsoft.com/Calendars.ReadWrite';
  let cfg = () => ({});

  class NeedLogin extends Error { constructor() { super('Connexion OneDrive requise.'); } }

  // Microsoft limite à 24 h la connexion d'une application web (SPA) : le jeton d'actualisation ne peut pas être prolongé
  // (AADSTS700084), il faut repasser par la page Microsoft. Comme la session Microsoft du navigateur est encore ouverte,
  // ce passage est automatique (aucune saisie) : voir reauth et renewSoon. Bogue du 28/12 : « Jeton du serveur : AADSTS700084 » en boucle.
  const RT_LIFE = 24 * 3600e3, RK = 'heures.reauth';
  const expiredGrant = (m = '') => /AADSTS700084|AADSTS70008\b|AADSTS50173|AADSTS50078|AADSTS50076|invalid_grant|interaction_required|login_required/.test(m);

  const redirectUri = () => new URL('./', location.href).href;
  const authBase = () => `https://login.microsoftonline.com/${cfg().tenant || 'organizations'}/oauth2/v2.0`;
  const b64url = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const tokens = () => { try { return JSON.parse(localStorage.getItem(TK)); } catch (_) { return null; } };

  // extra : permission en plus, demandée sur la page Microsoft (ex. agenda Outlook).
  // pick : Microsoft affiche le choix du compte au lieu de reprendre en silence celui déjà connecté (SSO).
  async function login(extra = '', pick = false, renew = false) {
    if (!cfg().clientId) throw new Error("Renseigne d'abord l'ID d'application (client ID) dans Réglages.");
    const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = b64url(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)));
    const st = b64url(crypto.getRandomValues(new Uint8Array(12)));
    localStorage.setItem(PK, JSON.stringify({ verifier, st, renew }));
    const p = new URLSearchParams({
      client_id: cfg().clientId, response_type: 'code', redirect_uri: redirectUri(), scope: extra ? `${SCOPE} ${extra}` : SCOPE,
      code_challenge: challenge, code_challenge_method: 'S256', state: st, response_mode: 'query'
    });
    if (pick) p.set('prompt', 'select_account');
    else if (tokens()?.user) p.set('login_hint', tokens().user);
    location.assign(`${authBase()}/authorize?${p}`);
  }

  function logout() { [TK, AK, CK].forEach(k => localStorage.removeItem(k)); }

  // Jeton d'actualisation périmé : on l'oublie, mais on garde le compte (login_hint pour la reconnexion automatique).
  function dropRefresh() {
    const t = tokens();
    [AK, CK].forEach(k => localStorage.removeItem(k));
    if (t) localStorage.setItem(TK, JSON.stringify({ user: t.user, exp: 0 }));
  }

  async function tokenRequest(params) {
    const r = await fetch(`${authBase()}/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: cfg().clientId, scope: SCOPE, ...params })
    });
    const j = await r.json();
    if (!r.ok) { const e = new Error(j.error_description || j.error); e.invalid = r.status === 400; throw e; }
    const prev = tokens();
    let user = prev?.user;
    try { user = JSON.parse(atob(j.id_token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).preferred_username; } catch (_) { }
    // Fin de vie du jeton d'actualisation : fixée à la connexion (page Microsoft), reprise telle quelle à chaque actualisation.
    const rtExp = params.grant_type === 'authorization_code' ? Date.now() + RT_LIFE : prev?.rtExp || 0;
    const t = { access: j.access_token, refresh: j.refresh_token || prev?.refresh, exp: Date.now() + (j.expires_in - 120) * 1000, user, rtExp };
    localStorage.setItem(TK, JSON.stringify(t));
    return t;
  }

  // À appeler au démarrage : termine la connexion si on revient de la page Microsoft.
  async function handleRedirect() {
    const u = new URL(location.href);
    const code = u.searchParams.get('code'), err = u.searchParams.get('error');
    if (!code && !err) return false;
    history.replaceState(null, '', redirectUri());
    if (err) throw new Error(u.searchParams.get('error_description') || err);
    const pk = JSON.parse(localStorage.getItem(PK) || 'null');
    localStorage.removeItem(PK);
    if (!pk || pk.st !== u.searchParams.get('state')) throw new Error('Réponse de connexion invalide, réessaie.');
    await tokenRequest({ grant_type: 'authorization_code', code, redirect_uri: redirectUri(), code_verifier: pk.verifier });
    // 'renew' : reconnexion automatique (pas une connexion choisie par la personne : le PIN reste demandé).
    return pk.renew ? 'renew' : true;
  }

  async function accessToken() {
    const t = tokens();
    if (!t) throw new NeedLogin();
    if (t.exp > Date.now()) return t.access;
    if (!t.refresh) throw new NeedLogin();
    try { return (await tokenRequest({ grant_type: 'refresh_token', refresh_token: t.refresh })).access; }
    catch (e) { if (e.invalid) { dropRefresh(); throw new NeedLogin(); } throw e; }   // hors ligne : on garde le jeton
  }

  // Jeton pour le serveur OVH (portée api://<client ID>/access_as_user, « Exposer une API » dans Entra),
  // obtenu avec le jeton d'actualisation de la connexion (pas de nouvelle page Microsoft). Le jeton Graph ne peut pas servir au serveur.
  // Jeton pour une autre portée, gardé sous la clé « key » ; e.consent = autorisation pas encore donnée (AADSTS65001…).
  async function scopedToken(key, scope) {
    let a = null;
    try { a = JSON.parse(localStorage.getItem(key)); } catch (_) { }
    if (a?.exp > Date.now()) return a.access;
    const t = tokens();
    if (!t?.refresh) throw new NeedLogin();
    const r = await fetch(`${authBase()}/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ client_id: cfg().clientId, scope, grant_type: 'refresh_token', refresh_token: t.refresh })
    });
    const j = await r.json();
    if (!r.ok) {
      const m = j.error_description || j.error || '';
      // Connexion de plus de 24 h (ou mot de passe / MFA redemandé) : reconnexion, pas une erreur de synchro.
      if (expiredGrant(m + ' ' + (j.error || ''))) { dropRefresh(); throw new NeedLogin(); }
      const e = new Error(m.split('\n')[0]);
      e.consent = /AADSTS65001|AADSTS500011|AADSTS70011|consent_required|interaction_required/.test(m + ' ' + (j.error || ''));
      throw e;
    }
    localStorage.setItem(key, JSON.stringify({ access: j.access_token, exp: Date.now() + (j.expires_in - 120) * 1000 }));
    if (j.refresh_token) localStorage.setItem(TK, JSON.stringify({ ...tokens(), refresh: j.refresh_token }));
    return j.access_token;
  }
  async function apiToken() {
    try { return await scopedToken(AK, `api://${cfg().clientId}/access_as_user`); }
    catch (e) {
      if (e instanceof NeedLogin) throw e;
      throw new Error(e.consent ? 'Serveur OVH pas encore autorisé dans Entra (« Exposer une API » → access_as_user, puis consentement administrateur).'
        : 'Jeton du serveur : ' + e.message);
    }
  }

  // Agenda Outlook de la personne connectée (permission Calendars.ReadWrite, demandée à la 1re utilisation : voir calendarConsent).
  // Renvoie la réponse Graph (Response) ; err.consent = autorisation à donner.
  async function calendar(method, path, body) {
    const tk = await scopedToken(CK, CAL_SCOPE);
    return fetch('https://graph.microsoft.com/v1.0' + path, {
      method, headers: { Authorization: 'Bearer ' + tk, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body && JSON.stringify(body)
    });
  }

  // Le compte connecté a-t-il un OneDrive ? (un technicien d'une autre société, sans licence OneDrive, n'en a pas : Graph répond 403 / 404).
  // Vérifié une fois par compte et par ouverture de l'app ; erreur réseau → on ne sait pas (null), on réessaiera.
  let drive = null, driveUser = '';
  async function hasDrive() {
    if (driveUser === (tokens()?.user || '') && drive !== null) return drive;
    const r = await graph('/me/drive?$select=id');
    if (r.ok) drive = true;
    else if ([400, 403, 404].includes(r.status)) drive = false;
    else return null;
    driveUser = tokens()?.user || '';
    return drive;
  }

  async function graph(path, opts = {}) {
    const tk = await accessToken();
    return fetch('https://graph.microsoft.com/v1.0' + path, { ...opts, headers: { Authorization: 'Bearer ' + tk, ...(opts.headers || {}) } });
  }
  const itemPath = p => `/me/drive/root:/${p.split('/').filter(Boolean).map(encodeURIComponent).join('/')}:`;

  // Renvoie { data, etag } (data en texte ou ArrayBuffer) ou null si le fichier n'existe pas.
  async function get(path, as = 'text') {
    // Pas de $select : OneDrive Entreprise omet alors @microsoft.graph.downloadUrl.
    const r = await graph(itemPath(path));
    if (r.status === 404) return null;
    if (!r.ok) throw new Error(`OneDrive (${r.status}) : lecture de ${path} impossible.`);
    const meta = await r.json();
    const url = meta['@microsoft.graph.downloadUrl'];
    const c = url ? await fetch(url, { cache: 'no-store' }) : await graph(itemPath(path) + '/content', { cache: 'no-store' });
    if (!c.ok) throw new Error(`OneDrive (${c.status}) : téléchargement de ${path} impossible.`);
    return { data: as === 'buffer' ? await c.arrayBuffer() : await c.text(), etag: meta.eTag };
  }

  // Écrit le fichier (dossiers créés au besoin).
  // etag : échoue (412) si modifié entre-temps ; overwrite : remplace sans condition ; sinon : création seulement.
  async function put(path, body, { etag, type = 'application/octet-stream', overwrite = false } = {}) {
    const headers = { 'Content-Type': type };
    if (etag) headers['If-Match'] = etag; else if (!overwrite) headers['If-None-Match'] = '*';
    const r = await graph(itemPath(path) + '/content', { method: 'PUT', headers, body });
    if (r.status === 423) throw new Error(`${path.split('/').pop()} est ouvert/verrouillé dans OneDrive : réessai à la prochaine synchro.`);
    return r;
  }

  // Fichiers d'un dossier : [{ name, size, modified }] ([] si le dossier n'existe pas).
  async function list(path) {
    let url = itemPath(path) + '/children?$top=200', out = [];
    while (url) {
      const r = url.startsWith('http') ? await fetch(url, { headers: { Authorization: 'Bearer ' + await accessToken() } }) : await graph(url);
      if (r.status === 404) return [];
      if (!r.ok) throw new Error(`OneDrive (${r.status}) : lecture du dossier ${path} impossible.`);
      const j = await r.json();
      out.push(...j.value.filter(x => x.file).map(x => ({ name: x.name, size: x.size, modified: x.lastModifiedDateTime })));
      url = j['@odata.nextLink'];
    }
    return out;
  }

  // Crée le dossier (et ses parents) s'il n'existe pas.
  async function mkdir(path) {
    const parts = path.split('/').filter(Boolean);
    for (let i = 0; i < parts.length; i++) {
      const parent = parts.slice(0, i).join('/');
      const r = await graph((parent ? itemPath(parent) : '/me/drive/root') + '/children', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: parts[i], folder: {}, '@microsoft.graph.conflictBehavior': 'fail' })
      });
      if (!r.ok && r.status !== 409) throw new Error(`OneDrive (${r.status}) : création du dossier ${parts.slice(0, i + 1).join('/')} impossible.`);
    }
  }

  // Déplace un fichier dans un autre dossier (créé au besoin), en le renommant si un fichier du même nom y est déjà.
  // Renvoie le nom final du fichier.
  async function move(path, folder, newName) {
    await mkdir(folder);
    const name = newName || path.split('/').pop();
    const r = await graph(itemPath(path) + '?@microsoft.graph.conflictBehavior=rename', {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ parentReference: { path: '/drive/root:/' + folder.split('/').filter(Boolean).join('/') }, name })
    });
    if (!r.ok) throw new Error(`OneDrive (${r.status}) : déplacement de ${name} impossible.`);
    try { return (await r.json()).name || name; } catch (_) { return name; }
  }

  // Reconnexion automatique par la page Microsoft (session encore ouverte : retour immédiat, sans saisie).
  // Au plus une fois toutes les 10 minutes, pour ne jamais tourner en boucle si Microsoft demande vraiment une saisie.
  function reauth() {
    if (!cfg().clientId || !navigator.onLine) return false;
    const last = +sessionStorage.getItem(RK) || 0;
    if (Date.now() - last < 10 * 60e3) return false;
    sessionStorage.setItem(RK, String(Date.now()));
    login('', false, true).catch(() => {});
    return true;
  }
  // Connexion à renouveler bientôt (moins de 3 h) ou déjà périmée : à faire à l'ouverture de l'app, avant toute saisie.
  const renewSoon = () => { const t = tokens(); return !!t && (!t.refresh || (!!t.rtExp && t.rtExp - Date.now() < 3 * 3600e3)); };

  return {
    NeedLogin, login, logout, reauth, renewSoon, handleRedirect, get, put, list, mkdir, move, redirectUri, apiToken, calendar, hasDrive,
    // Page Microsoft pour autoriser l'agenda (une fois par personne), puis retour dans l'app.
    calendarConsent: () => login(CAL_SCOPE),
    configure(fn) { cfg = fn; },
    configured: () => !!cfg().clientId,
    signedIn: () => !!tokens(),
    user: () => tokens()?.user || ''
  };
})();
